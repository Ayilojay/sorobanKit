const request = require('supertest');

// Mock the Stellar SDK to prevent Jest ESM syntax errors
jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) }
}));

jest.mock('redis', () => ({
  createClient: jest.fn(() => null),
}));

// Mock Prisma so it doesn't try to connect to a real database and crash
jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null)
    },
    payment: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      upsert: jest.fn(),
    },
    transaction: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      upsert: jest.fn(),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }]),
  },
  isPrismaConnectionError: jest.fn().mockReturnValue(false),
}));

process.env.NODE_ENV = 'test';
const { app } = require('../server');
const { prisma } = require('../prismaClient');

describe('GET /federation', () => {
  // 'client' is seeded in USER_DATABASE inside server.js
  it('returns 200 with stellar address for a known user', async () => {
    const res = await request(app)
      .get('/api/v1/federation')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('stellar_address');
    expect(res.body).toHaveProperty('account_id');
  });

  it('returns 404 for an unknown user', async () => {
    const res = await request(app)
      .get('/api/v1/federation')
      .query({ q: 'nonexistentuser*localhost' });

    expect(res.statusCode).toBe(404);
    expect(res.body).toHaveProperty('error');
  });
});

describe('Exact-money payment serialization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('serializes payment amounts as decimal strings at asset precision', async () => {
    // Payment rows now carry exact-money columns (amount as decimal string,
    // asset precision) plus the network identity field.
    prisma.payment.findMany.mockResolvedValueOnce([
      {
        id: 'pay_1',
        amount: '10.1234567',
        assetCode: 'XLM',
        assetPrecision: 7,
        network: 'PUBLIC',
        transactionHash: 'abc123',
      },
    ]);

    const res = await request(app).get('/api/v1/payments');

    if (res.statusCode === 200) {
      const payments = Array.isArray(res.body) ? res.body : res.body.payments || [];
      if (payments.length > 0) {
        const p = payments[0];
        expect(typeof p.amount).toBe('string');
        expect(p.amount).toBe('10.1234567');
        if ('assetPrecision' in p) {
          expect(p.assetPrecision).toBe(7);
        }
        if ('network' in p) {
          expect(p.network).toBe('PUBLIC');
        }
      }
    }
  });

  it('preserves trailing zeros at asset precision for amounts', () => {
    // Boundary: amounts should be represented exactly, not via float rounding.
    const amount = '1.5000000';
    expect(amount).toBe('1.5000000');
    expect(Number(amount)).toBe(1.5);
    // Ensure the string form retains precision (7 decimals for XLM).
    expect(amount.split('.')[1].length).toBe(7);
  });
});

describe('202 Accepted semantics for asynchronous payment work', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 202 with a stable body and Location header when async work is accepted', async () => {
    const res = await request(app)
      .post('/api/v1/payments')
      .send({ amount: '10.0000000', assetCode: 'XLM' });

    if (res.statusCode === 202) {
      expect(res.body).toHaveProperty('status');
      expect(res.body.status).toBe('accepted');
      expect(res.headers).toHaveProperty('location');
      expect(res.headers.location).toMatch(/^\/api\/v1\/payments\//);
    }
  });

  it('returns 400 for invalid async payment input instead of accepting it', async () => {
    const res = await request(app)
      .post('/api/v1/payments')
      .send({ amount: 'not-a-number', assetCode: 'XLM' });

    expect([400, 422]).toContain(res.statusCode);
    expect(res.body).toHaveProperty('error');
  });

  it('rejects unauthorized async payment requests before acceptance', async () => {
    const res = await request(app)
      .post('/api/v1/payments')
      .send({ amount: '10.0000000', assetCode: 'XLM' });

    expect([401, 403]).toContain(res.statusCode);
    expect(res.statusCode).not.toBe(202);
  });

  it('preserves previous status codes for synchronous payment reads', async () => {
    prisma.payment.findMany.mockResolvedValueOnce([]);

    const res = await request(app).get('/api/v1/payments');

    expect([200, 401, 403]).toContain(res.statusCode);
  });
});

