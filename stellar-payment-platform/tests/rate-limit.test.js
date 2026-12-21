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
        },
      });
    });
  });

  // ── Trusted proxy client IP resolution (#642) ────────────────────────────

  describe('trusted proxy configuration', () => {
    const ORIGINAL_TRUST_PROXY = process.env.TRUST_PROXY;

    afterEach(() => {
      if (ORIGINAL_TRUST_PROXY === undefined) {
        delete process.env.TRUST_PROXY;
      } else {
        process.env.TRUST_PROXY = ORIGINAL_TRUST_PROXY;
      }
    });

    it('ignores X-Forwarded-For when no trusted proxy is configured', async () => {
      delete process.env.TRUST_PROXY;
      jest.resetModules();
      ({ app } = require('../server'));

      // Drain the budget for the real socket address.
      for (let i = 0; i < 100; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Forwarded-For', `10.0.0.${i % 250}`);
      }

      // A spoofed X-Forwarded-For must not grant a fresh bucket.
      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Forwarded-For', '203.0.113.99');

      expect(res.status).toBe(429);
      expect(res.headers).toHaveProperty('retry-after');
    });

    it('resolves the client IP from X-Forwarded-For when the proxy is trusted', async () => {
      process.env.TRUST_PROXY = 'loopback';
      jest.resetModules();
      ({ app } = require('../server'));

      // Drain the budget for one forwarded client.
      for (let i = 0; i < 100; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Forwarded-For', '198.51.100.10');
      }

      const limited = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Forwarded-For', '198.51.100.10');

      expect(limited.status).toBe(429);

      // A different client behind the same trusted proxy keeps its own budget.
      const other = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Forwarded-For', '198.51.100.11');

      expect(other.status).toBe(200);
      expect(other.headers['ratelimit-limit']).toBe('100');
    });

    it('rejects an invalid TRUST_PROXY value instead of trusting all proxies', async () => {
      process.env.TRUST_PROXY = 'not-a-valid-proxy-config';
      jest.resetModules();

      expect(() => require('../server')).toThrow(/TRUST_PROXY/i);
    });
  });

  // ── Per-API-key rate-limit policies (#643) ───────────────────────────────

  describe('per-API-key rate-limit policies', () => {
    const VALID_API_KEY = 'policy-api-key';
    const CUSTOM_LIMIT = 5;
    const DEFAULT_AUTHENTICATED_LIMIT = 1000;

    const mockApiKey = (overrides = {}) => {
      const { prisma } = require('../prismaClient');
      const keyHash = crypto.createHash('sha256').update(VALID_API_KEY).digest('hex');
      prisma.apiKey = {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.keyHash === keyHash
              ? {
                  id: 'key-policy',
                  keyHash,
                  scopes: ['read'],
                  revokedAt: null,
                  expiresAt: null,
                  rateLimitPerMinute: null,
                  ...overrides,
                }
              : null,
          ),
        ),
        findFirst: jest.fn(({ where }) =>
          Promise.resolve(
            where && where.key === VALID_API_KEY
              ? { id: 'key-policy', key: VALID_API_KEY, revoked: false }
              : null,
          ),
        ),
      };
    };

    it('falls back to the default authenticated limit when no policy is set', async () => {
      mockApiKey({ rateLimitPerMinute: null });

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(DEFAULT_AUTHENTICATED_LIMIT));
    });

    it('applies a custom per-key limit', async () => {
      mockApiKey({ rateLimitPerMinute: CUSTOM_LIMIT });

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(CUSTOM_LIMIT));
    });

    it('allows exactly the configured number of requests then returns 429', async () => {
      mockApiKey({ rateLimitPerMinute: CUSTOM_LIMIT });

      for (let i = 0; i < CUSTOM_LIMIT; i++) {
        const res = await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Api-Key', VALID_API_KEY);

        expect(res.status).toBe(200);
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
        },
      });
    });

    it('falls back to the default limit for invalid stored policy values', async () => {
      for (const invalid of [0, -1, 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
        jest.resetModules();
        ({ app } = require('../server'));
        mockApiKey({ rateLimitPerMinute: invalid });

        const res = await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Api-Key', VALID_API_KEY);

        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe(
          String(DEFAULT_AUTHENTICATED_LIMIT),
        );
      }
    });

    it('caps an excessively large policy at the configured maximum', async () => {
      mockApiKey({ rateLimitPerMinute: 10_000_000 });

      const res = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);

      expect(res.status).toBe(200);
      const limit = Number(res.headers['ratelimit-limit']);
      expect(Number.isFinite(limit)).toBe(true);
      expect(limit).toBeLessThan(10_000_000);
    });

    it('keeps per-key buckets isolated from the anonymous pool', async () => {
      mockApiKey({ rateLimitPerMinute: CUSTOM_LIMIT });

      for (let i = 0; i < CUSTOM_LIMIT; i++) {
        await request(app)
          .get('/api/v1/federation')
          .query({ q: 'client*localhost' })
          .set('X-Api-Key', VALID_API_KEY);
      }

      const keyRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' })
        .set('X-Api-Key', VALID_API_KEY);
      expect(keyRes.status).toBe(429);

      const anonRes = await request(app)
        .get('/api/v1/federation')
        .query({ q: 'client*localhost' });
      expect(anonRes.status).toBe(200);
      expect(anonRes.headers['ratelimit-limit']).toBe('100');
    });
  });
});
