const crypto = require('crypto');
const request = require('supertest');

jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
  Keypair: { fromPublicKey: jest.fn() },
}));

jest.mock('redis', () => ({
  createClient: jest.fn(() => null),
}));

jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }]),
    webhook: {
      create: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
  isPrismaConnectionError: jest.fn().mockReturnValue(false),
}));

process.env.NODE_ENV = 'test';

const { app } = require('../server');

describe('POST /api/v1/webhooks/verify-test', () => {
  test('accepts a payload and signature and returns success', async () => {
    const secret = 'test-webhook-secret';
    const payload = { event: 'payment.created', id: 'evt_123', amount: 42 };
    const signature = crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');

    const res = await request(app)
      .post('/api/v1/webhooks/verify-test')
      .set('X-Webhook-Signature', signature)
      .send({ secret, payload: JSON.stringify(payload) });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.valid).toBe(true);
    expect(res.body.message).toMatch(/succeeded/i);
    expect(res.body.expectedSignature).toBe(signature);
  });

  test('returns a standardized authentication error without echoing the signature', async () => {
    const secret = 'test-webhook-secret';
    const payload = { event: 'payment.created', id: 'evt_123', amount: 42 };

    const res = await request(app)
      .post('/api/v1/webhooks/verify-test')
      .set('X-Webhook-Signature', 'abc123')
      .send({ secret, payload: JSON.stringify(payload) });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'UNAUTHENTICATED',
        retryable: false,
      },
    });
    expect(res.body).not.toHaveProperty('expectedSignature');
    expect(res.body).not.toHaveProperty('receivedSignature');
  });
});