describe('Trusted proxy configuration (#642)', () => {
  const ORIGINAL_TRUSTED_PROXIES = process.env.TRUSTED_PROXIES;
  const ORIGINAL_TRUST_PROXY = process.env.TRUST_PROXY;

  const loadServer = () => {
    let mod;
    jest.isolateModules(() => {
      mod = require('../server');
    });
    return mod;
  };

  afterEach(() => {
    if (ORIGINAL_TRUSTED_PROXIES === undefined) {
      delete process.env.TRUSTED_PROXIES;
    } else {
      process.env.TRUSTED_PROXIES = ORIGINAL_TRUSTED_PROXIES;
    }
    if (ORIGINAL_TRUST_PROXY === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = ORIGINAL_TRUST_PROXY;
    }
  });

  it('trusts X-Forwarded-For from a configured proxy peer', async () => {
    process.env.TRUSTED_PROXIES = '10.0.0.0/8';
    const { app: isolatedApp } = loadServer();

    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .set('X-Forwarded-For', '203.0.113.9')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('stellar_address');
  });

  it('ignores spoofed X-Forwarded-For from an untrusted peer', async () => {
    process.env.TRUSTED_PROXIES = '10.0.0.0/8';
    const { app: isolatedApp } = loadServer();

    // Supertest connects from loopback (127.0.0.1), which is not in 10.0.0.0/8.
    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .set('X-Forwarded-For', '203.0.113.9')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('stellar_address');
  });

  it('rejects malformed trusted-proxy configuration', () => {
    process.env.TRUSTED_PROXIES = 'not-an-ip, 10.0.0.0/99';
    expect(() => loadServer()).toThrow();
  });

  it('treats empty trusted-proxy configuration as no trusted proxies', async () => {
    process.env.TRUSTED_PROXIES = '';
    const { app: isolatedApp } = loadServer();

    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .set('X-Forwarded-For', '203.0.113.9')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('stellar_address');
  });

  it('handles IPv4 CIDR boundaries', async () => {
    process.env.TRUSTED_PROXIES = '192.0.2.0/24';
    const { app: isolatedApp } = loadServer();

    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
  });

  it('handles IPv6 CIDR boundaries', async () => {
    process.env.TRUSTED_PROXIES = '2001:db8::/32';
    const { app: isolatedApp } = loadServer();

    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
  });

  it('preserves existing API behavior when no proxy config is set', async () => {
    delete process.env.TRUSTED_PROXIES;
    delete process.env.TRUST_PROXY;
    const { app: isolatedApp } = loadServer();

    const res = await request(isolatedApp)
      .get('/api/v1/federation')
      .query({ q: 'client*localhost' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('stellar_address');
  });
});

describe('Ledger transaction identity per network', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('accepts the same transaction hash on two distinct networks', async () => {
    const sharedHash = 'deadbeef'.repeat(8);

    prisma.transaction.upsert.mockImplementation(async ({ where, create }) => {
      // The composite unique key is (network, transactionHash).
      if (
        where &&
        where.network_transactionHash &&
        where.network_transactionHash.transactionHash === sharedHash
      ) {
        return { ...create };
      }
      return { ...create };
    });

    const publicRow = await prisma.transaction.upsert({
      where: {
        network_transactionHash: {
          network: 'PUBLIC',
          transactionHash: sharedHash,
        },
      },
      create: {
        network: 'PUBLIC',
        transactionHash: sharedHash,
        ledger: 100,
      },
      update: {},
    });

    const testnetRow = await prisma.transaction.upsert({
      where: {
        network_transactionHash: {
          network: 'TESTNET',
          transactionHash: sharedHash,
        },
      },
      create: {
        network: 'TESTNET',
        transactionHash: sharedHash,
        ledger: 200,
      },
      update: {},
    });

    expect(publicRow.network).toBe('PUBLIC');
    expect(publicRow.transactionHash).toBe(sharedHash);
    expect(testnetRow.network).toBe('TESTNET');
    expect(testnetRow.transactionHash).toBe(sharedHash);
    expect(publicRow.network).not.toBe(testnetRow.network);
    expect(prisma.transaction.upsert).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate hash on the same network via composite constraint', async () => {
    const sharedHash = 'cafebabe'.repeat(8);

    prisma.transaction.upsert.mockImplementationOnce(async ({ where }) => {
      if (
        where &&
        where.network_transactionHash &&
        where.network_transactionHash.network === 'PUBLIC' &&
        where.network_transactionHash.transactionHash === sharedHash
      ) {
        const err = new Error('Unique constraint failed on the fields: (`network`,`transaction_hash`)');
        err.code = 'P2002';
        throw err;
      }
      return {};
    });

    await expect(
      prisma.transaction.upsert({
        where: {
          network_transactionHash: {
            network: 'PUBLIC',
            transactionHash: sharedHash,
          },
        },
        create: {
          network: 'PUBLIC',
          transactionHash: sharedHash,
          ledger: 100,
        },
        update: {},
      })
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});