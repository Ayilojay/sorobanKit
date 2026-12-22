'use strict';

jest.mock('../../src/cleanup-cron', () => ({ scheduleCleanupJob: jest.fn() }));
jest.mock('../../src/soft-delete-purge-cron', () => ({ scheduleSoftDeletePurgeJob: jest.fn() }));
jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
  Keypair: {
    fromPublicKey: jest.fn(() => ({
      verify: jest.fn(() => true),
    })),
  },
}));
jest.mock('pdfkit', () => jest.fn());

const mockDbUsers = new Map();
const mockDbWebhooks = new Map();
const mockDbWebhookEvents = new Map();

jest.mock('../../prismaClient', () => {
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }) => {
        let row = null;
        if (where.username) {
          for (const entry of mockDbUsers.values()) {
            if (entry.username === where.username) {
              row = entry;
              break;
            }
          }
        }
        return row ? { ...row } : null;
      }),
    },
    webhook: {
      create: jest.fn(async ({ data }) => {
        const row = {
          ...data,
          createdAt: data.createdAt || new Date(),
        };
        mockDbWebhooks.set(data.id, row);
        return row;
      }),
      findMany: jest.fn(async ({ where, orderBy }) => {
        let results = Array.from(mockDbWebhooks.values());
        if (where && where.username) {
          results = results.filter(w => w.username === where.username);
        }
        return results;
      }),
      deleteMany: jest.fn(async ({ where }) => {
        let count = 0;
        for (const [id, entry] of mockDbWebhooks.entries()) {
          if (entry.id === where.id && entry.username === where.username) {
            mockDbWebhooks.delete(id);
            count++;
          }
        }
        return { count };
      }),
    },
    webhookEvent: {
      create: jest.fn(async ({ data }) => {
        const key = `${data.webhookId}:${data.providerEventId}`;
        if (mockDbWebhookEvents.has(key)) {
          const err = new Error('Unique constraint failed on providerEventId');
          err.code = 'P2002';
          throw err;
        }
        const row = { ...data, receivedAt: data.receivedAt || new Date() };
        mockDbWebhookEvents.set(key, row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }) => {
        const key = `${where.webhookId_providerEventId.webhookId}:${where.webhookId_providerEventId.providerEventId}`;
        const row = mockDbWebhookEvents.get(key);
        return row ? { ...row } : null;
      }),
    },
    activityLog: {
      create: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (ops) => Promise.all(ops)),
    $disconnect: jest.fn().mockResolvedValue(undefined),
  };
  return { prisma, isPrismaConnectionError: () => false };
});

jest.mock('../../src/multisigner-verifier', () => ({
  verifyMultiSignerThreshold: jest.fn().mockResolvedValue({ success: true }),
  isSingleSignerAccount: jest.fn().mockReturnValue(true),
}));

const request = require('supertest');
const { app } = require('../../server');
const { e2ePrefix, purgeTestRecords } = require('./e2eHelpers');
const webhookDelivery = require('../../src/webhook-delivery');

const TEST_PREFIX = e2ePrefix();
const TEST_USER = `${TEST_PREFIX}hook`;

const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

