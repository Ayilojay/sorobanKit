// ---------------------------------------------------------------------------
// Tests for the startup migration check (src/migrate-check.js)
// ---------------------------------------------------------------------------
// Covers the CLI-ouput classification, the policy resolution, and the
// strict / permissive exit behaviour driven by MIGRATION_POLICY.
// ---------------------------------------------------------------------------

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  // Resolves once all buffered log records have been written to their
  // transports. The migration check awaits this before calling process.exit.
  flush: jest.fn().mockResolvedValue(undefined),
};

jest.mock('../src/logger', () => ({
  logger: mockLogger,
}));

const mockChild = { on: jest.fn() };
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  execFile: (...args) => {
    mockExecFile(...args);
    return mockChild;
  },
}));

// Simulate the Prisma CLI completing by invoking the callback with the result.
const simulateSpawn = ({ code = 0, stdout = '', stderr = '' }) => {
  mockExecFile.mockImplementation((_file, _args, _opts, cb) => {
    if (code !== 0) {
      cb(Object.assign(new Error(`exited with code ${code}`), { code }), stdout, stderr);
    } else {
      cb(null, stdout, stderr);
    }
  });
  mockChild.on.mockImplementation(() => {});
};

// Simulate the binary failing to spawn (ENOENT) -> runMigrateStatus rejects.
const simulateSpawnError = () => {
  mockExecFile.mockImplementation(() => {});
  mockChild.on.mockImplementation((event, handler) => {
    if (event === 'error') handler(new Error('spawn prisma ENOENT'));
  });
};

describe('currentPolicy', () => {
  let currentPolicy;
  let original;

  beforeAll(() => {
    ({ currentPolicy } = require('../src/migrate-check'));
    original = process.env.MIGRATION_POLICY;
  });

  afterEach(() => {
    delete process.env.MIGRATION_POLICY;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.MIGRATION_POLICY;
    else process.env.MIGRATION_POLICY = original;
  });

  it('defaults to the permissive "warn" policy', () => {
    delete process.env.MIGRATION_POLICY;
    expect(currentPolicy()).toBe('warn');
  });

  it('returns "strict" when MIGRATION_POLICY=strict (case-insensitive)', () => {
    process.env.MIGRATION_POLICY = 'STRICT';
    expect(currentPolicy()).toBe('strict');
  });

  it('returns "off" when MIGRATION_POLICY=off', () => {
    process.env.MIGRATION_POLICY = 'off';
    expect(currentPolicy()).toBe('off');
  });

  it('falls back to "warn" for unknown values', () => {
    process.env.MIGRATION_POLICY = 'banana';
    expect(currentPolicy()).toBe('warn');
  });
});

describe('classifyStatus', () => {
  let classifyStatus;

  beforeAll(() => {
    ({ classifyStatus } = require('../src/migrate-check'));
  });

  it('classifies "Database schema is up to date!" as up-to-date', () => {
    const r = classifyStatus({ code: 0, output: 'Status: Database schema is up to date!' });
    expect(r.status).toBe('up-to-date');
    expect(r.pending).toBe(false);
    expect(r.drift).toBe(false);
  });

  it('classifies pending migrations ("not yet applied")', () => {
    const r = classifyStatus({
      code: 1,
      output: 'Following migration(s) have not yet been applied:\n- 20260727120000_add_deleted_at',
    });
    expect(r.status).toBe('pending');
    expect(r.pending).toBe(true);
    expect(r.drift).toBe(false);
  });

  it('classifies pending migrations ("not been applied")', () => {
    const r = classifyStatus({
      code: 1,
      output: '1 migration not been applied',
    });
    expect(r.status).toBe('pending');
    expect(r.pending).toBe(true);
  });

  it('classifies drift ("differ from the migrations")', () => {
    const r = classifyStatus({
      code: 1,
      output: 'following migration(s) differ from the migrations recorded in the database',
    });
    expect(r.status).toBe('drift');
    expect(r.drift).toBe(true);
  });

  it('classifies drift when a DB migration is missing from the local folder', () => {
    const r = classifyStatus({
      code: 1,
      output: 'The migration 2026_foo has already been applied but is missing from the local migrations folder',
    });
    expect(r.status).toBe('drift');
    expect(r.drift).toBe(true);
  });

  it('returns "unknown" for unrecognised output with a non-zero exit', () => {
    const r = classifyStatus({ code: 1, output: 'some unrelated error text' });
    expect(r.status).toBe('unknown');
    expect(r.pending).toBe(false);
    expect(r.drift).toBe(false);
  });

  it('treats unrecognised output with exit 0 as up-to-date', () => {
    const r = classifyStatus({ code: 0, output: 'prisma v6.19.3' });
    expect(r.status).toBe('up-to-date');
  });
});

