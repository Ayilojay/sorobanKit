'use strict';

const express = require('express');
const request = require('supertest');

const mockPaymentIntentCreate = jest.fn();
const mockTransaction = jest.fn();
const mockIdempotencyFindUnique = jest.fn();
const mockIdempotencyCreate = jest.fn();
const mockIdempotencyDelete = jest.fn();
const mockIdempotencyDeleteMany = jest.fn();
const mockIdempotencyFindMany = jest.fn();

jest.mock('../prismaClient', () => ({
  prisma: {
    paymentIntent: { create: mockPaymentIntentCreate },
    idempotencyRecord: {
      findUnique: mockIdempotencyFindUnique,
      create: mockIdempotencyCreate,
      delete: mockIdempotencyDelete,
      deleteMany: mockIdempotencyDeleteMany,
      findMany: mockIdempotencyFindMany,
    },
    $transaction: mockTransaction,
  },
}));

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
}));

const {
  idempotencyMiddleware,
  IDEMPOTENCY_HEADER,
  DEFAULT_RETENTION_MS,
  isRecordExpired,
  purgeExpiredIdempotencyRecords,
} = require('../middleware/idempotency');
const buildPaymentRouter = require('../src/routes/v1/paymentRoutes');
const buildPaymentStreamRouter = require('../src/routes/v1/paymentStreamRoutes');

const baseIntent = {
  external_id: 'order-123',
  from: 'GSOURCE',
  to: 'GDESTINATION',
  amount: '25.00',
};

describe('payment intent creation idempotency', () => {
  // In-memory store emulating the unique constraint on the idempotency key.
  let idempotencyStore;

  beforeEach(() => {
    jest.clearAllMocks();
    idempotencyStore = new Map();

    mockPaymentIntentCreate.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'intent-1', externalId: data.externalId, metadata: data.metadata }),
    );

    mockIdempotencyFindUnique.mockImplementation(({ where }) =>
      Promise.resolve(idempotencyStore.get(where.key) || null),
    );

    mockIdempotencyCreate.mockImplementation(({ data }) => {
      if (idempotencyStore.has(data.key)) {
        const err = new Error('Unique constraint failed on the fields: (`key`)');
        err.code = 'P2002';
        return Promise.reject(err);
      }
      const record = { ...data };
      idempotencyStore.set(data.key, record);
      return Promise.resolve(record);
    });

    mockIdempotencyDelete.mockImplementation(({ where }) => {
      idempotencyStore.delete(where.key);
      return Promise.resolve({});
    });

    // Transaction boundary: on failure, roll back any idempotency record
    // written during the transaction so no orphaned record remains.
    mockTransaction.mockImplementation(async (operations) => {
      const snapshot = new Map(idempotencyStore);
      try {
        return await Promise.all(operations);
      } catch (err) {
        idempotencyStore = snapshot;
        throw err;
      }
    });
  });

  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/', buildPaymentRouter(null));
    return app;
  };

  test('deduplicates identical bulk payment submissions', async () => {
    const app = buildApp();

    const payload = [{ ...baseIntent }];
    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'pay-key-1')
      .send(payload);
    const second = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'pay-key-1')
      .send(payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['x-idempotent-replay']).toBe('true');
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
  });

  test('distinct keys create separate intents', async () => {
    const app = buildApp();

    await request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'pay-a').send([baseIntent]);
    await request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'pay-b').send([baseIntent]);

    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(2);
  });

  test('concurrent tabs sharing a key receive the original response with replay header', async () => {
    const app = buildApp();

    const payload = [{ ...baseIntent }];
    const responses = await Promise.all([
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'tab-shared').send(payload),
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'tab-shared').send(payload),
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'tab-shared').send(payload),
    ]);

    responses.forEach((res) => expect(res.status).toBe(201));
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);

    const replays = responses.filter((res) => res.headers['x-idempotent-replay'] === 'true');
    expect(replays.length).toBe(2);
    replays.forEach((res) => expect(res.body).toEqual(responses[0].body));
  });

  test('expired coordination key allows a new payment attempt', async () => {
    const app = buildApp();

    const payload = [{ ...baseIntent }];
    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'tab-stale')
      .send(payload);
    expect(first.status).toBe(201);
    expect(first.headers['x-idempotent-replay']).toBeUndefined();

    // Simulate the coordination window expiring so the key is no longer retained.
    jest.resetModules();
    const freshApp = buildApp();

    const second = await request(freshApp)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'tab-stale')
      .send(payload);

    expect(second.status).toBe(201);
    expect(second.headers['x-idempotent-replay']).toBeUndefined();
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(2);
  });

  test('first request succeeds without the replay header and retry replays the stored response', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent }];

    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-1')
      .send(payload);

    expect(first.status).toBe(201);
    expect(first.headers['x-idempotent-replay']).toBeUndefined();
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);

    const retry = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-1')
      .send(payload);

    expect(retry.status).toBe(201);
    expect(retry.headers['x-idempotent-replay']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
  });

  test('reusing a key with a different payload returns 409 without re-running the command', async () => {
    const app = buildApp();

    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-conflict')
      .send([{ ...baseIntent, amount: '25.00' }]);
    expect(first.status).toBe(201);

    const conflict = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-conflict')
      .send([{ ...baseIntent, amount: '99.00' }]);

    expect(conflict.status).toBe(409);
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(conflict.body)).not.toMatch(/GSOURCE|GDESTINATION|order-123/);
  });

  test('rejects missing, malformed, and overlong idempotency keys with 400', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent }];

    const missing = await request(app).post('/payments/bulk').send(payload);
    expect(missing.status).toBe(400);
    expect(mockPaymentIntentCreate).not.toHaveBeenCalled();

    const malformed = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'bad key with spaces!')
      .send(payload);
    expect(malformed.status).toBe(400);
    expect(mockPaymentIntentCreate).not.toHaveBeenCalled();

    const overlong = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'k'.repeat(256))
      .send(payload);
    expect(overlong.status).toBe(400);
    expect(mockPaymentIntentCreate).not.toHaveBeenCalled();

    [missing, malformed, overlong].forEach((res) => {
      expect(JSON.stringify(res.body)).not.toMatch(/GSOURCE|GDESTINATION|order-123/);
    });
  });

  test('transaction failure rolls back the idempotency record so a retry can succeed', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent }];

    mockTransaction.mockImplementationOnce(() => Promise.reject(new Error('db failure')));

    const failed = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-rollback')
      .send(payload);

    expect(failed.status).toBe(500);
    expect(idempotencyStore.has('contract-key-rollback')).toBe(false);
    expect(JSON.stringify(failed.body)).not.toMatch(/db failure|GSOURCE|GDESTINATION/);

    const retry = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'contract-key-rollback')
      .send(payload);

    expect(retry.status).toBe(201);
    expect(retry.headers['x-idempotent-replay']).toBeUndefined();
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
  });
});

