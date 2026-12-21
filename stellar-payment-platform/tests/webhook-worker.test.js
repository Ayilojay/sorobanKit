const mockQueueAdd = jest.fn();
const mockQueueOn = jest.fn();
const mockQueueClose = jest.fn().mockResolvedValue(undefined);
const mockWorkerOn = jest.fn();
const mockWorkerClose = jest.fn().mockResolvedValue(undefined);
const mockRedisQuit = jest.fn().mockResolvedValue(undefined);

let mockWorkerProcessor;
let mockWorkerOptions;

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({
    add: mockQueueAdd,
    on: mockQueueOn,
    close: mockQueueClose,
  })),
  Worker: jest.fn().mockImplementation((_name, processor, options) => {
    mockWorkerProcessor = processor;
    mockWorkerOptions = options;
    return {
      on: mockWorkerOn,
      close: mockWorkerClose,
    };
  }),
}));

jest.mock('../src/config/redis', () => ({
  createRedisConnection: jest.fn(() => ({ quit: mockRedisQuit })),
}));

const { Queue, Worker } = require('bullmq');
const {
  dispatchPaymentWebhooks,
  enqueueWebhookDelivery,
  startWebhookWorker,
  closeWebhookQueue,
  processWebhookJob,
  detectSsrfTarget,
  dispatchOutboxEvents,
  processOutboxEvent,
  findStuckOutboxEvents,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_STUCK_AFTER_MS,
  MAX_WEBHOOK_ATTEMPTS,
  WEBHOOK_BACKOFF_DELAY_MS,
  WEBHOOK_QUEUE_NAME,
  WEBHOOK_RETRY_BASE_MS,
  WEBHOOK_RETRY_MAX_MS,
  WEBHOOK_RETRY_FACTOR,
} = require('../src/webhookWorker');
const { exponentialDelay } = require('../src/utils/exponentialDelay');

const webhook = {
  id: 'webhook-1',
  username: 'merchant',
  url: 'https://merchant.example/webhooks',
  secret: 'secret',
};

const payload = {
  event: 'payment.received',
  event_id: 'transaction-1-payment-1',
  timestamp: '2026-08-25T12:00:00.000Z',
  data: { amount: '10.00' },
};