describe('E2E: Webhooks Flow', () => {
  // Runs even if beforeAll/beforeEach or a test fails, so no records leak
  // into the next run.
  afterAll(() => {
    purgeTestRecords(mockDbUsers, TEST_PREFIX);
    purgeTestRecords(mockDbWebhooks, TEST_PREFIX);
    mockDbWebhookEvents.clear();
  });

  beforeEach(() => {
    mockDbUsers.clear();
    mockDbWebhooks.clear();
    mockDbWebhookEvents.clear();
    jest.restoreAllMocks();
    
    // Set up a user for the webhooks
    mockDbUsers.set('GABC123XYZ456789WEBHOOK', {
      username: `${TEST_USER}*localhost`,
      address: 'GABC123XYZ456789WEBHOOK',
    });
  });

  it('should create, list, and delete a webhook', async () => {
    // We mock verifyFreighterSignedMessage implicitly by mocking StrKey and Keypair in stellar-sdk.

    // 1. Create Webhook
    let res = await request(app)
      .post('/api/v1/webhooks')
      .send({
        username: TEST_USER,
        signature: 'mock_signature',
        url: 'https://example.com/webhook',
      });

    if (res.status !== 201) console.log("Webhook Create Error Response:", res.status, res.body);
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.webhook.url).toBe('https://example.com/webhook');
    expect(res.body.webhook.id).toBeDefined();

    const webhookId = res.body.webhook.id;

    // 2. List Webhooks
    res = await request(app)
      .get('/api/v1/webhooks')
      .send({
        username: TEST_USER,
        signature: 'mock_signature',
      });

    expect(res.status).toBe(200);
    expect(res.body.webhooks.length).toBe(1);
    expect(res.body.webhooks[0].id).toBe(webhookId);

    // 3. Delete Webhook
    res = await request(app)
      .delete(`/api/v1/webhooks/${webhookId}`)
      .send({
        username: TEST_USER,
        signature: 'mock_signature',
      });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    
    // 4. Verify Delete
    res = await request(app)
      .get('/api/v1/webhooks')
      .send({
        username: TEST_USER,
        signature: 'mock_signature',
      });

    expect(res.status).toBe(200);
    expect(res.body.webhooks.length).toBe(0);
  });

  describe('idempotent ingestion by provider event ID', () => {
    const createWebhook = async () => {
      const res = await request(app)
        .post('/api/v1/webhooks')
        .send({
          username: TEST_USER,
          signature: 'mock_signature',
          url: 'https://example.com/webhook',
        });
      expect(res.status).toBe(201);
      return res.body.webhook.id;
    };

    const ingest = (webhookId, body, headers = {}) =>
      request(app)
        .post(`/api/v1/webhooks/${webhookId}/events`)
        .set('Content-Type', 'application/json')
        .set(headers)
        .send(body);

    it('accepts the first delivery and returns a stable duplicate response', async () => {
      const webhookId = await createWebhook();
      const eventId = `${TEST_PREFIX}evt-1`;

      const first = await ingest(webhookId, {
        providerEventId: eventId,
        type: 'payment.completed',
        data: { amount: '10' },
      });
      expect(first.status).toBe(201);
      expect(first.body.ok).toBe(true);
      expect(first.body.duplicate).toBe(false);
      expect(first.body.providerEventId).toBe(eventId);

      const second = await ingest(webhookId, {
        providerEventId: eventId,
        type: 'payment.completed',
        data: { amount: '10' },
      });
      expect(second.status).toBe(200);
      expect(second.body.ok).toBe(true);
      expect(second.body.duplicate).toBe(true);
      expect(second.body.providerEventId).toBe(eventId);
      expect(mockDbWebhookEvents.size).toBe(1);
    });

    it('deduplicates concurrent deliveries of the same event ID', async () => {
      const webhookId = await createWebhook();
      const eventId = `${TEST_PREFIX}evt-concurrent`;

      const results = await Promise.all([
        ingest(webhookId, { providerEventId: eventId, type: 'payment.completed', data: {} }),
        ingest(webhookId, { providerEventId: eventId, type: 'payment.completed', data: {} }),
        ingest(webhookId, { providerEventId: eventId, type: 'payment.completed', data: {} }),
      ]);

      const statuses = results.map(r => r.status).sort();
      expect(statuses).toEqual([200, 200, 201]);
      expect(results.filter(r => r.body.duplicate === true)).toHaveLength(2);
      expect(mockDbWebhookEvents.size).toBe(1);
    });

    it('rejects a missing provider event ID with a stable error', async () => {
      const webhookId = await createWebhook();
      const res = await ingest(webhookId, { type: 'payment.completed', data: {} });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toMatch(/providerEventId/i);
      expect(mockDbWebhookEvents.size).toBe(0);
    });

    it('rejects an invalid provider event ID with a stable error', async () => {
      const webhookId = await createWebhook();
      const res = await ingest(webhookId, {
        providerEventId: 'not a valid id!!',
        type: 'payment.completed',
        data: {},
      });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toMatch(/providerEventId/i);
      expect(mockDbWebhookEvents.size).toBe(0);
    });

    it('does not enqueue duplicate deliveries for duplicate events', async () => {
      const webhookId = await createWebhook();
      const eventId = `${TEST_PREFIX}evt-nodeliver`;
      const enqueueSpy = jest
        .spyOn(webhookDelivery, 'enqueueDelivery')
        .mockResolvedValue({ id: 'delivery-1' });

      await ingest(webhookId, { providerEventId: eventId, type: 'payment.completed', data: {} });
      await ingest(webhookId, { providerEventId: eventId, type: 'payment.completed', data: {} });

      expect(enqueueSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('retry timing honors Retry-After', () => {
    it('schedules the next attempt using the receiver Retry-After header', async () => {
      const now = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const scheduleSpy = jest
        .spyOn(webhookDelivery, 'scheduleRetry')
        .mockResolvedValue({ id: 'retry-1' });

      const result = await webhookDelivery.handleDeliveryResponse({
        deliveryId: 'delivery-1',
        attempt: 1,
        statusCode: 429,
        headers: { 'retry-after': '120' },
      });

      expect(result.retryScheduled).toBe(true);
      expect(scheduleSpy).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: 'delivery-1', delayMs: 120_000 })
      );
    });

    it('caps Retry-After to the configured maximum delay', async () => {
      const now = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const scheduleSpy = jest
        .spyOn(webhookDelivery, 'scheduleRetry')
        .mockResolvedValue({ id: 'retry-2' });

      await webhookDelivery.handleDeliveryResponse({
        deliveryId: 'delivery-2',
        attempt: 1,
        statusCode: 503,
        headers: { 'retry-after': '999999' },
      });

      const call = scheduleSpy.mock.calls[0][0];
      expect(call.delayMs).toBeLessThanOrEqual(webhookDelivery.MAX_RETRY_DELAY_MS);
    });

    it('falls back to exponential backoff when Retry-After is absent or invalid', async () => {
      const scheduleSpy = jest
        .spyOn(webhookDelivery, 'scheduleRetry')
        .mockResolvedValue({ id: 'retry-3' });

      await webhookDelivery.handleDeliveryResponse({
        deliveryId: 'delivery-3',
        attempt: 2,
        statusCode: 500,
        headers: { 'retry-after': 'not-a-number' },
      });

      expect(scheduleSpy).toHaveBeenCalledTimes(1);
      expect(scheduleSpy.mock.calls[0][0].delayMs).toBeGreaterThan(0);
    });
  });

  describe('W3C trace context propagation', () => {
    it('propagates traceparent from ingestion request to outbound delivery', async () => {
      const webhookId = await createWebhook();
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const parentId = '00f067aa0ba902b7';
      const traceparent = `00-${traceId}-${parentId}-01`;

      const fetchSpy = jest
        .spyOn(webhookDelivery, 'sendWebhookRequest')
        .mockResolvedValue({ status: 200, headers: {} });

      const res = await ingest(
        webhookId,
        { providerEventId: `${TEST_PREFIX}evt-trace`, type: 'payment.completed', data: {} },
        { traceparent }
      );
      expect(res.status).toBe(201);

      const outboundHeaders = fetchSpy.mock.calls[0][1] || fetchSpy.mock.calls[0][0].headers;
      expect(outboundHeaders.traceparent).toMatch(TRACEPARENT_RE);
      expect(outboundHeaders.traceparent.split('-')[1]).toBe(traceId);
    });

    it('generates a valid traceparent when the inbound request has none', async () => {
      const webhookId = await createWebhook();
      const fetchSpy = jest
        .spyOn(webhookDelivery, 'sendWebhookRequest')
        .mockResolvedValue({ status: 200, headers: {} });

      const res = await ingest(webhookId, {
        providerEventId: `${TEST_PREFIX}evt-trace-gen`,
        type: 'payment.completed',
        data: {},
      });
      expect(res.status).toBe(201);

      const outboundHeaders = fetchSpy.mock.calls[0][1] || fetchSpy.mock.calls[0][0].headers;
      expect(outboundHeaders.traceparent).toMatch(TRACEPARENT_RE);
    });
  });
});
