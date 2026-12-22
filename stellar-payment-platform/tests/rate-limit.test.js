'use strict';

const request = require('supertest');
const crypto = require('crypto');

// ── Mocks ────────────────────────────────────────────────────────────────────
jest.mock('dotenv', () => ({ config: jest.fn() }));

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

jest.mock('redis', () => ({
  createClient: jest.fn(() => null),
}));

jest.mock('rate-limit-redis', () => jest.fn());

jest.mock('bad-words', () =>
  jest.fn().mockImplementation(() => ({
    isProfane: jest.fn(() => false),
  })),
);

jest.mock('../middleware/idempotency', () => ({
  idempotencyMiddleware: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({
        username: 'test*localhost',
        address: 'GBCDEFGHIJKLMNOPQRSTUVWXYZ',
      }),
    },
    $transaction: jest.fn().mockResolvedValue([0, []]),
  },
}));

jest.mock('../src/cleanup-cron', () => ({ scheduleCleanupJob: jest.fn() }));
jest.mock('../src/soft-delete-purge-cron', () => ({ scheduleSoftDeletePurgeJob: jest.fn() }));

jest.mock('../src/multisigner-verifier', () => ({
  verifyMultiSignerThreshold: jest.fn().mockResolvedValue({
    success: true,
    accountId: 'GDUMMYACCOUNTIDIIIIIIIIIIIIIIIIIIIIIIIIIIIIII',
    operationType: 'management',
    requiredThreshold: 1,
    totalWeight: 1,
    signatureCount: 1,
    uniqueSignerCount: 1,
    signatures: [{ publicKey: 'GDUMMY', weight: 1, isValid: true }],
    thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
    signerCount: 1,
    errorMessage: null,
  }),
}));

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    connect: jest.fn().mockResolvedValue({
      query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
      release: jest.fn(),
    }),
    end: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    options: { max: 10 },
  })),
}));

jest.mock('../src/metrics', () => ({
  metricsMiddleware: (req, res, next) => next(),
  getMetrics: jest.fn().mockResolvedValue(''),
  getContentType: jest.fn(() => 'text/plain'),
  setMetricsSources: jest.fn(),
}));

jest.mock('@sentry/node', () => ({
  init: jest.fn(),
  setupExpressErrorHandler: jest.fn(() => (req, res, next) => next()),
}));

// /health probes Horizon over HTTP; keep it off the network.
global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });

// ── Test Suite ───────────────────────────────────────────────────────────────

const VALID_ADDRESS = 'GBCDEFGHIJKLMNOPQRSTUVWXYZ';

