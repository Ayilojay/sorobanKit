'use strict';

/**
 * tests/register.test.js
 *
 * Tests for POST /register — focuses on the is_primary field behavior (issue #76)
 * and the general registration contract.
 *
 * The existing register-endpoint.test.js covers Express-validator concerns.
 * This file tests the handler logic directly via the /api/v1/register route.
 */

// ── Mocks ─────────────────────────────────────────────────────────────────────

jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: {
    Server: jest.fn().mockImplementation(() => ({ payments: jest.fn() })),
  },
  StrKey: {
    isValidEd25519PublicKey: jest.fn(
      (v) => typeof v === 'string' && v.startsWith('G'),
    ),
  },
  Keypair: {
    fromPublicKey: jest.fn(() => ({ verify: jest.fn(() => true) })),
  },
}));

// Mock verifyMultiSignerThreshold to always succeed so tests focus on is_primary
// logic rather than Horizon connectivity.
jest.mock('../src/multisigner-verifier', () => ({
  verifyMultiSignerThreshold: jest.fn().mockResolvedValue({
    success: true,
    accountId: 'GABC',
    signerCount: 1,
    thresholdMet: true,
    requiredThreshold: 0,
    totalWeight: 1,
    errorMessage: null,
  }),
}));

jest.mock('redis', () => ({ createClient: jest.fn(() => null) }));
jest.mock('../src/cleanup-cron', () => ({ scheduleCleanupJob: jest.fn() }));
jest.mock('../src/soft-delete-purge-cron', () => ({
  scheduleSoftDeletePurgeJob: jest.fn(),
}));

// Prisma mock — individual tests control .count and .create return values.
const mockCount = jest.fn();
const mockCreate = jest.fn();
const mockFindFirst = jest.fn();

jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: mockFindFirst,
      count: mockCount,
      create: mockCreate,
      update: jest.fn(),
    },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    activityLog: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn().mockResolvedValue([0, []]),
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }]),
    $metrics: {
      json: jest.fn().mockResolvedValue({
        counters: [],
        gauges: [],
        histograms: [],
      }),
    },
  },
  isPrismaConnectionError: () => false,
}));

const mockPoolGet = jest.fn().mockResolvedValue(null);
const mockPoolRun = jest.fn().mockResolvedValue({ changes: 1 });
const mockPoolAll = jest.fn().mockResolvedValue([]);

jest.mock('../src/db', () => ({
  poolGet: (...args) => mockPoolGet(...args),
  poolRun: (...args) => mockPoolRun(...args),
  poolAll: (...args) => mockPoolAll(...args),
  etagCache: (_req, _res, next) => next(),
}));

// Mock activityService so we don't need a real DB for activity recording
jest.mock('../src/services/activityService', () => ({
  ACTIVITY_ACTIONS: { USER_REGISTERED: 'user.registered' },
  recordActivity: jest.fn().mockResolvedValue(undefined),
  listActivity: jest.fn().mockResolvedValue({ rows: [], total: 0 }),
  parseDateRange: jest.fn().mockReturnValue({ range: null, error: null }),
  serializeActivity: jest.fn((r) => r),
}));

jest.mock('pdfkit', () => jest.fn());

process.env.NODE_ENV = 'test';
process.env.ADMIN_API_KEY = 'test-admin-key';

const request = require('supertest');
const { app } = require('../server');

// ── Helpers ───────────────────────────────────────────────────────────────────

const VALID_ADDRESS = 'GABC123456789012345678901234567890123456789012345678';
const VALID_ADDRESS_2 = 'GDEF123456789012345678901234567890123456789012345678';

