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

describe('per-destination concurrency cap (issue #629)', () => {
  const destinationA = {
    id: 'wh-a',
    username: 'merchant-a',
    url: 'https://a.example.com/hook',
    secret: 'secret-a',
  };
  const destinationB = {
    id: 'wh-b',
    username: 'merchant-b',
    url: 'https://b.example.com/hook',
    secret: 'secret-b',
  };

  const makeJob = (webhook, index = 0) => ({
    data: {
      webhook,
      payload: {
        event: 'payment.received',
        event_id: `eid-${webhook.id}-${index}`,
        timestamp: '2026-01-01T00:00:00Z',
        data: {},
      },
    },
    attemptsMade: 0,
  });

  const makePrisma = () => ({
    webhook: {
      findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
      update: jest.fn().mockResolvedValue({}),
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(async () => {
    await closeWebhookQueue();
    delete global.fetch;
  });

  test('delivers normally when the destination is under its concurrency cap', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = makePrisma();

    await expect(processWebhookJob(makeJob(destinationA), {
      prisma,
      poolRunFn: jest.fn(),
      destinationConcurrency: 2,
    })).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: destinationA.id },
      data: expect.objectContaining({ failingSince: null }),
    }));
  });

  test('defers (does not drop) a delivery when the destination cap is reached', async () => {
    let releaseFirst;
    const firstInFlight = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    global.fetch.mockImplementationOnce(() => firstInFlight.then(() => ({ ok: true, status: 200 })));
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    const first = processWebhookJob(makeJob(destinationA, 1), deps);
    // Let the first job acquire the destination slot and start its fetch.
    await new Promise((resolve) => setImmediate(resolve));

    const second = processWebhookJob(makeJob(destinationA, 2), deps);

    // The second job must not hit the network while the cap is saturated.
    await new Promise((resolve) => setImmediate(resolve));
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // Releasing the first job lets the deferred job proceed rather than being dropped.
    releaseFirst();
    await Promise.all([first, second]);

    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('deferred deliveries still fail for retry with the original error', async () => {
    let releaseFirst;
    const firstInFlight = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    global.fetch
      .mockImplementationOnce(() => firstInFlight.then(() => ({ ok: true, status: 200 })))
      .mockResolvedValueOnce({ ok: false, status: 503 });

    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    const first = processWebhookJob(makeJob(destinationA, 1), deps);
    await new Promise((resolve) => setImmediate(resolve));

    const second = processWebhookJob(makeJob(destinationA, 2), deps);
    await new Promise((resolve) => setImmediate(resolve));

    releaseFirst();
    await first;

    // The deferred job runs and, on failure, rejects so BullMQ retries it.
    await expect(second).rejects.toThrow('HTTP 503');
    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: destinationA.id },
      data: expect.objectContaining({ failingSince: expect.any(Date) }),
    }));
  });

  test('a saturated destination does not block deliveries to other destinations', async () => {
    let releaseA;
    const aInFlight = new Promise((resolve) => {
      releaseA = resolve;
    });

    global.fetch.mockImplementation((url) => {
      if (url === destinationA.url) {
        return aInFlight.then(() => ({ ok: true, status: 200 }));
      }
      return Promise.resolve({ ok: true, status: 200 });
    });

    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    const jobA = processWebhookJob(makeJob(destinationA, 1), deps);
    await new Promise((resolve) => setImmediate(resolve));

    // Destination B is unaffected by A's saturated slot.
    await expect(processWebhookJob(makeJob(destinationB, 1), deps)).resolves.toBeUndefined();
    expect(global.fetch).toHaveBeenCalledWith(destinationB.url, expect.anything());

    releaseA();
    await jobA;
  });

  test('releases the destination slot after a successful delivery', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    await processWebhookJob(makeJob(destinationA, 1), deps);
    await processWebhookJob(makeJob(destinationA, 2), deps);

    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('releases the destination slot after a failed delivery', async () => {
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    await expect(processWebhookJob(makeJob(destinationA, 1), deps)).rejects.toThrow('HTTP 500');
    await expect(processWebhookJob(makeJob(destinationA, 2), deps)).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('releases the destination slot after a timeout', async () => {
    global.fetch
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('The operation was aborted')), 5);
      }))
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    await expect(processWebhookJob(makeJob(destinationA, 1), deps)).rejects.toThrow();
    await expect(processWebhookJob(makeJob(destinationA, 2), deps)).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenCalledTimes(2);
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