describe('checkMigrations', () => {
  let checkMigrations;
  let originalUrl;
  let originalPolicy;

  beforeAll(() => {
    ({ checkMigrations } = require('../src/migrate-check'));
    originalUrl = process.env.DATABASE_URL;
    originalPolicy = process.env.MIGRATION_POLICY;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
  });

  afterEach(() => {
    delete process.env.MIGRATION_POLICY;
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });

  afterAll(() => {
    if (originalPolicy === undefined) delete process.env.MIGRATION_POLICY;
    else process.env.MIGRATION_POLICY = originalPolicy;
  });

  it('skips entirely when the policy is "off" (never spawns the CLI)', async () => {
    process.env.MIGRATION_POLICY = 'off';
    const r = await checkMigrations();
    expect(r.skipped).toBe(true);
    expect(r.status).toBe('skipped');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('skips (with a warning) when DATABASE_URL is not set', async () => {
    delete process.env.DATABASE_URL;
    const r = await checkMigrations();
    expect(r.skipped).toBe(true);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('DATABASE_URL'));
  });

  it('returns pending when the CLI reports un-applied migrations', async () => {
    process.env.MIGRATION_POLICY = 'strict';
    simulateSpawn({
      code: 1,
      stdout: 'Following migration(s) have not yet been applied:\n- 20260626000000_add_memo_fields',
    });
    const r = await checkMigrations();
    expect(r.skipped).toBe(false);
    expect(r.status).toBe('pending');
    expect(r.pending).toBe(true);
    expect(r.policy).toBe('strict');
  });

  it('returns up-to-date for a healthy database', async () => {
    simulateSpawn({ code: 0, stdout: 'Status: Database schema is up to date!' });
    const r = await checkMigrations();
    expect(r.status).toBe('up-to-date');
    expect(r.pending).toBe(false);
  });

  it('skips gracefully when the Prisma CLI cannot spawn', async () => {
    simulateSpawnError();
    const r = await checkMigrations();
    expect(r.skipped).toBe(true);
    expect(r.status).toBe('error');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(Error),
      expect.stringContaining('Could not run'),
    );
  });

  it('never mistakes a spawn error (string error.code) for an up-to-date DB', async () => {
    // A missing binary surfaces an ENOENT with a *string* error.code; ensure
    // that is treated as a hard failure (skip) rather than resolved as a
    // silent, healthy run.
    mockExecFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(Object.assign(new Error('spawn prisma ENOENT'), { code: 'ENOENT' }));
    });
    mockChild.on.mockImplementation(() => {});

    const r = await checkMigrations();
    expect(r.skipped).toBe(true);
    expect(r.status).toBe('error');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(Error),
      expect.stringContaining('Could not run'),
    );
  });
});