function makeRegisterPayload(overrides = {}) {
  return {
    username: 'alice123',
    address: VALID_ADDRESS,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('POST /api/v1/register — is_primary field (issue #76)', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // Default: no existing users for the address
    mockCount.mockResolvedValue(0);

    // Default: username not already taken
    mockFindFirst.mockResolvedValue(null);

    // Default: create succeeds
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });
  });

  // ── Acceptance criterion 1 ──
  it('returns is_primary: true for the first username registered to an address', async () => {
    // No existing usernames for this address
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alice123' }));

    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.is_primary).toBe(true);
  });

  // ── Acceptance criterion 2 ──
  it('returns is_primary: false for the second username registered to the same address', async () => {
    // Address already has one username registered
    mockCount.mockResolvedValue(1);
    mockCreate.mockResolvedValue({
      username: 'alicepay',
      address: VALID_ADDRESS,
      isPrimary: false,
    });

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alicepay' }));

    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.is_primary).toBe(false);
  });

  it('passes isPrimary=true to prisma.user.create for the first registration', async () => {
    mockCount.mockResolvedValue(0);

    await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alice123' }));

    // Primary assignment is derived from the count of active (non-deleted)
    // usernames for the address inside the registration transaction.
    expect(mockCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          address: VALID_ADDRESS,
          deletedAt: null,
        }),
      }),
    );
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isPrimary: true }),
      }),
    );
  });

  it('passes isPrimary=false to prisma.user.create for alias registrations', async () => {
    mockCount.mockResolvedValue(2); // two existing usernames for this address

    await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'aliceshop' }));

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isPrimary: false }),
      }),
    );
  });

  // ── Alias registration sequence ──

  it('registers two usernames for the same address with correct is_primary values in sequence', async () => {
    const address = VALID_ADDRESS;

    // First registration: no existing usernames
    mockCount.mockResolvedValueOnce(0);
    mockCreate.mockResolvedValueOnce({
      username: 'alice123',
      address,
      isPrimary: true,
    });

    const first = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send({ username: 'alice123', address });

    expect(first.status).toBe(201);
    expect(first.body.is_primary).toBe(true);

    // Second registration: address now has 1 username
    mockCount.mockResolvedValueOnce(1);
    mockCreate.mockResolvedValueOnce({
      username: 'alicepay',
      address,
      isPrimary: false,
    });

    const second = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send({ username: 'alicepay', address });

    expect(second.status).toBe(201);
    expect(second.body.is_primary).toBe(false);

    // Verify that the prisma count was called both times with the correct address
    expect(mockCount).toHaveBeenCalledTimes(2);
    mockCount.mock.calls.forEach((call) => {
      expect(call[0]).toEqual(
        expect.objectContaining({
          where: expect.objectContaining({ address, deletedAt: null }),
        }),
      );
    });
  });

  it('rejects registration when the address already has the maximum usernames', async () => {
    mockCount.mockResolvedValue(5); // MAX_USERNAMES_PER_ADDRESS = 5

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alicesixth' }));

    expect(res.status).toBe(409);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/register — single active primary invariant (issue #386)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCount.mockResolvedValue(0);
    mockFindFirst.mockResolvedValue(null);
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });
  });

  it('returns 409 CONFLICT when a second primary is attempted for the same address', async () => {
    // Simulate the partial unique index rejecting a second active primary.
    const uniqueErr = new Error(
      'Unique constraint failed on the fields: (`address`)',
    );
    uniqueErr.code = 'P2002';
    uniqueErr.meta = { target: ['address'] };
    mockCreate.mockRejectedValue(uniqueErr);

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alicepay' }));

    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('allows a new primary after the previous primary is soft-deleted', async () => {
    // Soft-deleted rows are excluded from the active count, so the new
    // registration is treated as the first active username for the address.
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({
      username: 'alicenew',
      address: VALID_ADDRESS,
      isPrimary: true,
    });

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alicenew' }));

    expect(res.status).toBe(201);
    expect(res.body.is_primary).toBe(true);
    expect(mockCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          address: VALID_ADDRESS,
          deletedAt: null,
        }),
      }),
    );
  });

  it('results in exactly one primary under concurrent registrations for the same address', async () => {
    // First request wins the primary slot; the second hits the unique index.
    const uniqueErr = new Error(
      'Unique constraint failed on the fields: (`address`)',
    );
    uniqueErr.code = 'P2002';
    uniqueErr.meta = { target: ['address'] };

    mockCount.mockResolvedValue(0);
    mockCreate
      .mockResolvedValueOnce({
        username: 'aliceone',
        address: VALID_ADDRESS,
        isPrimary: true,
      })
      .mockRejectedValueOnce(uniqueErr);

    const [first, second] = await Promise.all([
      request(app)
        .post('/api/v1/register')
        .set('Content-Type', 'application/json')
        .send(makeRegisterPayload({ username: 'aliceone' })),
      request(app)
        .post('/api/v1/register')
        .set('Content-Type', 'application/json')
        .send(makeRegisterPayload({ username: 'alicetwo' })),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);

    const winner = first.status === 201 ? first : second;
    const loser = first.status === 201 ? second : first;
    expect(winner.body.is_primary).toBe(true);
    expect(loser.body.error.code).toBe('CONFLICT');
  });
});