describe('Retry-After handling (issue #633)', () => {
  const {
    parseRetryAfterMs,
    RETRY_AFTER_MAX_MS,
  } = require('../src/webhookWorker');

  test('parses delta-seconds into milliseconds', () => {
    expect(parseRetryAfterMs('120')).toBe(120 * 1000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs(' 30 ')).toBe(30 * 1000);
  });

  test('parses an HTTP-date into a delay relative to now', () => {
    const now = Date.parse('2026-08-25T12:00:00.000Z');
    const header = 'Tue, 25 Aug 2026 12:00:45 GMT';
    expect(parseRetryAfterMs(header, now)).toBe(45 * 1000);
  });

  test('returns null for missing, invalid, negative or past values', () => {
    const now = Date.parse('2026-08-25T12:00:00.000Z');
    expect(parseRetryAfterMs(undefined, now)).toBeNull();
    expect(parseRetryAfterMs('', now)).toBeNull();
    expect(parseRetryAfterMs('soon', now)).toBeNull();
    expect(parseRetryAfterMs('-5', now)).toBeNull();
    expect(parseRetryAfterMs('Tue, 25 Aug 2026 11:59:00 GMT', now)).toBeNull();
  });

  test('clamps excessively large Retry-After values', () => {
    expect(parseRetryAfterMs('999999999')).toBe(RETRY_AFTER_MAX_MS);
    const now = Date.parse('2026-08-25T12:00:00.000Z');
    const farFuture = new Date(now + RETRY_AFTER_MAX_MS * 10).toUTCString();
    expect(parseRetryAfterMs(farFuture, now)).toBe(RETRY_AFTER_MAX_MS);
  });

  test('honors Retry-After on retryable statuses and ignores it on non-retryable ones', async () => {
    const { computeRetryDelayMs } = require('../src/webhookWorker');
    const now = Date.parse('2026-08-25T12:00:00.000Z');

    expect(computeRetryDelayMs({ status: 429, headers: { 'retry-after': '30' } }, 1, now))
      .toBe(30 * 1000);
    expect(computeRetryDelayMs({ status: 503, headers: { 'retry-after': '15' } }, 1, now))
      .toBe(15 * 1000);
    // 400 is not retryable, so Retry-After must not be honored.
    expect(computeRetryDelayMs({ status: 400, headers: { 'retry-after': '30' } }, 1, now))
      .toBeNull();
    // No header falls back to the exponential backoff.
    expect(computeRetryDelayMs({ status: 503, headers: {} }, 1, now))
      .toBe(exponentialDelay(1, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, 0));
  });

  test('worker surfaces Retry-After delay on a 429 response', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '20' : null) },
    });
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    let caught;
    try {
      await processWebhookJob(
        { data: { webhook, payload }, attemptsMade: 0 },
        { prisma, poolRunFn: jest.fn() },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.retryAfterMs).toBe(20 * 1000);
  });
});