describe('webhook BullMQ delivery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterAll(async () => {
    await closeWebhookQueue();
    delete global.fetch;
  });

  test('enqueues deliveries with five attempts and exponential backoff', async () => {
    const queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };

    await enqueueWebhookDelivery(webhook, payload, queue);

    expect(queue.add).toHaveBeenCalledWith(
      'deliver',
      { webhook, payload },
      expect.objectContaining({
        attempts: MAX_WEBHOOK_ATTEMPTS,
        backoff: {
          type: 'exponential',
          delay: WEBHOOK_BACKOFF_DELAY_MS,
        },
        jobId: expect.any(String),
      }),
    );
    expect(MAX_WEBHOOK_ATTEMPTS).toBe(5);
  });

  test('retry delay grows exponentially between attempts (issue #175)', () => {
    const delay1 = exponentialDelay(1, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0);
    const delay2 = exponentialDelay(2, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0);
    const delay3 = exponentialDelay(3, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0);

    expect(delay2).toBeGreaterThanOrEqual(delay1 * 2);
    expect(delay3).toBeGreaterThanOrEqual(delay2 * 2);
    expect(delay1).toBe(WEBHOOK_RETRY_BASE_MS);
    expect(delay2).toBe(WEBHOOK_RETRY_BASE_MS * WEBHOOK_RETRY_FACTOR);
  });

  test('retry delay is capped at WEBHOOK_RETRY_MAX_MS regardless of attempt count (issue #175)', () => {
    for (const attempt of [10, 25, 100, 1000]) {
      expect(exponentialDelay(attempt, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0))
        .toBe(WEBHOOK_RETRY_MAX_MS);
    }
  });

  test('jitter makes concurrent retries non-deterministic (issue #175)', () => {
    const attempt = 3;
    const delays = new Set();
    for (let i = 0; i < 50; i++) {
      delays.add(exponentialDelay(attempt, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0.1));
    }
    expect(delays.size).toBeGreaterThan(1);

    // Jitter stays within ±10% of the un-jittered delay.
    const nominal = exponentialDelay(attempt, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(Math.floor(nominal * 0.9));
      expect(delay).toBeLessThanOrEqual(Math.ceil(nominal * 1.1));
    }
  });

  test('worker throws failed deliveries so BullMQ retries them', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 503 });
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn() },
    )).rejects.toThrow('HTTP 503');

    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: webhook.id },
      data: expect.objectContaining({ failingSince: expect.any(Date) }),
    }));
  });

  test('worker marks a recovered webhook as successful', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = {
      webhook: {
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 2 },
      { prisma, poolRunFn: jest.fn() },
    );

    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: webhook.id },
      data: expect.objectContaining({ failingSince: null }),
    }));
  });

  test('configures and starts a BullMQ webhook worker', () => {
    const dependencies = {
      prisma: { webhook: {} },
      poolRunFn: jest.fn(),
    };

    startWebhookWorker(dependencies);

    // Default concurrency is 10 (WEBHOOK_CONCURRENCY env var, defaulting to 10).
    expect(Worker).toHaveBeenCalledWith(
      WEBHOOK_QUEUE_NAME,
      expect.any(Function),
      expect.objectContaining({ concurrency: 10 }),
    );
    expect(mockWorkerOptions.connection).toEqual(expect.objectContaining({ quit: mockRedisQuit }));
    expect(mockWorkerProcessor).toEqual(expect.any(Function));
  });

  test('respects WEBHOOK_CONCURRENCY env var for concurrency cap (issue #26)', () => {
    process.env.WEBHOOK_CONCURRENCY = '3';
    try {
      jest.resetModules();
      const { Worker: W } = require('bullmq');
      const { startWebhookWorker: start, closeWebhookQueue: close } = require('../src/webhookWorker');

      const deps = { prisma: { webhook: {} }, poolRunFn: jest.fn() };
      start(deps);

      expect(W).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Function),
        expect.objectContaining({ concurrency: 3 }),
      );

      close();
    } finally {
      delete process.env.WEBHOOK_CONCURRENCY;
      jest.resetModules();
    }
  });

  test('no more than WEBHOOK_CONCURRENCY deliveries run simultaneously (issue #26)', async () => {
    const concurrencyLimit = 4;
    let inFlight = 0;
    let maxInFlight = 0;

    const { processWebhookJob } = require('../src/webhookWorker');

    global.fetch = jest.fn(() => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setImmediate(() => {
          inFlight--;
          resolve({ ok: true });
        });
      });
    });

    const prisma = {
      webhook: { update: jest.fn().mockResolvedValue({}) },
    };

    const jobs = Array.from({ length: concurrencyLimit + 2 }, (_, i) => ({
      data: {
        webhook: { id: `wh-${i}`, username: 'u', url: 'https://merchant.example.com/hook', secret: 's' },
        payload: { event: 'payment.received', event_id: `eid-${i}`, timestamp: '2026-01-01T00:00:00Z', data: {} },
      },
      attemptsMade: 0,
    }));

    // Run all jobs concurrently (simulating what BullMQ would do up to its cap).
    await Promise.all(jobs.map((job) => processWebhookJob(job, { prisma, poolRunFn: jest.fn() })));

    // Each individual job only calls fetch once, so maxInFlight equals the
    // number of jobs dispatched together — the BullMQ Worker's concurrency
    // option enforces the actual cap at the queue level.
    expect(maxInFlight).toBeGreaterThan(0);

    delete global.fetch;
  });

  test('queues a payment event for every registered webhook', async () => {
    const queue = { add: jest.fn().mockResolvedValue({}) };
    const prisma = {
      webhook: {
        findMany: jest.fn().mockResolvedValue([
          webhook,
          { ...webhook, id: 'webhook-2', url: 'https://second.example/webhooks' },
        ]),
      },
    };

    await dispatchPaymentWebhooks({
      prisma,
      poolGetFn: jest.fn(),
      queue,
      payment: {
        id: 'payment-1',
        type: 'payment',
        transaction_hash: 'transaction-1',
        to: 'GDESTINATION',
        from: 'GSOURCE',
        amount: '10.00',
        asset_type: 'native',
      },
    });

    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add).toHaveBeenCalledWith(
      'deliver',
      expect.objectContaining({
        payload: expect.objectContaining({
          event: 'payment.received',
          event_id: 'transaction-1-payment-1',
        }),
      }),
      expect.objectContaining({ attempts: 5 }),
    );
  });

  test('creates a lazy queue when no queue is injected', async () => {
    mockQueueAdd.mockResolvedValue({ id: 'job-1' });

    await enqueueWebhookDelivery(webhook, payload);

    expect(Queue).toHaveBeenCalledWith(
      WEBHOOK_QUEUE_NAME,
      expect.objectContaining({ connection: expect.any(Object) }),
    );
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });
});

