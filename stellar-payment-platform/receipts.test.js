'use strict';

const request = require('supertest');

// Mutable closures that each test overrides in beforeEach / per-test
let mockTxImpl;
let mockPaymentsImpl;

jest.mock('@stellar/stellar-sdk', () => {
  const Server = jest.fn().mockImplementation(() => ({
    transactions: () => ({ transaction: () => ({ call: () => mockTxImpl() }) }),
    payments: () => ({ forTransaction: () => ({ call: () => mockPaymentsImpl() }) }),
  }));
  return { Horizon: { Server } };
});

jest.mock('pdfkit', () => {
  const { Readable } = require('stream');
  return jest.fn().mockImplementation(() => {
    const doc = new Readable({ read() {} });
    doc.fontSize = jest.fn().mockReturnThis();
    doc.text = jest.fn().mockReturnThis();
    doc.moveDown = jest.fn().mockReturnThis();
    doc.fillColor = jest.fn().mockReturnThis();
    doc.end = jest.fn(() => {
      doc.push(Buffer.from('%PDF-1.4 mock'));
      doc.push(null);
    });
    return doc;
  });
});

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock('./src/cleanup-cron', () => ({ scheduleCleanupJob: jest.fn() }));
jest.mock('./src/soft-delete-purge-cron', () => ({ scheduleSoftDeletePurgeJob: jest.fn() }));

// bad-words ships as ESM; Jest runs in CJS mode — mock it to avoid transform errors.
jest.mock('bad-words', () => {
  return jest.fn().mockImplementation(() => ({
    isProfane: jest.fn(() => false),
  }));
});

// The receipts endpoint never touches the database, but loading server.js does
// instantiate the Prisma client — mock it so no real connection is created.
jest.mock('./prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    },
    $transaction: jest.fn((ops) => Promise.all(ops)),
    $disconnect: jest.fn().mockResolvedValue(undefined),
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }]),
  },
}));

const { app } = require('./server');
const { prisma } = require('./prismaClient');
const { pruneReceipts } = require('./src/receipt-pruning');

const VALID_HASH = 'a'.repeat(64);

const TX_RESULT = {
  created_at: '2024-01-15T10:30:00Z',
  source_account: 'GSENDER000000000000000000000000000000000000000000000000',
};

const PAYMENT_RESULT = {
  records: [
    {
      asset_type: 'native',
      from: 'GSENDER000000000000000000000000000000000000000000000000',
      to: 'GRECEIVER0000000000000000000000000000000000000000000000',
      amount: '10.0000000',
    },
  ],
};

beforeEach(() => {
  mockTxImpl = () => Promise.resolve(TX_RESULT);
  mockPaymentsImpl = () => Promise.resolve(PAYMENT_RESULT);
});