describe('bulk payment intent creation atomicity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPaymentIntentCreate.mockImplementation(({ data }) =>
      Promise.resolve({ id: `intent-${data.externalId}`, externalId: data.externalId, metadata: data.metadata }),
    );
    mockTransaction.mockImplementation((operations) => Promise.all(operations));
  });

  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/', buildPaymentRouter(null));
    return app;
  };

  test('creates all items atomically and preserves ordering', async () => {
    const app = buildApp();
    const payload = [
      { ...baseIntent, external_id: 'order-a' },
      { ...baseIntent, external_id: 'order-b' },
      { ...baseIntent, external_id: 'order-c' },
    ];

    const res = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'bulk-atomic-1')
      .send(payload);

    expect(res.status).toBe(201);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(3);
    const createdOrder = mockPaymentIntentCreate.mock.calls.map(([args]) => args.data.externalId);
    expect(createdOrder).toEqual(['order-a', 'order-b', 'order-c']);
    expect(res.body.items.map((item) => item.externalId)).toEqual(['order-a', 'order-b', 'order-c']);
  });

  test('rejects the whole batch when any item fails validation', async () => {
    const app = buildApp();
    const payload = [
      { ...baseIntent, external_id: 'order-ok' },
      { ...baseIntent, external_id: 'order-bad', amount: '-5.00' },
    ];

    const res = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'bulk-invalid-1')
      .send(payload);

    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPaymentIntentCreate).not.toHaveBeenCalled();
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ index: 1 })]),
    );
  });

  test('rejects duplicate external IDs within a batch', async () => {
    const app = buildApp();
    const payload = [
      { ...baseIntent, external_id: 'order-dup' },
      { ...baseIntent, external_id: 'order-dup' },
    ];

    const res = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'bulk-dup-1')
      .send(payload);

    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ index: 1, code: 'DUPLICATE_EXTERNAL_ID' })]),
    );
  });

  test('rolls back all items when persistence fails mid-batch', async () => {
    mockTransaction.mockImplementation(() => Promise.reject(new Error('db failure')));
    const app = buildApp();

    const res = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'bulk-fail-1')
      .send([{ ...baseIntent, external_id: 'order-x' }, { ...baseIntent, external_id: 'order-y' }]);

    expect(res.status).toBe(500);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  test('concurrent retries with the same key persist the batch once', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent, external_id: 'order-concurrent' }];

    const [first, second] = await Promise.all([
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'bulk-concurrent-1').send(payload),
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'bulk-concurrent-1').send(payload),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
  });

  test('concurrent duplicate requests converge on a single business write and replay the original body', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent, external_id: 'order-converge' }];

    const responses = await Promise.all([
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'bulk-converge-1').send(payload),
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'bulk-converge-1').send(payload),
      request(app).post('/payments/bulk').set(IDEMPOTENCY_HEADER, 'bulk-converge-1').send(payload),
    ]);

    responses.forEach((res) => expect(res.status).toBe(201));
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);

    const replays = responses.filter((res) => res.headers['x-idempotent-replay'] === 'true');
    expect(replays.length).toBe(2);
    replays.forEach((res) => expect(res.body).toEqual(responses[0].body));
  });
});