describe('Rate Limiting — express-rate-limit', () => {
  let app;

  beforeEach(() => {
    jest.resetModules();
    ({ app } = require('../server'));
  });

  // ── Headers ──────────────────────────────────────────────────────────────

  describe('standard headers', () => {
    it('includes RateLimit-Limit header on /federation', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.headers).toHaveProperty('ratelimit-limit');
      expect(res.headers['ratelimit-limit']).toBe('100');
    });

    it('includes RateLimit-Remaining header on /federation', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.headers).toHaveProperty('ratelimit-remaining');
    });

    it('includes RateLimit-Limit header on /register', async () => {
      const res = await request(app)
        .post('/api/v1/register')
        .send({ username: 'alice', address: VALID_ADDRESS });

      expect(res.headers).toHaveProperty('ratelimit-limit');
      expect(res.headers['ratelimit-limit']).toBe('100');
    });

    it('includes X-RateLimit-* legacy headers', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.headers).toHaveProperty('x-ratelimit-limit');
      expect(res.headers).toHaveProperty('x-ratelimit-remaining');
      expect(res.headers).toHaveProperty('x-ratelimit-reset');
    });
  });

  // ── 429 Too Many Requests ────────────────────────────────────────────────

  describe('429 Too Many Requests', () => {
    it('returns 429 when federation endpoint exceeds 100 requests', async () => {
      // Send 100 requests (should all succeed or get normal responses)
      for (let i = 0; i < 100; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }

      // The 101st request should be rate limited
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later.',
          retryable: true,
          retryAfter: expect.any(Number),
        },
      });
    });

    it('returns 429 when register endpoint exceeds 100 requests', async () => {
      const payload = { username: 'bob', address: VALID_ADDRESS };

      for (let i = 0; i < 100; i++) {
        await request(app)
          .post('/api/v1/register')
          .send(payload);
      }

      const res = await request(app)
        .post('/api/v1/register')
        .send(payload);

      expect(res.status).toBe(429);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later.',
          retryable: true,
          retryAfter: expect.any(Number),
        },
      });
    });

    it('includes Retry-After header on 429 responses', async () => {
      for (let i = 0; i < 100; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);
      expect(res.headers).toHaveProperty('retry-after');
    });
  });

  // ── Rate limit counter is shared across endpoints ────────────────────────

  describe('shared rate limit counter', () => {
    it('counts requests across /federation and /register together', async () => {
      // Exhaust the shared budget using /health
      for (let i = 0; i < 100; i++) {
        await request(app).get('/health');
      }

      // /federation should now be rate limited too
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);
    });
  });

  // ── Strict auth/login rate limit ─────────────────────────────────────────

  describe('strict auth rate limit', () => {
    it('applies a stricter limit on /auth endpoints than the global limiter', async () => {
      // The auth limiter allows only 20 requests per window, so the 21st
      // request should be rejected even though the global limit is 100.
      for (let i = 0; i < 20; i++) {
        await request(app)
          .post('/auth/verify-email')
          .send({ email: `user${i}@example.com` });
      }

      const res = await request(app)
        .post('/auth/verify-email')
        .send({ email: 'overflow@example.com' });

      expect(res.status).toBe(429);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later.',
          retryable: true,
          retryAfter: expect.any(Number),
        },
      });
    });
  });

  // ── Reset between test modules ───────────────────────────────────────────

  describe('rate limiter resets with new app instance', () => {
    it('fresh app instance has a full budget', async () => {
      // The beforeEach resetModules gives us a fresh app
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(200);
      expect(res.headers).toHaveProperty('ratelimit-limit');
    });
  });

  // ── Tiered rate limiting (authenticated vs anonymous) ────────────────────

  describe('tiered rate limiting', () => {
    const ANONYMOUS_LIMIT = 100;
    const AUTHENTICATED_LIMIT = 1000;
    const VALID_API_KEY = 'valid-api-key';
    const INVALID_API_KEY = 'invalid-api-key';

    // The API key validator is mocked so that only VALID_API_KEY is accepted.
    beforeEach(() => {
      const { prisma } = require('../prismaClient');
      const keyHash = crypto.createHash('sha256').update(VALID_API_KEY).digest('hex');
      prisma.apiKey = {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.keyHash === keyHash
              ? {
                  id: 'key-1',
                  keyHash,
                  scopes: ['read'],
                  revokedAt: null,
                  expiresAt: null,
                }
              : null,
          ),
        ),
        findFirst: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.key === VALID_API_KEY
              ? { id: 'key-1', key: VALID_API_KEY, revoked: false }
              : null,
          ),
        ),
      };
    });

    it('applies the anonymous limit to requests without an API key', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(ANONYMOUS_LIMIT));
    });

    it('applies the higher authenticated limit to valid X-Api-Key requests', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(AUTHENTICATED_LIMIT));
    });

    it('rejects invalid API credentials instead of treating them as anonymous', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', INVALID_API_KEY);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('exhausts the anonymous pool without affecting the authenticated pool', async () => {
      // Drain the anonymous budget.
      for (let i = 0; i < ANONYMOUS_LIMIT; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }

      const anonymousRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(anonymousRes.status).toBe(429);
      expect(anonymousRes.headers).toHaveProperty('retry-after');

      // The authenticated pool must still be available.
      const authenticatedRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(authenticatedRes.status).toBe(200);
      expect(authenticatedRes.headers['ratelimit-limit']).toBe(
        String(AUTHENTICATED_LIMIT),
      );
    });

    it('allows authenticated requests beyond the anonymous limit', async () => {
      // Send more requests than the anonymous limit allows.
      for (let i = 0; i < ANONYMOUS_LIMIT + 5; i++) {
        const res = await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Api-Key', VALID_API_KEY);

        expect(res.status).toBe(200);
      }
    });

    it('includes Retry-After header on authenticated 429 responses', async () => {
      for (let i = 0; i < AUTHENTICATED_LIMIT; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Api-Key', VALID_API_KEY);
      }

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(429);
      expect(res.headers).toHaveProperty('retry-after');
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later.',
          retryable: true,
          retryAfter: expect.any(Number),
        },
      });
    });
  });

  // ── Structured rate-limit decisions ──────────────────────────────────────

  describe('structured rate-limit decisions', () => {
    const ANONYMOUS_LIMIT = 100;
    const AUTHENTICATED_LIMIT = 1000;
    const VALID_API_KEY = 'valid-api-key';

    const getDecision = (res) => {
      const raw = res.headers['ratelimit-policy'] || res.headers['ratelimit'];
      if (!raw) return null;
      const parts = String(raw).split(';').map((p) => p.trim());
      const decision = {};
      for (const part of parts) {
        const [k, v] = part.split('=');
        if (k && v !== undefined) decision[k.trim()] = v.trim();
      }
      return decision;
    };

    beforeEach(() => {
      const { prisma } = require('../prismaClient');
      const keyHash = crypto.createHash('sha256').update(VALID_API_KEY).digest('hex');
      prisma.apiKey = {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.keyHash === keyHash
              ? {
                  id: 'key-1',
                  keyHash,
                  scopes: ['read'],
                  revokedAt: null,
                  expiresAt: null,
                }
              : null,
          ),
        ),
        findFirst: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.key === VALID_API_KEY
              ? { id: 'key-1', key: VALID_API_KEY, revoked: false }
              : null,
          ),
        ),
      };
    });

    it('exposes an allowed decision at the start of the window', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(ANONYMOUS_LIMIT));
      expect(Number(res.headers['ratelimit-remaining'])).toBe(ANONYMOUS_LIMIT - 1);

      const decision = getDecision(res);
      expect(decision).not.toBeNull();
      expect(decision.allowed).toBe('true');
      expect(Number(decision.limit)).toBe(ANONYMOUS_LIMIT);
      expect(Number(decision.remaining)).toBe(ANONYMOUS_LIMIT - 1);
      expect(Number(decision.reset)).toBeGreaterThan(0);
    });

    it('allows the request that exactly reaches the limit', async () => {
      for (let i = 0; i < ANONYMOUS_LIMIT - 1; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-remaining']).toBe('0');

      const decision = getDecision(res);
      expect(decision).not.toBeNull();
      expect(decision.allowed).toBe('true');
      expect(Number(decision.remaining)).toBe(0);
    });

    it('denies the request after the limit with Retry-After and reset', async () => {
      for (let i = 0; i < ANONYMOUS_LIMIT; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);
      expect(res.headers).toHaveProperty('retry-after');
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(res.headers['ratelimit-remaining']).toBe('0');
      expect(Number(res.headers['ratelimit-reset'])).toBeGreaterThan(0);

      const decision = getDecision(res);
      expect(decision).not.toBeNull();
      expect(decision.allowed).toBe('false');
      expect(Number(decision.remaining)).toBe(0);
      expect(Number(decision.reset)).toBeGreaterThan(0);
    });

    it('reports the authenticated decision with the higher limit', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(AUTHENTICATED_LIMIT));

      const decision = getDecision(res);
      expect(decision).not.toBeNull();
      expect(decision.allowed).toBe('true');
      expect(Number(decision.limit)).toBe(AUTHENTICATED_LIMIT);
      expect(Number(decision.remaining)).toBe(AUTHENTICATED_LIMIT - 1);
    });

    it('resets the decision state when the window elapses', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        for (let i = 0; i < ANONYMOUS_LIMIT; i++) {
          await request(app)
            .get('/api/v1/federation')
            .query({ q: 'client*localhost' });
        }

        const denied = await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
        expect(denied.status).toBe(429);

        // Advance past the rate-limit window (default 15 minutes).
        jest.advanceTimersByTime(16 * 60 * 1000);

        const afterReset = await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });

        expect(afterReset.status).toBe(200);
        expect(Number(afterReset.headers['ratelimit-remaining'])).toBe(
          ANONYMOUS_LIMIT - 1,
        );

        const decision = getDecision(afterReset);
        expect(decision).not.toBeNull();
        expect(decision.allowed).toBe('true');
      } finally {
        jest.useRealTimers();
      }
    });

    it('handles a missing API key header as anonymous without error', async () => {
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(ANONYMOUS_LIMIT));
      expect(getDecision(res).allowed).toBe('true');
    });

    it('handles an empty or malformed API key header safely', async () => {
      const emptyRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', '');

      expect(emptyRes.status).toBe(200);
      expect(emptyRes.headers['ratelimit-limit']).toBe(String(ANONYMOUS_LIMIT));

      const malformedRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', '   ');

      expect(malformedRes.status).toBe(200);
      expect(malformedRes.headers['ratelimit-limit']).toBe(String(ANONYMOUS_LIMIT));
      expect(malformedRes.body).not.toHaveProperty('error');
    });
  });

  // ── Structured Retry-After guidance (issue #627) ─────────────────────────

  describe('structured Retry-After guidance', () => {
    const MAX_RETRY_AFTER_SECONDS = 3600;

    async function exhaustFederationBudget() {
      for (let i = 0; i < 100; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' });
      }
    }

    it('returns a positive integer Retry-After header and matching body metadata', async () => {
      await exhaustFederationBudget();

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);

      const headerValue = res.headers['retry-after'];
      expect(headerValue).toMatch(/^\d+$/);
      const headerSeconds = Number(headerValue);
      expect(Number.isInteger(headerSeconds)).toBe(true);
      expect(headerSeconds).toBeGreaterThan(0);
      expect(headerSeconds).toBeLessThanOrEqual(MAX_RETRY_AFTER_SECONDS);

      expect(res.body.error.retryAfter).toBe(headerSeconds);
      expect(res.body.error.retryable).toBe(true);
      expect(res.body.error.code).toBe('RATE_LIMITED');
    });

    it('keeps Retry-After consistent with RateLimit-Reset when the window is nearly over', async () => {
      await exhaustFederationBudget();

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);

      const headerSeconds = Number(res.headers['retry-after']);
      expect(headerSeconds).toBeGreaterThanOrEqual(1);

      const resetHeader = res.headers['ratelimit-reset'];
      if (resetHeader !== undefined) {
        const resetSeconds = Number(resetHeader);
        expect(Number.isFinite(resetSeconds)).toBe(true);
        // Retry-After must never point past the reset of the window.
        expect(headerSeconds).toBeLessThanOrEqual(Math.max(1, Math.ceil(resetSeconds)));
      }
    });

    it('clamps Retry-After to a bounded maximum for very long windows', async () => {
      await exhaustFederationBudget();

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);

      const headerSeconds = Number(res.headers['retry-after']);
      expect(headerSeconds).toBeLessThanOrEqual(MAX_RETRY_AFTER_SECONDS);
      expect(res.body.error.retryAfter).toBeLessThanOrEqual(MAX_RETRY_AFTER_SECONDS);
    });

    it('never returns a zero or negative Retry-After value', async () => {
      await exhaustFederationBudget();

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(res.body.error.retryAfter).toBeGreaterThanOrEqual(1);
    });

    it('does not expose limiter internals or sensitive request data in the 429 body', async () => {
      await exhaustFederationBudget();

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });

      expect(res.status).toBe(429);

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toMatch(/store|clientIp|ipAddress|keyHash|apiKey|secret|token/i);
      expect(Object.keys(res.body).sort()).toEqual(['error', 'success']);
      expect(Object.keys(res.body.error).sort()).toEqual([
        'code',
        'message',
        'retryAfter',
        'retryable',
      ]);
    });

    it('returns the same structured guidance on the strict auth limiter', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app)
          .post('/auth/verify-email')
          .send({ email: `user${i}@example.com` });
      }

      const res = await request(app)
        .post('/auth/verify-email')
        .send({ email: 'overflow@example.com' });

      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toMatch(/^\d+$/);
      expect(res.body.error.retryAfter).toBe(Number(res.headers['retry-after']));
      expect(res.body.error.retryAfter).toBeGreaterThanOrEqual(1);
      expect(res.body.error.retryAfter).toBeLessThanOrEqual(MAX_RETRY_AFTER_SECONDS);
    });
  });
});