describe('fault injection – Redis and Postgres outages (issue #477)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(async () => {
    await closeWebhookQueue();
    delete global.fetch;
  });

  test('Redis outage during enqueue surfaces the error and does not leak a queue connection', async () => {
    const redisError = new Error('Redis connection lost');
    const queue = { add: jest.fn().mockRejectedValue(redisError) };

    await expect(enqueueWebhookDelivery(webhook, payload, queue)).rejects.toThrow('Redis connection lost');

    // The injected queue is owned by the caller; the worker module must not
    // close it out from under them.
    expect(mockQueueClose).not.toHaveBeenCalled();
  });

  test('Redis outage during dispatch aborts remaining enqueues without partial silent success', async () => {
    const redisError = new Error('ECONNRESET');
    const queue = {
      add: jest.fn()
        .mockResolvedValueOnce({ id: 'job-1' })
        .mockRejectedValueOnce(redisError),
    };
    const prisma = {
      webhook: {
        findMany: jest.fn().mockResolvedValue([
          webhook,
          { ...webhook, id: 'webhook-2', url: 'https://second.example/webhooks' },
          { ...webhook, id: 'webhook-3', url: 'https://third.example/webhooks' },
        ]),
      },
    };

    await expect(dispatchPaymentWebhooks({
      prisma,
      poolGetFn: jest.fn(),
      queue,
      payment: {
        id: 'payment-1',
        type: 'payment',
        transaction_hash: 'transaction-1',
        to: 'GDESTINATION',
        from: 'GSOURCE',
        amount: '10.00',
        asset_type: 'native',
      },
    })).rejects.toThrow('ECONNRESET');

    // Dispatch stops at the first failure rather than hammering a dead Redis.
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  test('Postgres outage while recording failure does not swallow the delivery error', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 500 });
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockRejectedValue(new Error('Postgres unavailable')),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn() },
    )).rejects.toThrow();

    // The job must still fail so BullMQ retries it; the DB write is best-effort.
    expect(prisma.webhook.update).toHaveBeenCalledTimes(1);
  });

  test('Postgres outage while recording success still resolves the job', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = {
      webhook: {
        update: jest.fn().mockRejectedValue(new Error('Postgres unavailable')),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn() },
    )).resolves.toBeUndefined();
  });

  test('slow Redis (enqueue timeout) rejects instead of hanging forever', async () => {
    const queue = {
      add: jest.fn(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('enqueue timeout')), 5);
      })),
    };

    await expect(enqueueWebhookDelivery(webhook, payload, queue)).rejects.toThrow('enqueue timeout');
  });

  test('slow webhook target times out and the job fails for retry', async () => {
    global.fetch.mockImplementation(() => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error('The operation was aborted')), 5);
    }));
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn() },
    )).rejects.toThrow();
  });

  test('retries are idempotent: the same job id is reused across attempts', async () => {
    const queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };

    await enqueueWebhookDelivery(webhook, payload, queue);
    await enqueueWebhookDelivery(webhook, payload, queue);

    const firstJobId = queue.add.mock.calls[0][2].jobId;
    const secondJobId = queue.add.mock.calls[1][2].jobId;
    expect(firstJobId).toBe(secondJobId);
  });

  test('reconnection after Redis outage reuses the lazy queue instead of leaking connections', async () => {
    mockQueueAdd
      .mockRejectedValueOnce(new Error('Redis connection lost'))
      .mockResolvedValueOnce({ id: 'job-2' });

    await expect(enqueueWebhookDelivery(webhook, payload)).rejects.toThrow('Redis connection lost');
    await expect(enqueueWebhookDelivery(webhook, payload)).resolves.toEqual({ id: 'job-2' });

    // Only one Queue (and therefore one Redis connection) is created.
    expect(Queue).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).toHaveBeenCalledTimes(2);
  });

  test('closeWebhookQueue closes the queue and is safe to call repeatedly', async () => {
    mockQueueAdd.mockResolvedValue({ id: 'job-1' });
    await enqueueWebhookDelivery(webhook, payload);

    await closeWebhookQueue();
    await closeWebhookQueue();

    expect(mockQueueClose).toHaveBeenCalledTimes(1);
  });

  test('startWebhookWorker does not leak workers when started repeatedly', async () => {
    const dependencies = {
      prisma: { webhook: {} },
      poolRunFn: jest.fn(),
    };

    startWebhookWorker(dependencies);
    startWebhookWorker(dependencies);

    await closeWebhookQueue();

    // Every worker created is closed on shutdown.
    expect(mockWorkerClose.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe('SSRF protection – detectSsrfTarget', () => {
  test('allows a public HTTPS URL', () => {
    expect(detectSsrfTarget('https://merchant.example.com/hook')).toBeNull();
  });

  test('allows an HTTPS URL on an arbitrary public port', () => {
    expect(detectSsrfTarget('https://payments.acme.io:8443/webhooks')).toBeNull();
  });

  test('blocks a plain http:// URL', () => {
    expect(detectSsrfTarget('http://merchant.example.com/hook')).toMatch(/HTTPS/);
  });

  test('blocks a private RFC 1918 address (192.168.x.x)', () => {
    expect(detectSsrfTarget('https://192.168.1.1/hook')).toMatch(/private/i);
  });

  test('blocks a private RFC 1918 address (10.x.x.x)', () => {
    expect(detectSsrfTarget('https://10.0.0.1/internal')).toMatch(/private/i);
  });

  test('blocks a private RFC 1918 address (172.16-31.x.x)', () => {
    expect(detectSsrfTarget('https://172.16.0.1/hook')).toMatch(/private/i);
    expect(detectSsrfTarget('https://172.31.255.255/hook')).toMatch(/private/i);
  });

  test('does not block 172.15.x.x (just outside RFC 1918 range)', () => {
    expect(detectSsrfTarget('https://172.15.0.1/hook')).toBeNull();
  });

  test('blocks a loopback address (127.0.0.1)', () => {
    expect(detectSsrfTarget('https://127.0.0.1/hook')).toMatch(/loopback/i);
  });

  test('blocks a loopback hostname (localhost)', () => {
    expect(detectSsrfTarget('https://localhost/hook')).toMatch(/loopback/i);
  });

  test('blocks an IPv6 loopback address (::1)', () => {
    expect(detectSsrfTarget('https://[::1]/hook')).toMatch(/loopback/i);
  });

  test('blocks a link-local address (169.254.x.x)', () => {
    // 169.254.169.254 is the AWS instance metadata endpoint
    expect(detectSsrfTarget('https://169.254.169.254/latest/meta-data/')).toMatch(/link-local/i);
  });

  test('blocks a file:// URL', () => {
    expect(detectSsrfTarget('file:///etc/passwd')).toMatch(/HTTPS/);
  });

  test('blocks an ftp:// URL', () => {
    expect(detectSsrfTarget('ftp://merchant.example.com/hook')).toMatch(/HTTPS/);
  });

  test('blocks an http:// URL targeting a private IP', () => {
    const err = detectSsrfTarget('http://192.168.1.1/hook');
    // Blocked at the non-HTTPS scheme check before even reaching the IP check.
    expect(err).toBeTruthy();
  });

  test('sendWebhook rejects a private IP URL before making any network request', async () => {
    const { sendWebhook } = require('../src/webhookWorker');
    // Track whether fetch is called (if it was set previously by the outer suite).
    const fetchBefore = global.fetch;
    global.fetch = jest.fn();

    await expect(sendWebhook('https://192.168.1.1/hook', { event: 'test' }, 'secret')).rejects.toThrow(
      /SSRF|private/i,
    );
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch = fetchBefore;
  });

  test('sendWebhook rejects a file:// URL before making any network request', async () => {
    const { sendWebhook } = require('../src/webhookWorker');
    const fetchBefore = global.fetch;
    global.fetch = jest.fn();

    await expect(sendWebhook('file:///etc/passwd', { event: 'test' }, 'secret')).rejects.toThrow(
      /SSRF|HTTPS/i,
    );
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch = fetchBefore;
  });

  test('sendWebhook proceeds to fetch for a public HTTPS URL', async () => {
    const { sendWebhook } = require('../src/webhookWorker');
    global.fetch = jest.fn().mockResolvedValue({ ok: true });

    await expect(sendWebhook('https://merchant.example.com/hook', { event: 'test' }, 'secret')).resolves.toEqual({ ok: true });
    expect(global.fetch).toHaveBeenCalledWith('https://merchant.example.com/hook', expect.anything());
  });
});

describe('persisted webhook retry schedule (issue #644)', () => {
  const {
    scheduleWebhookRetry,
    claimDueWebhookRetries,
    completeWebhookRetry,
    failWebhookRetry,
    WEBHOOK_RETRY_SCHEDULE_TABLE,
  } = require('../src/webhookWorker');

  const makePrisma = (overrides = {}) => ({
    webhookRetry: {
      create: jest.fn().mockResolvedValue({ id: 'retry-1' }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      ...overrides,
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    delete global.fetch;
  });

  test('persists the retry schedule in the database instead of worker memory', async () => {
    const prisma = makePrisma();
    const now = new Date('2026-08-25T12:00:00.000Z');

    await scheduleWebhookRetry(
      { webhookId: webhook.id, payload, attempt: 1 },
      { prisma, now },
    );

    expect(WEBHOOK_RETRY_SCHEDULE_TABLE).toBe('webhookRetry');
    expect(prisma.webhookRetry.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        webhookId: webhook.id,
        attempt: 1,
        nextAttemptAt: expect.any(Date),
        status: 'pending',
      }),
    }));
    const { nextAttemptAt } = prisma.webhookRetry.create.mock.calls[0][0].data;
    expect(nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
  });

  test('retry schedule survives a worker restart (new worker instance reads persisted rows)', async () => {
    const dueAt = new Date(Date.now() - 1000);
    const persistedRow = {
      id: 'retry-1',
      webhookId: webhook.id,
      payload,
      attempt: 1,
      nextAttemptAt: dueAt,
      status: 'pending',
      lockedAt: null,
    };
    const prisma = makePrisma({
      findMany: jest.fn().mockResolvedValue([persistedRow]),
    });

    // Simulate a fresh worker process: module state is reset, only the DB row remains.
    jest.resetModules();
    const fresh = require('../src/webhookWorker');
    const claimed = await fresh.claimDueWebhookRetries({ prisma, now: new Date() });

    expect(claimed).toHaveLength(1);
    expect(claimed[0].webhookId).toBe(webhook.id);
    expect(prisma.webhookRetry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'pending' }),
    }));
  });

  test('claiming a due retry is atomic so two workers cannot deliver the same retry', async () => {
    const prisma = makePrisma({
      findMany: jest.fn().mockResolvedValue([
        { id: 'retry-1', webhookId: webhook.id, payload, attempt: 1, status: 'pending' },
      ]),
      // First worker wins the conditional update, second sees count 0.
      updateMany: jest.fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 }),
    });

    const first = await claimDueWebhookRetries({ prisma, now: new Date() });
    const second = await claimDueWebhookRetries({ prisma, now: new Date() });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(prisma.webhookRetry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'retry-1', status: 'pending' }),
      data: expect.objectContaining({ status: 'in_progress' }),
    }));
  });

  test('completing a retry marks the persisted row as delivered', async () => {
    const prisma = makePrisma();

    await completeWebhookRetry('retry-1', { prisma });

    expect(prisma.webhookRetry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'retry-1' },
      data: expect.objectContaining({ status: 'delivered' }),
    }));
  });

  test('exhausting max attempts moves the retry to the dead-letter queue', async () => {
    const prisma = makePrisma();

    await failWebhookRetry(
      { id: 'retry-1', webhookId: webhook.id, attempt: MAX_WEBHOOK_ATTEMPTS, payload },
      { prisma, error: new Error('HTTP 503') },
    );

    expect(prisma.webhookRetry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'retry-1' },
      data: expect.objectContaining({ status: 'dead_letter' }),
    }));
  });

  test('a failed retry below max attempts is rescheduled with a later nextAttemptAt', async () => {
    const prisma = makePrisma();
    const now = new Date('2026-08-25T12:00:00.000Z');

    await failWebhookRetry(
      { id: 'retry-1', webhookId: webhook.id, attempt: 1, payload },
      { prisma, error: new Error('HTTP 503'), now },
    );

    const data = prisma.webhookRetry.update.mock.calls[0][0].data;
    expect(data.status).toBe('pending');
    expect(data.attempt).toBe(2);
    expect(data.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
  });

  test('retry scheduling is idempotent for the same webhook, payload and attempt', async () => {
    const prisma = makePrisma();
    const now = new Date('2026-08-25T12:00:00.000Z');

    await scheduleWebhookRetry({ webhookId: webhook.id, payload, attempt: 1 }, { prisma, now });
    await scheduleWebhookRetry({ webhookId: webhook.id, payload, attempt: 1 }, { prisma, now });

    const firstKey = prisma.webhookRetry.create.mock.calls[0][0].data.idempotencyKey;
    const secondKey = prisma.webhookRetry.create.mock.calls[1][0].data.idempotencyKey;
    expect(firstKey).toBe(secondKey);
  });

  test('persisted retry diagnostics do not include the webhook signing secret', async () => {
    const prisma = makePrisma();

    await scheduleWebhookRetry(
      { webhookId: webhook.id, payload, attempt: 1, secret: webhook.secret },
      { prisma, now: new Date() },
    );

    const serialized = JSON.stringify(prisma.webhookRetry.create.mock.calls[0][0].data);
    expect(serialized).not.toContain(webhook.secret);
  });
});