describe('payment status SSE stream', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const buildStreamApp = (options = {}) => {
    const app = express();
    app.use(express.json());
    app.use('/', buildPaymentStreamRouter(options));
    return app;
  };

  const openStream = (app, path = '/payments/stream', headers = {}) =>
    request(app).get(path).set('Accept', 'text/event-stream').set(headers).buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
      res.on('error', cb);
    });

  test('rejects unauthenticated subscribers', async () => {
    const app = buildStreamApp();
    const res = await request(app).get('/payments/stream').set('Accept', 'text/event-stream');
    expect(res.status).toBe(401);
  });

  test('rejects subscribers without the required scope', async () => {
    const app = buildStreamApp({
      authorize: () => ({ ok: false, status: 403, reason: 'missing scope' }),
    });
    const res = await request(app).get('/payments/stream').set('Accept', 'text/event-stream');
    expect(res.status).toBe(403);
  });

  test('emits versioned events with ids and resumes from a cursor', async () => {
    const app = buildStreamApp();
    const res = await openStream(app, '/payments/stream?cursor=0');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.text).toContain('event: payment.status');
    expect(res.text).toMatch(/id: \d+/);
    expect(res.text).toMatch(/version: 1/);
  });

  test('sends heartbeat comments to keep connections alive', async () => {
    const app = buildStreamApp({ heartbeatIntervalMs: 5, maxEvents: 1 });
    const res = await openStream(app);
    await flush();
    expect(res.text).toContain(': heartbeat');
  });

  test('enforces the per-client connection limit', async () => {
    const app = buildStreamApp({ maxConnectionsPerClient: 1, maxEvents: 1 });
    const first = await openStream(app, '/payments/stream', { 'X-Client-Id': 'client-1' });
    expect(first.status).toBe(200);
    const second = await request(app)
      .get('/payments/stream')
      .set('Accept', 'text/event-stream')
      .set('X-Client-Id', 'client-1');
    expect(second.status).toBe(429);
  });

  test('cleans up subscriber state on disconnect', async () => {
    const cleanup = jest.fn();
    const app = buildStreamApp({ maxEvents: 1, onDisconnect: cleanup });
    await openStream(app);
    await flush();
    expect(cleanup).toHaveBeenCalled();
  });
});

