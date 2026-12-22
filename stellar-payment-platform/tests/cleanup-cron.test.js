'use strict';

/**
 * Unit tests for src/cleanup-cron.js.
 */

jest.mock('node-cron', () => ({
  schedule: jest.fn(),
}));

jest.mock('../src/logger', () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

const cron = require('node-cron');
const { logger } = require('../src/logger');
const {
  runCleanup,
  scheduleCleanupJob,
  STALE_THRESHOLD_DAYS,
  IDEMPOTENCY_RETENTION_DAYS,
  IDEMPOTENCY_PURGE_BATCH_SIZE,
} = require('../src/cleanup-cron');

describe('runCleanup', () => {
  it('prunes stale rows not in the active set and flags active rows', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 5 }),
      },
    };

    const previousMaxAgeDays = process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = '14';
    let result;
    try {
      result = await runCleanup(prisma);
    } finally {
      if (previousMaxAgeDays === undefined) {
        delete process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
      } else {
        process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = previousMaxAgeDays;
      }
    }

    expect(result).toEqual({ pruned: 3, flagged: 1, dlqPruned: 2, idempotencyPruned: 5 });

    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'deleteMany',
      count: 3,
    });
    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'updateMany',
      count: 1,
    });
    expect(logger.info).toHaveBeenCalledWith('[cleanup-cron] Pruned old webhook DLQ entries', {
      count: 2,
    });
    expect(logger.info).toHaveBeenCalledWith('[cleanup-cron] Pruned expired idempotency records', {
      count: 5,
    });

    const deleteWhere = prisma.user.deleteMany.mock.calls[0][0].where;
    expect(deleteWhere.address.notIn).toEqual([
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
    ]);
    expect(deleteWhere.createdAt.lt).toBeInstanceOf(Date);

    const dlqDeleteWhere = prisma.webhookDLQ.deleteMany.mock.calls[0][0].where;
    expect(dlqDeleteWhere.movedAt.lt).toBeInstanceOf(Date);
    const expectedDlqCutoff = new Date();
    expectedDlqCutoff.setDate(expectedDlqCutoff.getDate() - 14);
    expect(Math.abs(dlqDeleteWhere.movedAt.lt.getTime() - expectedDlqCutoff.getTime())).toBeLessThan(2000);

    const updateWhere = prisma.user.updateMany.mock.calls[0][0].where;
    expect(updateWhere.address.in).toEqual([
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
    ]);
    expect(updateWhere.flaggedAt).toBeNull();
    expect(prisma.user.updateMany.mock.calls[0][0].data.flaggedAt).toBeInstanceOf(Date);
  });

  it('computes the cutoff from STALE_THRESHOLD_DAYS', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await runCleanup(prisma);

    const cutoff = prisma.user.deleteMany.mock.calls[0][0].where.createdAt.lt;
    const expected = new Date();
    expected.setDate(expected.getDate() - STALE_THRESHOLD_DAYS);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('defaults DLQ retention to 30 days when unset', async () => {
    const previousMaxAgeDays = process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    delete process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    try {
      await runCleanup(prisma);
    } finally {
      if (previousMaxAgeDays !== undefined) {
        process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = previousMaxAgeDays;
      }
    }

    const cutoff = prisma.webhookDLQ.deleteMany.mock.calls[0][0].where.movedAt.lt;
    const expected = new Date();
    expected.setDate(expected.getDate() - 30);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('purges only expired idempotency records using the retention cutoff', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
      },
    };

    const result = await runCleanup(prisma);

    expect(result.idempotencyPruned).toBe(4);
    expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledTimes(1);

    const where = prisma.idempotencyRecord.deleteMany.mock.calls[0][0].where;
    expect(where.createdAt.lt).toBeInstanceOf(Date);
    const expected = new Date();
    expected.setDate(expected.getDate() - IDEMPOTENCY_RETENTION_DAYS);
    expect(Math.abs(where.createdAt.lt.getTime() - expected.getTime())).toBeLessThan(2000);
    // Only expired records are targeted; no other filter narrows the purge.
    expect(Object.keys(where)).toEqual(['createdAt']);
  });

  it('defaults idempotency retention to 24 hours when unset', async () => {
    const previousRetention = process.env.IDEMPOTENCY_RETENTION_HOURS;
    delete process.env.IDEMPOTENCY_RETENTION_HOURS;
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    try {
      await runCleanup(prisma);
    } finally {
      if (previousRetention === undefined) {
        delete process.env.IDEMPOTENCY_RETENTION_HOURS;
      } else {
        process.env.IDEMPOTENCY_RETENTION_HOURS = previousRetention;
      }
    }

    const cutoff = prisma.idempotencyRecord.deleteMany.mock.calls[0][0].where.createdAt.lt;
    const expected = new Date(Date.now() - 24 * 60 * 60 * 1000);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('honours IDEMPOTENCY_RETENTION_HOURS when configured', async () => {
    const previousRetention = process.env.IDEMPOTENCY_RETENTION_HOURS;
    process.env.IDEMPOTENCY_RETENTION_HOURS = '6';
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    try {
      await runCleanup(prisma);
    } finally {
      if (previousRetention === undefined) {
        delete process.env.IDEMPOTENCY_RETENTION_HOURS;
      } else {
        process.env.IDEMPOTENCY_RETENTION_HOURS = previousRetention;
      }
    }

    const cutoff = prisma.idempotencyRecord.deleteMany.mock.calls[0][0].where.createdAt.lt;
    const expected = new Date(Date.now() - 6 * 60 * 60 * 1000);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('falls back to the default retention for invalid IDEMPOTENCY_RETENTION_HOURS values', async () => {
    const previousRetention = process.env.IDEMPOTENCY_RETENTION_HOURS;
    process.env.IDEMPOTENCY_RETENTION_HOURS = 'not-a-number';
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    try {
      await runCleanup(prisma);
    } finally {
      if (previousRetention === undefined) {
        delete process.env.IDEMPOTENCY_RETENTION_HOURS;
      } else {
        process.env.IDEMPOTENCY_RETENTION_HOURS = previousRetention;
      }
    }

    const cutoff = prisma.idempotencyRecord.deleteMany.mock.calls[0][0].where.createdAt.lt;
    const expected = new Date(Date.now() - 24 * 60 * 60 * 1000);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('bounds each idempotency purge batch and loops until drained', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest
          .fn()
          .mockResolvedValueOnce({ count: IDEMPOTENCY_PURGE_BATCH_SIZE })
          .mockResolvedValueOnce({ count: IDEMPOTENCY_PURGE_BATCH_SIZE })
          .mockResolvedValueOnce({ count: 2 }),
      },
    };

    const result = await runCleanup(prisma);

    expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledTimes(3);
    for (const call of prisma.idempotencyRecord.deleteMany.mock.calls) {
      expect(call[0].take).toBe(IDEMPOTENCY_PURGE_BATCH_SIZE);
    }
    expect(result.idempotencyPruned).toBe(IDEMPOTENCY_PURGE_BATCH_SIZE * 2 + 2);
  });

  it('stops looping when a batch returns zero rows', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    const result = await runCleanup(prisma);

    expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledTimes(1);
    expect(result.idempotencyPruned).toBe(0);
  });

  it('does not log idempotency record contents when purging', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 7 }),
      },
    };

    await runCleanup(prisma);

    const idempotencyLogCalls = logger.info.mock.calls.filter(
      ([message]) => message === '[cleanup-cron] Pruned expired idempotency records',
    );
    expect(idempotencyLogCalls.length).toBeGreaterThan(0);
    for (const [, payload] of idempotencyLogCalls) {
      expect(payload).toEqual({ count: expect.any(Number) });
    }
  });

  it('propagates idempotency purge failures to the caller', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockRejectedValue(new Error('idempotency store unavailable')),
      },
    };

    await expect(runCleanup(prisma)).rejects.toThrow('idempotency store unavailable');
  });
});