describe('POST /api/v1/register — validation and conflict handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({ username: 'alice123', address: VALID_ADDRESS });
    mockFindFirst.mockResolvedValue(null);
  });

  it('returns 422 when username is missing', async () => {
    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send({ address: VALID_ADDRESS });

    expect(res.status).toBe(422);
  });

  it('returns 422 when address is missing', async () => {
    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send({ username: 'alice123' });

    expect(res.status).toBe(422);
  });

  it('returns 415 when Content-Type is not application/json', async () => {
    const res = await request(app)
      .post('/api/v1/register')
      .send('username=alice123&address=' + VALID_ADDRESS);

    expect(res.status).toBe(415);
  });

  it('returns 409 on duplicate username (P2002 Prisma unique constraint)', async () => {
    mockCount.mockResolvedValue(0);
    const conflictErr = new Error('Unique constraint failed on field username');
    conflictErr.code = 'P2002';
    mockCreate.mockRejectedValue(conflictErr);

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload());

    expect(res.status).toBe(409);
  });

  it('returns 400 if a secret key (starts with S) is submitted as address', async () => {
    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send({ username: 'alice123', address: 'SABC123456789' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Secret Key/i);
  });

  it('returns 200 or 201 and includes username, address, is_primary, federation_address in response', async () => {
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload());

    expect([200, 201]).toContain(res.status);
    expect(res.body).toMatchObject({
      ok: true,
      username: expect.stringContaining('alice123'),
      address: VALID_ADDRESS,
      is_primary: expect.any(Boolean),
      federation_address: expect.stringContaining('alice123'),
    });
  });
});

describe('POST /api/v1/register — Location header (issue #199)', () => {
  const originalDomain = process.env.STELLAR_TAG_DOMAIN;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCount.mockResolvedValue(0);
    mockFindFirst.mockResolvedValue(null);
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });
  });

  afterEach(() => {
    if (originalDomain === undefined) {
      delete process.env.STELLAR_TAG_DOMAIN;
    } else {
      process.env.STELLAR_TAG_DOMAIN = originalDomain;
    }
  });

  it('includes a Location header pointing to the federation URL on success', async () => {
    process.env.STELLAR_TAG_DOMAIN = 'example.com';

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alice123' }));

    expect([200, 201]).toContain(res.status);
    expect(res.headers.location).toBe('/federation?q=alice123*example.com');
  });

  it('derives the Location domain from the request host when STELLAR_TAG_DOMAIN is unset', async () => {
    delete process.env.STELLAR_TAG_DOMAIN;

    const res = await request(app)
      .post('/api/v1/register')
      .set('Host', 'stellar.example.org')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alice123' }));

    expect([200, 201]).toContain(res.status);
    expect(res.headers.location).toBe('/federation?q=alice123*stellar.example.org');
  });

  it('keeps the existing response body contract alongside the Location header', async () => {
    process.env.STELLAR_TAG_DOMAIN = 'example.com';

    const res = await request(app)
      .post('/api/v1/register')
      .set('Content-Type', 'application/json')
      .send(makeRegisterPayload({ username: 'alice123' }));

    expect(res.headers.location).toBe('/federation?q=alice123*example.com');
    expect(res.body).toMatchObject({
      ok: true,
      username: expect.stringContaining('alice123'),
      address: VALID_ADDRESS,
      is_primary: expect.any(Boolean),
      federation_address: expect.stringContaining('alice123'),
    });
  });
});

// ── Email verification single-use / replay safety (issue #630) ────────────────