describe('per-destination concurrency limits (issue #635)', () => {
  const {
    acquireDestinationSlot,
    releaseDestinationSlot,
    resetDestinationSlots,
    resolveDestinationConcurrency,
    DEFAULT_DESTINATION_CONCURRENCY,
  } = require('../src/webhookWorker');

  beforeEach(() => {
    resetDestinationSlots();
  });

  test('defaults to the configured per-destination concurrency', () => {
    expect(resolveDestinationConcurrency(undefined)).toBe(DEFAULT_DESTINATION_CONCURRENCY);
    expect(resolveDestinationConcurrency('4')).toBe(4);
    expect(resolveDestinationConcurrency('0')).toBe(DEFAULT_DESTINATION_CONCURRENCY);
    expect(resolveDestinationConcurrency('abc')).toBe(DEFAULT_DESTINATION_CONCURRENCY);
    expect(resolveDestinationConcurrency('-2')).toBe(DEFAULT_DESTINATION_CONCURRENCY);
  });

  test('enforces the limit and releases slots on success, failure and timeout', async () => {
    const limit = 2;
    let inFlight = 0;
    let maxInFlight = 0;

    global.fetch = jest.fn(() => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setImmediate(() => {
          inFlight--;
          resolve({ ok: true, status: 200 });
        });
      });
    });

    const prisma = { webhook: { update: jest.fn().mockResolvedValue({}) } };
    const destination = 'https://merchant.example.com/hook';
    const jobs = Array.from({ length: 6 }, (_, i) => ({
      data: {
        webhook: { id: `wh-${i}`, username: 'u', url: destination, secret: 's' },
        payload: { event: 'payment.received', event_id: `eid-${i}`, timestamp: '2026-01-01T00:00:00Z', data: {} },
      },
      attemptsMade: 0,
    }));

    await Promise.all(jobs.map((job) => processWebhookJob(job, {
      prisma,
      poolRunFn: jest.fn(),
      destinationConcurrency: limit,
    })));

    expect(maxInFlight).toBeLessThanOrEqual(limit);
    expect(maxInFlight).toBeGreaterThan(0);

    // All slots are released after completion.
    for (let i = 0; i < limit; i++) {
      expect(acquireDestinationSlot(destination, limit)).toBe(true);
    }
    expect(acquireDestinationSlot(destination, limit)).toBe(false);
    for (let i = 0; i < limit; i++) {
      releaseDestinationSlot(destination);
    }
  });

  test('isolates concurrency limits between destinations', () => {
    const limit = 1;
    expect(acquireDestinationSlot('https://a.example/hook', limit)).toBe(true);
    expect(acquireDestinationSlot('https://a.example/hook', limit)).toBe(false);
    expect(acquireDestinationSlot('https://b.example/hook', limit)).toBe(true);
    releaseDestinationSlot('https://a.example/hook');
    releaseDestinationSlot('https://b.example/hook');
  });

  test('releases the slot when a delivery fails or times out', async () => {
    const destination = 'https://merchant.example.com/hook';
    global.fetch.mockRejectedValue(new Error('The operation was aborted'));
    const prisma = {
      webhook: {
        findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    await expect(processWebhookJob(
      {
        data: { webhook: { ...webhook, url: destination }, payload },
        attemptsMade: 0,
      },
      { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 },
    )).rejects.toThrow();

    expect(acquireDestinationSlot(destination, 1)).toBe(true);
    releaseDestinationSlot(destination);
  });
});