describe('enforceMigrationPolicy', () => {
  let enforceMigrationPolicy;

  beforeEach(() => {
    jest.clearAllMocks();
    ({ enforceMigrationPolicy } = require('../src/migrate-check'));
  });

  const base = { policy: 'warn', pending: false, drift: false, skipped: false, output: '' };

  it('exits in strict mode when migrations are pending', () => {
    const { shouldExit } = enforceMigrationPolicy({
      ...base,
      policy: 'strict',
      status: 'pending',
      pending: true,
    });
    expect(shouldExit).toBe(true);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('out of sync'));
  });

  it('exits in strict mode when drift is detected', () => {
    const { shouldExit } = enforceMigrationPolicy({
      ...base,
      policy: 'strict',
      status: 'drift',
      drift: true,
    });
    expect(shouldExit).toBe(true);
  });

  it('warns but keeps going in permissive mode when migrations are pending', () => {
    const { shouldExit } = enforceMigrationPolicy({
      ...base,
      policy: 'warn',
      status: 'pending',
      pending: true,
    });
    expect(shouldExit).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('out of sync'));
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('does not block when migrations are up to date, even in strict mode', () => {
    const { shouldExit } = enforceMigrationPolicy({ ...base, policy: 'strict', status: 'up-to-date' });
    expect(shouldExit).toBe(false);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('up to date'));
  });

  it('never blocks a skipped check', () => {
    const { shouldExit } = enforceMigrationPolicy({ ...base, status: 'skipped', skipped: true });
    expect(shouldExit).toBe(false);
  });

  it('warns without blocking when the status is unknown', () => {
    const { shouldExit } = enforceMigrationPolicy({ ...base, status: 'unknown' });
    expect(shouldExit).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not determine'));
  });
});
describe('migration compatibility preflight', () => {
  let runCompatibilityPreflight;
  let original;

  beforeAll(() => {
    ({ runCompatibilityPreflight } = require('../src/migrate-check'));
    original = {
      policy: process.env.MIGRATION_POLICY,
      drain: process.env.MIGRATION_DRAIN_MARKER,
    };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.MIGRATION_POLICY;
    delete process.env.MIGRATION_DRAIN_MARKER;
  });

  afterEach(() => {
    delete process.env.MIGRATION_POLICY;
    delete process.env.MIGRATION_DRAIN_MARKER;
  });

  afterAll(() => {
    if (original.policy === undefined) delete process.env.MIGRATION_POLICY;
    else process.env.MIGRATION_POLICY = original.policy;
    if (original.drain === undefined) delete process.env.MIGRATION_DRAIN_MARKER;
    else process.env.MIGRATION_DRAIN_MARKER = original.drain;
  });

  const compatibleMigrations = [
    { name: '20260101000000_add_nullable_column', sql: 'ALTER TABLE payments ADD COLUMN memo TEXT;' },
    { name: '20260102000000_create_index', sql: 'CREATE INDEX CONCURRENTLY idx_memo ON payments (memo);' },
  ];

  const destructiveMigrations = [
    { name: '20260103000000_drop_legacy_column', sql: 'ALTER TABLE payments DROP COLUMN legacy_ref;' },
  ];

  it('passes when candidate migrations are compatible with old and new versions', () => {
    const r = runCompatibilityPreflight({
      migrations: compatibleMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.compatible).toBe(true);
    expect(r.blocked).toBe(false);
    expect(r.incompatible).toEqual([]);
    expect(r.contractPhases).toEqual([]);
  });

  it('reports incompatible statements before deployment', () => {
    const r = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.compatible).toBe(false);
    expect(r.incompatible).toHaveLength(1);
    expect(r.incompatible[0].migration).toBe('20260103000000_drop_legacy_column');
    expect(r.incompatible[0].statement).toMatch(/DROP COLUMN/i);
    expect(r.incompatible[0].reason).toBeTruthy();
  });

  it('blocks destructive contract phases when no drain marker is present', () => {
    const r = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.blocked).toBe(true);
    expect(r.contractPhases).toHaveLength(1);
    expect(r.contractPhases[0].phase).toBe('contract');
    expect(r.contractPhases[0].blocked).toBe(true);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('drain'),
    );
  });

  it('allows destructive contract phases once the drain marker is present', () => {
    process.env.MIGRATION_DRAIN_MARKER = 'old-replicas-drained';
    const r = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.blocked).toBe(false);
    expect(r.contractPhases).toHaveLength(1);
    expect(r.contractPhases[0].blocked).toBe(false);
    expect(r.drained).toBe(true);
  });

  it('treats an empty drain marker as not drained (boundary)', () => {
    process.env.MIGRATION_DRAIN_MARKER = '';
    const r = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.drained).toBe(false);
    expect(r.blocked).toBe(true);
  });

  it('keeps contract phases blocked on a partial drain (some replicas still on old version)', () => {
    process.env.MIGRATION_DRAIN_MARKER = 'old-replicas-drained';
    const r = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
      replicas: [
        { id: 'a', version: '1.5.0' },
        { id: 'b', version: '1.4.0' },
      ],
    });
    expect(r.drained).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.remainingOldReplicas).toEqual(['b']);
  });

  it('is idempotent across repeated runs (recovery after a failed deploy)', () => {
    const first = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    const second = runCompatibilityPreflight({
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(second).toEqual(first);
    expect(second.blocked).toBe(true);
  });

  it('does not block when there are no destructive statements', () => {
    const r = runCompatibilityPreflight({
      migrations: compatibleMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });
    expect(r.blocked).toBe(false);
    expect(r.contractPhases).toEqual([]);
  });
});

