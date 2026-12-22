'use strict';

const { fetchAdminStats } = require('../../src/services/statsService');

describe('fetchAdminStats', () => {
  test('happy path: prisma.$transaction resolves → returns correct field mapping', async () => {
    const prisma = {
      $transaction: jest.fn().mockResolvedValue([5, 3]),
      user: { count: jest.fn() },
    };
    const poolGet = jest.fn();

    const result = await fetchAdminStats(prisma, poolGet);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(poolGet).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      total_registered_users: 5,
      active_tokens: 3,
      platform_uptime_seconds: expect.any(Number),
      platform_uptime_started_at: expect.any(String),
    });
  });

  test('fallback path: prisma.$transaction rejects with P2021 → poolGet called with correct SQL', async () => {
    const fallbackError = { code: 'P2021', message: 'table not found' };
    const prisma = {
      $transaction: jest.fn().mockRejectedValue(fallbackError),
      user: { count: jest.fn() },
    };
    const poolGet = jest
      .fn()
      .mockResolvedValueOnce({ totalCount: '7' })
      .mockResolvedValueOnce({ activeCount: '4' });

    const result = await fetchAdminStats(prisma, poolGet);

    expect(poolGet).toHaveBeenCalledTimes(2);
    expect(poolGet).toHaveBeenNthCalledWith(
      1,
      'SELECT COUNT(*) AS totalCount FROM username_registry',
    );
    expect(poolGet).toHaveBeenNthCalledWith(
      2,
      'SELECT COUNT(*) AS activeCount FROM username_registry WHERE flagged_at IS NULL',
    );
    expect(result).toMatchObject({
      total_registered_users: 7,
      active_tokens: 4,
      platform_uptime_seconds: expect.any(Number),
      platform_uptime_started_at: expect.any(String),
    });
  });

  test('non-fallback error: prisma.$transaction rejects with UNKNOWN code → error is re-thrown', async () => {
    const unknownError = { code: 'UNKNOWN', message: 'something unexpected' };
    const prisma = {
      $transaction: jest.fn().mockRejectedValue(unknownError),
      user: { count: jest.fn() },
    };
    const poolGet = jest.fn();

    await expect(fetchAdminStats(prisma, poolGet)).rejects.toEqual(unknownError);
    expect(poolGet).not.toHaveBeenCalled();
  });

  describe('request deadlines', () => {
    const originalTimeout = process.env.STATS_QUERY_TIMEOUT_MS;

    afterEach(() => {
      if (originalTimeout === undefined) {
        delete process.env.STATS_QUERY_TIMEOUT_MS;
      } else {
        process.env.STATS_QUERY_TIMEOUT_MS = originalTimeout;
      }
      jest.useRealTimers();
    });

    test('normal Prisma path completes within the deadline and returns mapped fields', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = '500';
      const prisma = {
        $transaction: jest.fn().mockResolvedValue([11, 6]),
        user: { count: jest.fn() },
      };
      const poolGet = jest.fn();

      const result = await fetchAdminStats(prisma, poolGet);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(poolGet).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        total_registered_users: 11,
        active_tokens: 6,
        platform_uptime_seconds: expect.any(Number),
        platform_uptime_started_at: expect.any(String),
      });
    });

    test('fallback path completes within the deadline and returns mapped fields', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = '500';
      const fallbackError = { code: 'P2021', message: 'table not found' };
      const prisma = {
        $transaction: jest.fn().mockRejectedValue(fallbackError),
        user: { count: jest.fn() },
      };
      const poolGet = jest
        .fn()
        .mockResolvedValueOnce({ totalCount: '9' })
        .mockResolvedValueOnce({ activeCount: '2' });

      const result = await fetchAdminStats(prisma, poolGet);

      expect(poolGet).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({
        total_registered_users: 9,
        active_tokens: 2,
        platform_uptime_seconds: expect.any(Number),
        platform_uptime_started_at: expect.any(String),
      });
    });

    test('slow Prisma query rejects with the stable timeout error', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = '25';
      const prisma = {
        $transaction: jest.fn(() => new Promise(() => {})),
        user: { count: jest.fn() },
      };
      const poolGet = jest.fn();

      await expect(fetchAdminStats(prisma, poolGet)).rejects.toMatchObject({
        code: 'STATS_QUERY_TIMEOUT',
        statusCode: 504,
      });
      expect(poolGet).not.toHaveBeenCalled();
    });

    test('slow fallback query rejects with the stable timeout error', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = '25';
      const fallbackError = { code: 'P2021', message: 'table not found' };
      const prisma = {
        $transaction: jest.fn().mockRejectedValue(fallbackError),
        user: { count: jest.fn() },
      };
      const poolGet = jest.fn(() => new Promise(() => {}));

      await expect(fetchAdminStats(prisma, poolGet)).rejects.toMatchObject({
        code: 'STATS_QUERY_TIMEOUT',
        statusCode: 504,
      });
    });

    test('non-timeout errors are re-thrown unchanged even when a deadline is configured', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = '500';
      const unknownError = { code: 'UNKNOWN', message: 'something unexpected' };
      const prisma = {
        $transaction: jest.fn().mockRejectedValue(unknownError),
        user: { count: jest.fn() },
      };
      const poolGet = jest.fn();

      await expect(fetchAdminStats(prisma, poolGet)).rejects.toBe(unknownError);
      expect(poolGet).not.toHaveBeenCalled();
    });

    test('invalid deadline configuration falls back to the default instead of failing the request', async () => {
      process.env.STATS_QUERY_TIMEOUT_MS = 'not-a-number';
      const prisma = {
        $transaction: jest.fn().mockResolvedValue([1, 1]),
        user: { count: jest.fn() },
      };
      const poolGet = jest.fn();

      const result = await fetchAdminStats(prisma, poolGet);

      expect(result).toMatchObject({
        total_registered_users: 1,
        active_tokens: 1,
      });
    });
  });
});