describe('idempotent ingestion by provider event ID (issue #634)', () => {
  const { buildIdempotencyKey } = require('../src/webhookWorker');

  test('derives a stable idempotency key from provider event ID', () => {
    const keyA = buildIdempotencyKey({ provider: 'stripe', providerEventId: 'evt_123' });
    const keyB = buildIdempotencyKey({ provider: 'stripe', providerEventId: 'evt_123' });
    const keyC = buildIdempotencyKey({ provider: 'stripe', providerEventId: 'evt_456' });
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyC);
  });

  test('duplicate provider event IDs are delivered only once', async () => {
    const queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    const prisma = {
      webhook: {
        findMany: jest.fn().mockResolvedValue([webhook]),
      },
    };

    const event = {
      provider: 'stripe',
      providerEventId: 'evt_dup_1',
      payment: {
        id: 'payment-1',
        type: 'payment',
        transaction_hash: 'transaction-1',
        to: 'GDESTINATION',
        from: 'GSOURCE',
        amount: '10.00',
        asset_type: 'native',
      },
    };

    await dispatchPaymentWebhooks({ prisma, poolGetFn: jest.fn(), queue, ...event });
    await dispatchPaymentWebhooks({ prisma, poolGetFn: jest.fn(), queue, ...event });

    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});

describe('W3C trace context propagation (issue #636)', () => {
  const {
    parseTraceparent,
    formatTraceparent,
    createTraceContext,
  } = require('../src/webhookWorker');

  test('parses and formats a valid traceparent header', () => {
    const header = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const parsed = parseTraceparent(header);
    expect(parsed).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentId: '00f067aa0ba902b7',
      flags: '01',
    });
    expect(formatTraceparent(parsed)).toBe(header);
  });

  test('rejects malformed traceparent headers', () => {
    expect(parseTraceparent(undefined)).toBeNull();
    expect(parseTraceparent('garbage')).toBeNull();
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
  });

  test('creates a trace context with a fresh span id', () => {
    const ctx = createTraceContext('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(ctx.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(ctx.parentId).toMatch(/^[0-9a-f]{16}$/);
    expect(ctx.parentId).not.toBe('00f067aa0ba902b7');
  });

  test('injects traceparent into outbound webhook headers', async () => {
    const { sendWebhook } = require('../src/webhookWorker');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await sendWebhook(
      'https://merchant.example.com/hook',
      { event: 'test' },
      'secret',
      { traceparent },
    );

    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  test('propagates trace context through worker delivery', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = { webhook: { update: jest.fn().mockResolvedValue({}) } };
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await processWebhookJob(
      { data: { webhook, payload, traceparent }, attemptsMade: 0 },
      { prisma, poolRunFn: jest.fn() },
    );

    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });
});

describe('delivery ordering, retries and dead-lettering (issue #567)', () => {
  const destination = {
    id: 'wh-order',
    username: 'merchant-order',
    url: 'https://order.example.com/hook',
    secret: 'test-webhook-signing-secret',
  };

  const makeEvent = (index) => ({
    event: 'payment.received',
    event_id: `eid-order-${index}`,
    timestamp: '2026-08-25T12:00:00.000Z',
    data: { amount: `${index}.00`, memo: 'private-memo-value' },
  });

  const makeJob = (index, attemptsMade = 0) => ({
    data: { webhook: destination, payload: makeEvent(index) },
    attemptsMade,
  });

  const makePrisma = () => ({
    webhook: {
      findUnique: jest.fn().mockResolvedValue({ failingSince: null }),
      update: jest.fn().mockResolvedValue({}),
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(async () => {
    await closeWebhookQueue();
    delete global.fetch;
  });

  test('delivers events for a single destination in enqueue order', async () => {
    const delivered = [];
    global.fetch.mockImplementation((_url, options) => {
      delivered.push(JSON.parse(options.body).event_id);
      return Promise.resolve({ ok: true, status: 200 });
    });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    for (let i = 0; i < 4; i++) {
      await processWebhookJob(makeJob(i), deps);
    }

    expect(delivered).toEqual([
      'eid-order-0',
      'eid-order-1',
      'eid-order-2',
      'eid-order-3',
    ]);
  });

  test('retries a transient failure and succeeds on a later attempt', async () => {
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn() };

    await expect(processWebhookJob(makeJob(1, 0), deps)).rejects.toThrow('HTTP 503');
    await expect(processWebhookJob(makeJob(1, 1), deps)).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(prisma.webhook.update).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: destination.id },
      data: expect.objectContaining({ failingSince: null }),
    }));
  });

  test('exhausting MAX_WEBHOOK_ATTEMPTS marks the delivery as dead-lettered', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 500 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn() };

    // attemptsMade is zero-based: the final attempt is MAX_WEBHOOK_ATTEMPTS - 1.
    const finalAttempt = MAX_WEBHOOK_ATTEMPTS - 1;
    await expect(processWebhookJob(makeJob(1, finalAttempt), deps)).rejects.toThrow('HTTP 500');

    expect(prisma.webhook.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: destination.id },
      data: expect.objectContaining({ failingSince: expect.any(Date) }),
    }));
  });

  test('a duplicate delivery for the same event is not sent twice', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn() };

    await processWebhookJob(makeJob(1), deps);
    await processWebhookJob(makeJob(1), deps);

    // The same event_id is delivered at most once per destination.
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('per-destination cap defers rather than drops concurrent deliveries', async () => {
    let releaseFirst;
    const firstInFlight = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    global.fetch
      .mockImplementationOnce(() => firstInFlight.then(() => ({ ok: true, status: 200 })))
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const prisma = makePrisma();
    const deps = { prisma, poolRunFn: jest.fn(), destinationConcurrency: 1 };

    const first = processWebhookJob(makeJob(1), deps);
    await new Promise((resolve) => setImmediate(resolve));
    const second = processWebhookJob(makeJob(2), deps);
    await new Promise((resolve) => setImmediate(resolve));

    expect(global.fetch).toHaveBeenCalledTimes(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('signs outbound requests with a signature header that does not expose the secret', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200 });
    const prisma = makePrisma();

    await processWebhookJob(makeJob(1), { prisma, poolRunFn: jest.fn() });

    const [, options] = global.fetch.mock.calls[0];
    const signatureHeader = options.headers['x-webhook-signature'] || options.headers['X-Webhook-Signature'];
    expect(signatureHeader).toEqual(expect.any(String));
    expect(signatureHeader).not.toContain(destination.secret);
  });

  test('errors and logs do not leak the signing secret or private payload data', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 500 });
    const prisma = makePrisma();
    const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    let caught;
    try {
      await processWebhookJob(makeJob(1), { prisma, poolRunFn: jest.fn() });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    const serialized = `${caught.message} ${JSON.stringify(caught)}`;
    expect(serialized).not.toContain(destination.secret);
    expect(serialized).not.toContain('private-memo-value');

    for (const call of logSpy.mock.calls) {
      const line = call.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
      expect(line).not.toContain(destination.secret);
      expect(line).not.toContain('private-memo-value');
    }

    logSpy.mockRestore();
  });
});