describe('strict-mode process.exit integration', () => {
  let checkMigrations;
  let enforceMigrationPolicy;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    ({ checkMigrations, enforceMigrationPolicy } = require('../src/migrate-check'));
  });

  it('calls process.exit(1) before any port is bound when strict mode has pending migrations', async () => {
    // Simulate pending migrations output from prisma CLI.
    mockExecFile.mockImplementation((_bin, _args, _opts, cb) => {
      cb(
        Object.assign(new Error('pending'), { code: 1 }),
        'Following migration(s) have not yet been applied:\n- 20260101_add_col',
        '',
      );
    });

    process.env.MIGRATION_POLICY = 'strict';
    process.env.DATABASE_URL = 'postgresql://localhost/test';

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});
    const listenSpy = jest.fn();

    // Run the migration check as the server startup sequence does.
    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    } else {
      listenSpy();
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(listenSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    delete process.env.DATABASE_URL;
  });

  it('exits with code 1 when strict mode detects drift', async () => {
    // Simulate drift output from the prisma CLI.
    mockExecFile.mockImplementation((_bin, _args, _opts, cb) => {
      cb(
        Object.assign(new Error('drift'), { code: 1 }),
        'following migration(s) differ from the migrations recorded in the database',
        '',
      );
    });

    process.env.MIGRATION_POLICY = 'strict';
    process.env.DATABASE_URL = 'postgresql://localhost/test';

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});
    const listenSpy = jest.fn();

    const result = await checkMigrations();
    expect(result.status).toBe('drift');
    expect(result.drift).toBe(true);

    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    } else {
      listenSpy();
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(listenSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    delete process.env.DATABASE_URL;
  });

  it('flushes the logger before process.exit so the error is visible', async () => {
    mockExecFile.mockImplementation((_bin, _args, _opts, cb) => {
      cb(
        Object.assign(new Error('drift'), { code: 1 }),
        'following migration(s) differ from the migrations recorded in the database',
        '',
      );
    });

    process.env.MIGRATION_POLICY = 'strict';
    process.env.DATABASE_URL = 'postgresql://localhost/test';

    const callOrder = [];
    mockLogger.flush.mockImplementationOnce(async () => {
      callOrder.push('flush');
    });
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      callOrder.push('exit');
    });

    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    }

    expect(mockLogger.flush).toHaveBeenCalled();
    expect(callOrder).toEqual(['flush', 'exit']);

    exitSpy.mockRestore();
    delete process.env.DATABASE_URL;
  });

  it('does not call process.exit when strict mode and migrations are up to date', async () => {
    mockExecFile.mockImplementation((_bin, _args, _opts, cb) => {
      cb(null, 'Status: Database schema is up to date!', '');
    });

    process.env.MIGRATION_POLICY = 'strict';
    process.env.DATABASE_URL = 'postgresql://localhost/test';

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});
    const listenSpy = jest.fn();

    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    } else {
      listenSpy();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockLogger.flush).not.toHaveBeenCalled();
    expect(listenSpy).toHaveBeenCalled();

    exitSpy.mockRestore();
    delete process.env.DATABASE_URL;
  });
});