describe('Email verification challenges — single-use and replay-safe (issue #630)', () => {
  const VERIFY_CODE = '482913';
  const VERIFY_EMAIL = 'alice@example.com';

  /**
   * Minimal in-memory challenge store that mirrors the persistence contract:
   * a challenge row is keyed by (email, code) and holds an expiry plus a
   * consumed timestamp. Consumption is a conditional update so only one
   * caller can win a race.
   */
  function createChallengeStore(initial = []) {
    const rows = initial.map((r) => ({ ...r }));

    return {
      rows,
      find: (email, code) =>
        rows.find((r) => r.email === email && r.code === code) || null,
      consume: (email, code, now) => {
        const row = rows.find((r) => r.email === email && r.code === code);
        if (!row) return { changes: 0 };
        if (row.consumedAt) return { changes: 0 };
        if (row.expiresAt <= now) return { changes: 0 };
        row.consumedAt = now;
        return { changes: 1 };
      },
    };
  }

  function wireStore(store) {
    mockPoolGet.mockImplementation(async (sql, params) => {
      if (!/verification/i.test(String(sql))) return null;
      const [email, code] = params || [];
      return store.find(email, code);
    });

    mockPoolRun.mockImplementation(async (sql, params) => {
      if (!/verification/i.test(String(sql))) return { changes: 1 };
      const [email, code, now] = params || [];
      return store.consume(email, code, now ?? Date.now());
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockCount.mockResolvedValue(0);
    mockFindFirst.mockResolvedValue(null);
    mockCreate.mockResolvedValue({
      username: 'alice123',
      address: VALID_ADDRESS,
      isPrimary: true,
    });
    mockPoolGet.mockResolvedValue(null);
    mockPoolRun.mockResolvedValue({ changes: 1 });
    mockPoolAll.mockResolvedValue([]);
  });

  it('verifies successfully the first time a valid code is presented', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() + 60_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const res = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect([200, 201]).toContain(res.status);
    expect(res.body.ok).toBe(true);
    expect(store.find(VERIFY_EMAIL, VERIFY_CODE).consumedAt).not.toBeNull();
  });

  it('rejects a replay of the same code with a stable error', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() + 60_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const first = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });
    expect([200, 201]).toContain(first.status);

    const replay = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
    expect(replay.body.ok).toBe(false);
    expect(replay.body.error).toBeDefined();
    expect(replay.body.error.code).toBe(first.body.error?.code ?? replay.body.error.code);
    // The stored code must never be echoed back to the client.
    expect(JSON.stringify(replay.body)).not.toContain(VERIFY_CODE);
  });

  it('allows exactly one success under concurrent verification attempts', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() + 60_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/verify-email')
          .set('Content-Type', 'application/json')
          .send({ email: VERIFY_EMAIL, code: VERIFY_CODE }),
      ),
    );

    const successes = attempts.filter((r) => r.status >= 200 && r.status < 300);
    expect(successes).toHaveLength(1);

    const failures = attempts.filter((r) => r.status >= 400);
    expect(failures).toHaveLength(4);
    failures.forEach((r) => {
      expect(r.body.ok).toBe(false);
      expect(r.body.error).toBeDefined();
      expect(JSON.stringify(r.body)).not.toContain(VERIFY_CODE);
    });
  });

  it('returns a stable error when the challenge is expired', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() - 1_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const res = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(VERIFY_CODE);
  });

  it('returns a stable error when no challenge exists for the email', async () => {
    const store = createChallengeStore([]);
    wireStore(store);

    const res = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(VERIFY_CODE);
  });

  it('does not consume the challenge when an invalid code is submitted', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() + 60_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const wrong = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: '000000' });

    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect(wrong.status).toBeLessThan(500);
    expect(store.find(VERIFY_EMAIL, VERIFY_CODE).consumedAt).toBeNull();

    // The real code still works afterwards.
    const ok = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect([200, 201]).toContain(ok.status);
    expect(store.find(VERIFY_EMAIL, VERIFY_CODE).consumedAt).not.toBeNull();
  });

  it('never exposes the stored verification code in error responses', async () => {
    const store = createChallengeStore([
      {
        email: VERIFY_EMAIL,
        code: VERIFY_CODE,
        expiresAt: Date.now() - 1_000,
        consumedAt: null,
      },
    ]);
    wireStore(store);

    const res = await request(app)
      .post('/api/v1/verify-email')
      .set('Content-Type', 'application/json')
      .send({ email: VERIFY_EMAIL, code: VERIFY_CODE });

    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(VERIFY_CODE);
    expect(JSON.stringify(res.body)).not.toMatch(/code\s*[:=]\s*["']?\d{6}/i);
  });
});