describe('GET /api/v1/receipts/:txHash', () => {
  test('valid hash returns a PDF with correct headers', async () => {
    const res = await request(app).get(`/api/v1/receipts/${VALID_HASH}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toMatch(
      /attachment;\s*filename="receipt-[a-f0-9]{64}\.pdf"/,
    );
    expect(res.body.length || Buffer.byteLength(res.text)).toBeGreaterThan(0);
  });

  test('invalid hash format returns 400', async () => {
    const res = await request(app).get('/api/v1/receipts/not-a-real-hash');

    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Invalid transaction hash format');
  });

  test('hash with invalid chars returns 400', async () => {
    const res = await request(app).get(`/api/v1/receipts/${'z'.repeat(64)}`);

    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Invalid transaction hash format');
  });

  test('nonexistent hash returns 404', async () => {
    mockTxImpl = () => Promise.reject({ response: { status: 404 } });

    const res = await request(app).get(`/api/v1/receipts/${VALID_HASH}`);

    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('Transaction not found');
  });

  test('SDK network failure returns 502', async () => {
    mockTxImpl = () => Promise.reject(new Error('Network timeout'));

    const res = await request(app).get(`/api/v1/receipts/${VALID_HASH}`);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('UPSTREAM_ERROR');
  });

  test('Soroban tx with no native payment op falls back gracefully', async () => {
    mockPaymentsImpl = () => Promise.resolve({ records: [] });

    const res = await request(app).get(`/api/v1/receipts/${VALID_HASH}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
  });
});

// ---------------------------------------------------------------------------
// Issue #625 — receipt pruning must not alter payment accounting.
//
// Assumption documented here and in docs/receipt-pruning.md: receipts are
// derived artifacts (rendered from Horizon data and cached for download).
// Payment accounting is sourced exclusively from Payment rows and the
// aggregates computed by statsService. Pruning may only delete receipt rows
// and must never read-modify-write Payment rows or aggregate stats.
// ---------------------------------------------------------------------------

const ACCOUNTING_TABLES = ['payment', 'refund', 'paymentAggregate'];

function snapshotAccounting() {
  return {
    payment: JSON.parse(JSON.stringify(prisma.payment.__rows || [])),
    refund: JSON.parse(JSON.stringify(prisma.refund.__rows || [])),
    paymentAggregate: JSON.parse(JSON.stringify(prisma.paymentAggregate.__rows || [])),
  };
}

function seedAccounting() {
  prisma.payment.__rows = [
    { id: 'pay-1', amount: '10.0000000', status: 'COMPLETED', txHash: VALID_HASH },
    { id: 'pay-2', amount: '25.5000000', status: 'PARTIALLY_REFUNDED', txHash: 'b'.repeat(64) },
    { id: 'pay-3', amount: '4.0000000', status: 'REFUNDED', txHash: 'c'.repeat(64) },
  ];
  prisma.refund.__rows = [
    { id: 'ref-1', paymentId: 'pay-2', amount: '5.0000000', status: 'COMPLETED' },
    { id: 'ref-2', paymentId: 'pay-3', amount: '4.0000000', status: 'COMPLETED' },
  ];
  prisma.paymentAggregate.__rows = [
    { id: 'agg-1', totalVolume: '39.5000000', totalRefunded: '9.0000000', paymentCount: 3 },
  ];
}

function seedReceipts(rows) {
  prisma.receipt.__rows = rows.map((r) => ({ ...r }));
}

beforeEach(() => {
  seedAccounting();
  seedReceipts([
    { id: 'rcpt-1', txHash: VALID_HASH, createdAt: new Date('2024-01-01T00:00:00Z') },
    { id: 'rcpt-2', txHash: 'b'.repeat(64), createdAt: new Date('2024-02-01T00:00:00Z') },
    { id: 'rcpt-3', txHash: 'c'.repeat(64), createdAt: new Date('2024-03-01T00:00:00Z') },
  ]);
  prisma.$transaction.mockImplementation((ops) => Promise.all(ops));
});

describe('receipt pruning accounting invariants (#625)', () => {
  test('normal prune removes only receipt rows and leaves accounting untouched', async () => {
    const before = snapshotAccounting();

    const result = await pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') });

    expect(result.deleted).toBe(2);
    expect(prisma.receipt.__rows.map((r) => r.id)).toEqual(['rcpt-3']);
    expect(snapshotAccounting()).toEqual(before);
    for (const table of ACCOUNTING_TABLES) {
      expect(prisma[table].deleteMany).not.toHaveBeenCalled();
      expect(prisma[table].updateMany).not.toHaveBeenCalled();
      expect(prisma[table].update).not.toHaveBeenCalled();
    }
  });

  test('pruning the last receipt does not touch accounting', async () => {
    const before = snapshotAccounting();

    const result = await pruneReceipts({ olderThan: new Date('2030-01-01T00:00:00Z') });

    expect(result.deleted).toBe(3);
    expect(prisma.receipt.__rows).toHaveLength(0);
    expect(snapshotAccounting()).toEqual(before);
  });

  test('pruning receipts for a partially refunded payment preserves refund state', async () => {
    const before = snapshotAccounting();

    await pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') });

    const partiallyRefunded = prisma.payment.__rows.find((p) => p.id === 'pay-2');
    expect(partiallyRefunded.status).toBe('PARTIALLY_REFUNDED');
    expect(prisma.refund.__rows.filter((r) => r.paymentId === 'pay-2')).toHaveLength(1);
    expect(snapshotAccounting()).toEqual(before);
  });

  test('zero receipts is a no-op and preserves accounting', async () => {
    seedReceipts([]);
    const before = snapshotAccounting();

    const result = await pruneReceipts({ olderThan: new Date('2030-01-01T00:00:00Z') });

    expect(result.deleted).toBe(0);
    expect(snapshotAccounting()).toEqual(before);
  });

  test('already-pruned receipts are idempotent', async () => {
    const before = snapshotAccounting();

    const first = await pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') });
    const second = await pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') });

    expect(first.deleted).toBe(2);
    expect(second.deleted).toBe(0);
    expect(snapshotAccounting()).toEqual(before);
  });

  test('repeated and concurrent prune runs do not double-delete or alter accounting', async () => {
    const before = snapshotAccounting();

    const [a, b] = await Promise.all([
      pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') }),
      pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') }),
    ]);

    expect(a.deleted + b.deleted).toBe(2);
    expect(prisma.receipt.__rows.map((r) => r.id)).toEqual(['rcpt-3']);
    expect(snapshotAccounting()).toEqual(before);
  });

  test('a prune failure mid-run is atomic and leaves accounting unchanged', async () => {
    const before = snapshotAccounting();
    prisma.$transaction.mockImplementationOnce(() => Promise.reject(new Error('deadlock')));

    await expect(
      pruneReceipts({ olderThan: new Date('2024-02-15T00:00:00Z') }),
    ).rejects.toThrow('deadlock');

    // Transaction rolled back: receipts and accounting both unchanged.
    expect(prisma.receipt.__rows).toHaveLength(3);
    expect(snapshotAccounting()).toEqual(before);
  });
});