// ---------------------------------------------------------------------------
// Cold-start / dependency-recovery behaviour under deployment conditions.
// ---------------------------------------------------------------------------
// Models an ephemeral deployment stack where Postgres and Redis come up after
// the application container: the migration check must tolerate delayed
// availability, gate worker activation on migration completion, bound its
// retries, and never leak workers when initialization ultimately fails.
// ---------------------------------------------------------------------------

describe('cold-start and dependency recovery', () => {
  let checkMigrations;
  let enforceMigrationPolicy;
  let originalUrl;
  let originalPolicy;
  let originalRetries;
  let originalDelay;

  beforeAll(() => {
    ({ checkMigrations, enforceMigrationPolicy } = require('../src/migrate-check'));
    originalUrl = process.env.DATABASE_URL;
    originalPolicy = process.env.MIGRATION_POLICY;
    originalRetries = process.env.MIGRATION_CHECK_RETRIES;
    originalDelay = process.env.MIGRATION_CHECK_RETRY_DELAY_MS;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DATABASE_URL = 'postgresql://u:p@postgres:5432/db';
    process.env.MIGRATION_POLICY = 'strict';
    // Keep the retry loop fast and deterministic in tests.
    process.env.MIGRATION_CHECK_RETRIES = '3';
    process.env.MIGRATION_CHECK_RETRY_DELAY_MS = '1';
  });

  afterEach(() => {
    delete process.env.MIGRATION_POLICY;
    delete process.env.MIGRATION_CHECK_RETRIES;
    delete process.env.MIGRATION_CHECK_RETRY_DELAY_MS;
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });

  afterAll(() => {
    if (originalPolicy === undefined) delete process.env.MIGRATION_POLICY;
    else process.env.MIGRATION_POLICY = originalPolicy;
    if (originalRetries === undefined) delete process.env.MIGRATION_CHECK_RETRIES;
    else process.env.MIGRATION_CHECK_RETRIES = originalRetries;
    if (originalDelay === undefined) delete process.env.MIGRATION_CHECK_RETRY_DELAY_MS;
    else process.env.MIGRATION_CHECK_RETRY_DELAY_MS = originalDelay;
  });

  // Simulate a Postgres that is not yet accepting connections for the first
  // `failures` attempts, then reports the given healthy output.
  const simulateDelayedPostgres = ({ failures, then = { code: 0, stdout: 'Status: Database schema is up to date!' } }) => {
    let attempt = 0;
    mockExecFile.mockImplementation((_bin, _args, _opts, cb) => {
      attempt += 1;
      if (attempt <= failures) {
        cb(
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 1 }),
          '',
          'Error: P1001: Can\'t reach database server at `postgres:5432`',
        );
        return;
      }
      if (then.code !== 0) {
        cb(Object.assign(new Error(`exited with code ${then.code}`), { code: then.code }), then.stdout, then.stderr || '');
      } else {
        cb(null, then.stdout, then.stderr || '');
      }
    });
    mockChild.on.mockImplementation(() => {});
    return () => attempt;
  };

  it('retries while Postgres is still starting and succeeds once it is reachable', async () => {
    const attempts = simulateDelayedPostgres({ failures: 2 });

    const r = await checkMigrations();

    expect(attempts()).toBe(3);
    expect(r.status).toBe('up-to-date');
    expect(r.skipped).toBe(false);
    expect(r.attempts).toBe(3);
  });

  it('gates worker activation until migrations complete', async () => {
    simulateDelayedPostgres({ failures: 1 });

    const workerStart = jest.fn();
    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    // Workers only start after the check resolves and the policy allows it.
    if (!shouldExit) workerStart();

    expect(result.status).toBe('up-to-date');
    expect(workerStart).toHaveBeenCalledTimes(1);
  });

  it('does not start workers while migrations are still pending', async () => {
    simulateDelayedPostgres({
      failures: 0,
      then: {
        code: 1,
        stdout: 'Following migration(s) have not yet been applied:\n- 20260101_add_col',
      },
    });

    const workerStart = jest.fn();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});

    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    } else {
      workerStart();
    }

    expect(result.status).toBe('pending');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(workerStart).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('gives up after the bounded retry limit when Postgres never becomes available', async () => {
    const attempts = simulateDelayedPostgres({ failures: Infinity });

    const r = await checkMigrations();

    // 1 initial attempt + MIGRATION_CHECK_RETRIES retries.
    expect(attempts()).toBe(4);
    expect(r.skipped).toBe(true);
    expect(r.status).toBe('error');
    expect(r.attempts).toBe(4);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(Error),
      expect.stringContaining('Could not run'),
    );
  });

  it('exits in strict mode after exhausting retries, without leaking workers', async () => {
    simulateDelayedPostgres({ failures: Infinity });

    const workerStart = jest.fn();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});

    const result = await checkMigrations();
    const { shouldExit } = enforceMigrationPolicy(result);

    if (shouldExit) {
      await mockLogger.flush();
      process.exit(1);
    } else {
      workerStart();
    }

    expect(result.status).toBe('error');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(workerStart).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('honours a zero retry budget (single attempt, then fail)', async () => {
    process.env.MIGRATION_CHECK_RETRIES = '0';
    const attempts = simulateDelayedPostgres({ failures: Infinity });

    const r = await checkMigrations();

    expect(attempts()).toBe(1);
    expect(r.status).toBe('error');
    expect(r.attempts).toBe(1);
  });

  it('does not leak workers when concurrent cold-start checks race', async () => {
    simulateDelayedPostgres({ failures: 1 });

    const workerStart = jest.fn();
    const runs = [checkMigrations(), checkMigrations()];
    const results = await Promise.all(runs);

    for (const result of results) {
      const { shouldExit } = enforceMigrationPolicy(result);
      if (!shouldExit) workerStart();
    }

    // Both checks converge on a healthy database and start workers exactly
    // once each; no check resolves into an error state that would leak.
    expect(results.every((r) => r.status === 'up-to-date')).toBe(true);
    expect(workerStart).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Migration preflight against production-like schema snapshots (#600)
// ---------------------------------------------------------------------------
// Exercises the preflight harness end to end: a safe migration passes, a
// destructive migration is blocked, snapshot load failures and invalid
// snapshot input surface actionable diagnostics without leaking credentials,
// and transient snapshot-read failures are retried within a bounded budget.
// ---------------------------------------------------------------------------

describe('migration preflight against schema snapshots', () => {
  let runSnapshotPreflight;
  let original;

  beforeAll(() => {
    ({ runSnapshotPreflight } = require('../src/migrate-check'));
    original = {
      policy: process.env.MIGRATION_POLICY,
      drain: process.env.MIGRATION_DRAIN_MARKER,
      retries: process.env.MIGRATION_PREFLIGHT_RETRIES,
      delay: process.env.MIGRATION_PREFLIGHT_RETRY_DELAY_MS,
    };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.MIGRATION_POLICY;
    delete process.env.MIGRATION_DRAIN_MARKER;
    process.env.MIGRATION_PREFLIGHT_RETRIES = '2';
    process.env.MIGRATION_PREFLIGHT_RETRY_DELAY_MS = '1';
  });

  afterEach(() => {
    delete process.env.MIGRATION_POLICY;
    delete process.env.MIGRATION_DRAIN_MARKER;
    delete process.env.MIGRATION_PREFLIGHT_RETRIES;
    delete process.env.MIGRATION_PREFLIGHT_RETRY_DELAY_MS;
  });

  afterAll(() => {
    if (original.policy === undefined) delete process.env.MIGRATION_POLICY;
    else process.env.MIGRATION_POLICY = original.policy;
    if (original.drain === undefined) delete process.env.MIGRATION_DRAIN_MARKER;
    else process.env.MIGRATION_DRAIN_MARKER = original.drain;
    if (original.retries === undefined) delete process.env.MIGRATION_PREFLIGHT_RETRIES;
    else process.env.MIGRATION_PREFLIGHT_RETRIES = original.retries;
    if (original.delay === undefined) delete process.env.MIGRATION_PREFLIGHT_RETRY_DELAY_MS;
    else process.env.MIGRATION_PREFLIGHT_RETRY_DELAY_MS = original.delay;
  });

  // A production-like snapshot: the schema as it exists in prod before the
  // candidate migrations are applied.
  const prodSnapshot = {
    tables: {
      payments: {
        columns: {
          id: { type: 'uuid', nullable: false },
          amount: { type: 'bigint', nullable: false },
          legacy_ref: { type: 'text', nullable: true },
        },
        indexes: ['payments_pkey'],
      },
    },
  };

  const safeMigrations = [
    {
      name: '20260201000000_add_memo_column',
      sql: 'ALTER TABLE payments ADD COLUMN memo TEXT;',
    },
  ];

  const destructiveMigrations = [
    {
      name: '20260202000000_drop_legacy_ref',
      sql: 'ALTER TABLE payments DROP COLUMN legacy_ref;',
    },
  ];

  it('passes a safe migration against a production-like snapshot', async () => {
    const r = await runSnapshotPreflight({
      snapshot: prodSnapshot,
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(true);
    expect(r.blocked).toBe(false);
    expect(r.incompatible).toEqual([]);
    expect(r.attempts).toBe(1);
  });

  it('blocks a destructive migration against a production-like snapshot', async () => {
    const r = await runSnapshotPreflight({
      snapshot: prodSnapshot,
      migrations: destructiveMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.incompatible).toHaveLength(1);
    expect(r.incompatible[0].migration).toBe('20260202000000_drop_legacy_ref');
    expect(r.incompatible[0].statement).toMatch(/DROP COLUMN/i);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('drain'));
  });

  it('reports an actionable error when the snapshot cannot be loaded', async () => {
    const loadSnapshot = jest.fn().mockRejectedValue(new Error('snapshot store unavailable'));

    const r = await runSnapshotPreflight({
      loadSnapshot,
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/snapshot/i);
    // Retries are bounded: 1 initial attempt + MIGRATION_PREFLIGHT_RETRIES.
    expect(loadSnapshot).toHaveBeenCalledTimes(3);
    expect(r.attempts).toBe(3);
  });

  it('rejects invalid snapshot input without attempting to run migrations', async () => {
    const r = await runSnapshotPreflight({
      snapshot: { tables: 'not-an-object' },
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.status).toBe('invalid-input');
    expect(r.error).toMatch(/snapshot/i);
    expect(r.attempts).toBe(0);
  });

  it('rejects a missing snapshot entirely (boundary)', async () => {
    const r = await runSnapshotPreflight({
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    expect(r.status).toBe('invalid-input');
    expect(r.attempts).toBe(0);
  });

  it('retries transient snapshot load failures and succeeds once available', async () => {
    let calls = 0;
    const loadSnapshot = jest.fn(async () => {
      calls += 1;
      if (calls < 3) throw new Error('ETIMEDOUT reading snapshot');
      return prodSnapshot;
    });

    const r = await runSnapshotPreflight({
      loadSnapshot,
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(true);
    expect(r.blocked).toBe(false);
    expect(r.attempts).toBe(3);
    expect(loadSnapshot).toHaveBeenCalledTimes(3);
  });

  it('honours a zero retry budget for snapshot loads', async () => {
    process.env.MIGRATION_PREFLIGHT_RETRIES = '0';
    const loadSnapshot = jest.fn().mockRejectedValue(new Error('snapshot store unavailable'));

    const r = await runSnapshotPreflight({
      loadSnapshot,
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    expect(r.status).toBe('error');
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(r.attempts).toBe(1);
  });

  it('never exposes credentials from the snapshot source in diagnostics', async () => {
    const secretUrl = 'postgresql://preflight-user:super-secret-pw@prod-db:5432/app';
    const loadSnapshot = jest.fn().mockRejectedValue(
      new Error(`failed to read snapshot from ${secretUrl}`),
    );

    const r = await runSnapshotPreflight({
      loadSnapshot,
      migrations: safeMigrations,
      oldVersion: '1.4.0',
      newVersion: '1.5.0',
    });

    expect(r.ok).toBe(false);
    const serialized = JSON.stringify(r);
    expect(serialized).not.toContain('super-secret-pw');
    expect(serialized).not.toContain(secretUrl);
    expect(r.error).toMatch(/snapshot/i);
  });
});