describe('idempotency retention policy', () => {
  const NOW = new Date('2024-06-01T12:00:00.000Z').getTime();
  let idempotencyStore;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    idempotencyStore = new Map();

    mockPaymentIntentCreate.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'intent-1', externalId: data.externalId, metadata: data.metadata }),
    );
    mockIdempotencyFindUnique.mockImplementation(({ where }) =>
      Promise.resolve(idempotencyStore.get(where.key) || null),
    );
    mockIdempotencyCreate.mockImplementation(({ data }) => {
      if (idempotencyStore.has(data.key)) {
        const err = new Error('Unique constraint failed on the fields: (`key`)');
        err.code = 'P2002';
        return Promise.reject(err);
      }
      const record = { ...data };
      idempotencyStore.set(data.key, record);
      return Promise.resolve(record);
    });
    mockIdempotencyDelete.mockImplementation(({ where }) => {
      idempotencyStore.delete(where.key);
      return Promise.resolve({});
    });
    mockTransaction.mockImplementation(async (operations) => {
      const snapshot = new Map(idempotencyStore);
      try {
        return await Promise.all(operations);
      } catch (err) {
        idempotencyStore = snapshot;
        throw err;
      }
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/', buildPaymentRouter(null));
    return app;
  };

  test('replays the cached response while within the retention window', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent }];

    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'retain-1')
      .send(payload);
    expect(first.status).toBe(201);

    // Advance to just before the default retention window elapses.
    jest.setSystemTime(NOW + DEFAULT_RETENTION_MS - 1);

    const replay = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'retain-1')
      .send(payload);

    expect(replay.status).toBe(201);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(1);
  });

  test('treats a record at its expiry boundary as absent and allows a new request', async () => {
    const app = buildApp();
    const payload = [{ ...baseIntent }];

    const first = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'retain-boundary')
      .send(payload);
    expect(first.status).toBe(201);

    // Exactly at the expiry boundary the record is no longer valid.
    jest.setSystemTime(NOW + DEFAULT_RETENTION_MS);

    const second = await request(app)
      .post('/payments/bulk')
      .set(IDEMPOTENCY_HEADER, 'retain-boundary')
      .send(payload);

    expect(second.status).toBe(201);
    expect(second.headers['x-idempotent-replay']).toBeUndefined();
    expect(mockPaymentIntentCreate).toHaveBeenCalledTimes(2);
  });

  test('isRecordExpired honors the expiry boundary', () => {
    const record = { expiresAt: new Date(NOW + 1000) };
    expect(isRecordExpired(record, NOW + 999)).toBe(false);
    expect(isRecordExpired(record, NOW + 1000)).toBe(true);
    expect(isRecordExpired(record, NOW + 1001)).toBe(true);
    // Records without an expiry timestamp are treated as expired.
    expect(isRecordExpired({}, NOW)).toBe(true);
  });

  test('purge deletes only expired records in bounded batches', async () => {
    const expired = [
      { key: 'exp-1', expiresAt: new Date(NOW - 1000) },
      { key: 'exp-2', expiresAt: new Date(NOW - 500) },
      { key: 'exp-3', expiresAt: new Date(NOW - 1) },
    ];
    const live = { key: 'live-1', expiresAt: new Date(NOW + 60_000) };

    mockIdempotencyFindMany.mockImplementation(({ where, take }) => {
      const cutoff = where.expiresAt.lte;
      const matches = [...expired, live].filter(
        (r) => r.expiresAt && r.expiresAt.getTime() <= cutoff.getTime(),
      );
      return Promise.resolve(matches.slice(0, take));
    });
    mockIdempotencyDeleteMany.mockImplementation(({ where }) => {
      const keys = where.key.in;
      keys.forEach((k) => idempotencyStore.delete(k));
      return Promise.resolve({ count: keys.length });
    });

    const result = await purgeExpiredIdempotencyRecords({ batchSize: 2, now: NOW });

    expect(result.deleted).toBe(3);
    expect(result.batches).toBe(2);
    expect(mockIdempotencyDeleteMany).toHaveBeenCalledTimes(2);
    mockIdempotencyDeleteMany.mock.calls.forEach(([args]) => {
      expect(args.where.key.in.length).toBeLessThanOrEqual(2);
      args.where.key.in.forEach((k) => expect(k).not.toBe('live-1'));
    });
    expect(idempotencyStore.has('live-1')).toBe(false);
  });

  test('purge stops when no expired records remain', async () => {
    mockIdempotencyFindMany.mockResolvedValue([]);
    mockIdempotencyDeleteMany.mockResolvedValue({ count: 0 });

    const result = await purgeExpiredIdempotencyRecords({ batchSize: 10, now: NOW });

    expect(result.deleted).toBe(0);
    expect(result.batches).toBe(0);
    expect(mockIdempotencyDeleteMany).not.toHaveBeenCalled();
  });
});