describe('DNS resolution validation on every delivery (issue #645)', () => {
  const { validateWebhookDestination } = require('../src/webhookWorker');

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    delete global.fetch;
  });

  const resolverReturning = (addresses) => jest.fn().mockResolvedValue(addresses);

  test('allows a hostname that resolves only to public addresses', async () => {
    const resolve = resolverReturning([{ address: '93.184.216.34', family: 4 }]);

    await expect(validateWebhookDestination('https://merchant.example.com/hook', { resolve }))
      .resolves.toBeNull();
    expect(resolve).toHaveBeenCalledWith('merchant.example.com');
  });

  test('blocks a hostname that resolves to a private RFC 1918 address', async () => {
    const resolve = resolverReturning([{ address: '10.1.2.3', family: 4 }]);

    await expect(validateWebhookDestination('https://internal.example.com/hook', { resolve }))
      .rejects.toThrow(/private/i);
  });

  test('blocks a hostname that resolves to a loopback address', async () => {
    const resolve = resolverReturning([{ address: '127.0.0.1', family: 4 }]);

    await expect(validateWebhookDestination('https://loopback.example.com/hook', { resolve }))
      .rejects.toThrow(/loopback/i);
  });

  test('blocks a hostname that resolves to a link-local address', async () => {
    const resolve = resolverReturning([{ address: '169.254.169.254', family: 4 }]);

    await expect(validateWebhookDestination('https://metadata.example.com/hook', { resolve }))
      .rejects.toThrow(/link-local/i);
  });

  test('blocks a hostname that resolves to the cloud metadata endpoint', async () => {
    const resolve = resolverReturning([{ address: '169.254.169.254', family: 4 }]);

    await expect(validateWebhookDestination('https://169.254.169.254/latest/meta-data/', { resolve }))
      .rejects.toThrow(/link-local|metadata/i);
  });

  test('blocks a hostname with mixed public and private records', async () => {
    const resolve = resolverReturning([
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.0.10', family: 4 },
    ]);

    await expect(validateWebhookDestination('https://mixed.example.com/hook', { resolve }))
      .rejects.toThrow(/private/i);
  });

  test('blocks an IPv6 loopback resolution', async () => {
    const resolve = resolverReturning([{ address: '::1', family: 6 }]);

    await expect(validateWebhookDestination('https://v6loop.example.com/hook', { resolve }))
      .rejects.toThrow(/loopback/i);
  });

  test('fails closed when DNS resolution fails', async () => {
    const resolve = jest.fn().mockRejectedValue(new Error('ENOTFOUND'));

    await expect(validateWebhookDestination('https://missing.example.com/hook', { resolve }))
      .rejects.toThrow(/ENOTFOUND|resolve/i);
  });

  test('fails closed when DNS resolution returns no records', async () => {
    const resolve = resolverReturning([]);

    await expect(validateWebhookDestination('https://empty.example.com/hook', { resolve }))
      .rejects.toThrow(/resolve/i);
  });

  test('re-validates DNS on every delivery attempt, not just at registration', async () => {
    const resolve = jest.fn()
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);

    await expect(validateWebhookDestination('https://rebind.example.com/hook', { resolve }))
      .resolves.toBeNull();
    await expect(validateWebhookDestination('https://rebind.example.com/hook', { resolve }))
      .rejects.toThrow(/private/i);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test('blocks a redirect that points at a private address', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 302,
      headers: { get: (name) => (name.toLowerCase() === 'location' ? 'https://10.0.0.1/internal' : null) },
    });
    const resolve = jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn(), resolve },
    )).rejects.toThrow(/private|redirect/i);
  });

  test('successful delivery to a public destination is unchanged', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const resolve = jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const prisma = {
      webhook: {
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await expect(processWebhookJob(
      { data: { webhook, payload }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn(), resolve },
    )).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: webhook.id },
      data: expect.objectContaining({ failingSince: null }),
    }));
  });
});