describe('scheduleCleanupJob', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registers a weekly Sunday-midnight cron job', () => {
    scheduleCleanupJob({ user: {} });
    expect(cron.schedule).toHaveBeenCalledWith('0 0 * * 0', expect.any(Function));
    expect(logger.info).toHaveBeenCalledWith(
      '[cleanup-cron] Weekly cleanup job scheduled (Sundays at midnight).',
    );
  });

  it('runs the purge and logs the result when the callback fires', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
    };

    scheduleCleanupJob(prisma);
    await scheduledCallback();

    expect(prisma.user.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.webhookDLQ.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'deleteMany',
      count: 2,
    });
    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'updateMany',
      count: 1,
    });
    expect(logger.info).toHaveBeenCalledWith('[cleanup-cron] Sweep complete', {
      pruned: 2,
      flagged: 1,
      dlqPruned: 4,
      idempotencyPruned: 3,
      total: 10,
    });
  });

  it('logs an error when the sweep fails', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    const prisma = {
      user: {
        deleteMany: jest.fn().mockRejectedValue(new Error('db down')),
        updateMany: jest.fn(),
      },
      webhookDLQ: {
        deleteMany: jest.fn(),
      },
      idempotencyRecord: {
        deleteMany: jest.fn(),
      },
    };

    scheduleCleanupJob(prisma);
    await scheduledCallback();

    expect(logger.error).toHaveBeenCalledWith('[cleanup-cron] Sweep failed:', 'db down');
  });

  it('logs an error when the idempotency purge fails', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockRejectedValue(new Error('idempotency store unavailable')),
      },
    };

    scheduleCleanupJob(prisma);
    await scheduledCallback();

    expect(logger.error).toHaveBeenCalledWith(
      '[cleanup-cron] Sweep failed:',
      'idempotency store unavailable',
    );
  });
});

describe('cleanup job shutdown', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makePrisma() {
    return {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
  }

  it('stops the scheduled task and awaits an in-flight sweep', async () => {
    let scheduledCallback;
    const task = { stop: jest.fn() };
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
      return task;
    });

    let resolveDelete;
    const prisma = makePrisma();
    prisma.user.deleteMany.mockImplementation(
      () => new Promise((resolve) => {
        resolveDelete = resolve;
      }),
    );

    const handle = scheduleCleanupJob(prisma);
    expect(typeof handle.stop).toBe('function');

    const inFlight = scheduledCallback();
    await Promise.resolve();

    const stopPromise = handle.stop();
    expect(task.stop).toHaveBeenCalledTimes(1);

    let settled = false;
    stopPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveDelete({ count: 0 });
    await stopPromise;
    await inFlight;
    expect(settled).toBe(true);
  });

  it('does not run the sweep after stop has been called', async () => {
    let scheduledCallback;
    const task = { stop: jest.fn() };
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
      return task;
    });

    const prisma = makePrisma();
    const handle = scheduleCleanupJob(prisma);
    await handle.stop();

    await scheduledCallback();

    expect(prisma.user.deleteMany).not.toHaveBeenCalled();
    expect(prisma.webhookDLQ.deleteMany).not.toHaveBeenCalled();
    expect(prisma.idempotencyRecord.deleteMany).not.toHaveBeenCalled();
  });

  it('treats a second stop call as a no-op', async () => {
    const task = { stop: jest.fn() };
    cron.schedule.mockImplementation(() => task);

    const prisma = makePrisma();
    const handle = scheduleCleanupJob(prisma);

    await handle.stop();
    await handle.stop();

    expect(task.stop).toHaveBeenCalledTimes(1);
  });
});