describe('sendWebhook — timestamp-prefixed HMAC signature (issue #14)', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    delete global.fetch;
  });

  test('sends X-Webhook-Timestamp header as a Unix timestamp (integer seconds)', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const before = Math.floor(Date.now() / 1000);
    await sendWebhook('https://merchant.example.com/hook', { event: 'payment.received' }, 'secret');
    const after = Math.floor(Date.now() / 1000);

    const [, opts] = global.fetch.mock.calls[0];
    const ts = Number(opts.headers['X-Webhook-Timestamp']);
    expect(Number.isInteger(ts)).toBe(true);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  test('signature is computed over "${timestamp}.${rawBody}" not just the body', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const secret = 'mysecret';
    const payload = { event: 'payment.received', amount: '10.00' };
    await sendWebhook('https://merchant.example.com/hook', payload, secret);

    const [, opts] = global.fetch.mock.calls[0];
    const ts = opts.headers['X-Webhook-Timestamp'];
    const rawBody = JSON.stringify(payload);

    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`${ts}.${rawBody}`)
      .digest('hex');

    expect(opts.headers['X-Webhook-Signature']).toBe(expectedSig);
    expect(opts.headers['X-Stellar-Tags-Signature']).toBe(expectedSig);
  });

  test('every delivery includes both X-Webhook-Signature and X-Stellar-Tags-Signature headers', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    await sendWebhook('https://merchant.example.com/hook', { event: 'payment.received' }, 'secret');

    const [, opts] = global.fetch.mock.calls[0];
    expect(opts.headers).toHaveProperty('X-Webhook-Signature');
    expect(opts.headers).toHaveProperty('X-Stellar-Tags-Signature');
    expect(typeof opts.headers['X-Webhook-Signature']).toBe('string');
    expect(opts.headers['X-Webhook-Signature']).not.toHaveLength(0);
    expect(opts.headers['X-Stellar-Tags-Signature']).toBe(opts.headers['X-Webhook-Signature']);
  });

  test('signature computed over raw body alone no longer matches (guards against regression)', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const secret = 'mysecret';
    const payload = { event: 'payment.received' };
    await sendWebhook('https://merchant.example.com/hook', payload, secret);

    const [, opts] = global.fetch.mock.calls[0];
    const rawBody = JSON.stringify(payload);

    const bodyOnlySig = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    // The sent signature must NOT match a body-only HMAC (timestamp is required).
    expect(opts.headers['X-Webhook-Signature']).not.toBe(bodyOnlySig);
  });

  test('signature is a lowercase hex HMAC-SHA256 digest (64 chars)', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    await sendWebhook('https://merchant.example.com/hook', { event: 'payment.received' }, 'secret');

    const [, opts] = global.fetch.mock.calls[0];
    expect(opts.headers['X-Webhook-Signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  test('timestamp is re-generated per delivery so retries carry a fresh signature', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const payload = { event: 'payment.received' };
    await sendWebhook('https://merchant.example.com/hook', payload, 'secret');
    await sendWebhook('https://merchant.example.com/hook', payload, 'secret');

    const first = global.fetch.mock.calls[0][1];
    const second = global.fetch.mock.calls[1][1];

    // Each delivery must be independently verifiable against its own timestamp.
    for (const opts of [first, second]) {
      const expected = crypto
        .createHmac('sha256', 'secret')
        .update(`${opts.headers['X-Webhook-Timestamp']}.${JSON.stringify(payload)}`)
        .digest('hex');
      expect(opts.headers['X-Webhook-Signature']).toBe(expected);
    }
  });

  test('a signature replayed with a stale timestamp fails verification', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const secret = 'mysecret';
    const payload = { event: 'payment.received' };
    await sendWebhook('https://merchant.example.com/hook', payload, secret);

    const [, opts] = global.fetch.mock.calls[0];
    const sentTs = Number(opts.headers['X-Webhook-Timestamp']);
    const sentSig = opts.headers['X-Webhook-Signature'];

    // Simulate a receiver that only accepts timestamps within a 5 minute window.
    const toleranceSeconds = 300;
    const nowSeconds = sentTs + toleranceSeconds + 1;
    const isFresh = Math.abs(nowSeconds - sentTs) <= toleranceSeconds;
    expect(isFresh).toBe(false);

    // The signature itself is still valid for the original timestamp, which is
    // exactly why receivers must enforce the freshness window.
    const recomputed = crypto
      .createHmac('sha256', secret)
      .update(`${sentTs}.${JSON.stringify(payload)}`)
      .digest('hex');
    expect(recomputed).toBe(sentSig);
  });

  test('tampering with the payload invalidates the signature', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const secret = 'mysecret';
    const payload = { event: 'payment.received', amount: '10.00' };
    await sendWebhook('https://merchant.example.com/hook', payload, secret);

    const [, opts] = global.fetch.mock.calls[0];
    const ts = opts.headers['X-Webhook-Timestamp'];
    const tampered = JSON.stringify({ event: 'payment.received', amount: '1000.00' });

    const tamperedSig = crypto
      .createHmac('sha256', secret)
      .update(`${ts}.${tampered}`)
      .digest('hex');

    expect(tamperedSig).not.toBe(opts.headers['X-Webhook-Signature']);
  });

  test('the signing secret is never sent in headers or body', async () => {
    global.fetch.mockResolvedValue({ ok: true });
    const { sendWebhook } = require('../src/webhookWorker');

    const secret = 'super-secret-signing-value';
    await sendWebhook('https://merchant.example.com/hook', { event: 'payment.received' }, secret);

    const [, opts] = global.fetch.mock.calls[0];
    const serializedHeaders = JSON.stringify(opts.headers);
    const serializedBody = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);

    expect(serializedHeaders).not.toContain(secret);
    expect(serializedBody).not.toContain(secret);
  });

  test('failed delivery does not log the signing secret', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    global.fetch.mockRejectedValue(new Error('network down'));

    try {
      const { sendWebhook } = require('../src/webhookWorker');
      const secret = 'super-secret-signing-value';

      await expect(
        sendWebhook('https://merchant.example.com/hook', { event: 'payment.received' }, secret)
      ).rejects.toThrow();

      const logged = [
        ...errorSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...logSpy.mock.calls,
      ]
        .flat()
        .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
        .join('\n');

      expect(logged).not.toContain(secret);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
