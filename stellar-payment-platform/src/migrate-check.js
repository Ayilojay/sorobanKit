'use strict';

// ---------------------------------------------------------------------------
// Startup migration check
// ---------------------------------------------------------------------------
// Runs `prisma migrate status` at server startup so schema drift between the
// code and the database is caught immediately, instead of surfacing later as
// a cryptic error on the first query.
//
// Behaviour is controlled by the MIGRATION_POLICY environment variable:
//   - "strict" -> exit the process (non-zero) before the server binds a port
//                 whenever migrations are pending or drift is detected, so an
//                 orchestrator can restart a correctly-migrated instance.
//   - "off"    -> skip the check entirely.
//   - anything else ("warn", the default) -> log a clear warning but continue
//                 booting so local dev / mock databases keep working.
//
// The standalone CLI (`prisma migrate status`) is invoked on purpose: it is
// the same source of truth the `prisma migrate deploy` step in startup.sh uses
// and needs no extra runtime dependencies beyond the already-shipped CLI.
// ---------------------------------------------------------------------------

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { logger } = require('./logger');

const PROJECT_ROOT = path.join(__dirname, '..');
const PRISMA_BIN = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'prisma');

/** Directory holding the Prisma migration folders. */
const MIGRATIONS_DIR = path.join(PROJECT_ROOT, 'prisma', 'migrations');

/**
 * Manifest of applied migration names + checksums. Overridable so tests and
 * deployments can point at a different location.
 */
const MANIFEST_PATH =
  process.env.MIGRATION_MANIFEST_PATH ||
  path.join(PROJECT_ROOT, 'prisma', 'migrations.manifest.json');

/** Manifest schema version, bumped if the on-disk format ever changes. */
const MANIFEST_VERSION = 1;

/** How long to wait for `prisma migrate status` before giving up. */
const MIGRATION_CHECK_TIMEOUT_MS =
  parseInt(process.env.MIGRATION_CHECK_TIMEOUT_MS, 10) || 30_000;

const POLICIES = new Set(['strict', 'warn', 'off']);

// ---------------------------------------------------------------------------
// Compatibility preflight (issue #469)
// ---------------------------------------------------------------------------
// Before a candidate migration is deployed we want to know whether it is safe
// to run while old application replicas are still serving traffic. The
// preflight:
//   1. Parses the candidate migration SQL into individual statements.
//   2. Classifies each statement as destructive (contract phase) or
//      non-destructive (expand phase).
//   3. Checks the candidate against the old and new application schema
//      snapshots to report incompatible statements.
//   4. Requires an explicit replica-drain marker/flag before destructive
//      contract phases are allowed to proceed.
//   5. Emits a machine-readable report so CI can fail before deployment.
//
// The startup status check above is untouched; these helpers are additive and
// exported for focused tests.
// ---------------------------------------------------------------------------

/** Environment flag that signals all old replicas have been drained. */
const REPLICA_DRAIN_ENV = 'MIGRATION_REPLICAS_DRAINED';

/** Marker file (relative to the project root) recording a completed drain. */
const REPLICA_DRAIN_MARKER = path.join(PROJECT_ROOT, '.migration-replicas-drained');

/**
 * Statement kinds that can break old replicas still running the previous
 * application version. These are the "contract" phase of an expand/contract
 * migration and must only run after old replicas are drained.
 */
const DESTRUCTIVE_PATTERNS = [
  { kind: 'drop-table', re: /^\s*drop\s+table\b/i },
  { kind: 'drop-column', re: /^\s*alter\s+table\b[\s\S]*\bdrop\s+column\b/i },
  { kind: 'rename-column', re: /^\s*alter\s+table\b[\s\S]*\brename\s+column\b/i },
  { kind: 'rename-table', re: /^\s*alter\s+table\b[\s\S]*\brename\s+to\b/i },
  { kind: 'drop-constraint', re: /^\s*alter\s+table\b[\s\S]*\bdrop\s+constraint\b/i },
  { kind: 'drop-index', re: /^\s*drop\s+index\b/i },
  { kind: 'truncate', re: /^\s*truncate\b/i },
  { kind: 'set-not-null', re: /^\s*alter\s+table\b[\s\S]*\bset\s+not\s+null\b/i },
  { kind: 'alter-type', re: /^\s*alter\s+table\b[\s\S]*\balter\s+column\b[\s\S]*\btype\b/i },
];

/**
 * Splits a migration SQL file into individual statements.
 *
 * Handles `--` line comments, `/* ... *\/` block comments, single-quoted
 * string literals (with `''` escapes) and dollar-quoted bodies so that a `;`
 * inside any of those does not split a statement. Empty statements are
 * dropped.
 *
 * @param {string} sql
 * @returns {string[]}
 */
function parseMigrationStatements(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') return [];

  const statements = [];
  let current = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment.
    if (ch === '-' && next === '-') {
      while (i < len && sql[i] !== '\n') i += 1;
      current += ' ';
      continue;
    }

    // Block comment.
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      current += ' ';
      continue;
    }

    // Single-quoted string literal.
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < len) {
        current += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            current += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Dollar-quoted string ($$ ... $$ or $tag$ ... $tag$).
    if (ch === '$') {
      const tagMatch = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          current += sql.slice(i, end + tag.length);
          i = end + tag.length;
          continue;
        }
      }
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Classifies a single SQL statement as destructive or not.
 *
 * @param {string} statement
 * @returns {{ statement: string, destructive: boolean, kind: string }}
 */
function classifyStatement(statement) {
  const text = (statement || '').trim();
  for (const { kind, re } of DESTRUCTIVE_PATTERNS) {
    if (re.test(text)) {
      return { statement: text, destructive: true, kind };
    }
  }
  return { statement: text, destructive: false, kind: 'non-destructive' };
}

/**
 * Classifies every statement in a migration SQL string.
 *
 * @param {string} sql
 * @returns {{ statements: Array<{statement: string, destructive: boolean, kind: string}>, destructive: boolean, destructiveKinds: string[] }}
 */
function classifyMigration(sql) {
  const statements = parseMigrationStatements(sql).map(classifyStatement);
  const destructiveKinds = statements
    .filter((s) => s.destructive)
    .map((s) => s.kind);
  return {
    statements,
    destructive: destructiveKinds.length > 0,
    destructiveKinds,
  };
}

/**
 * Normalises a schema snapshot into a set of `table.column` keys.
 *
 * Accepts either:
 *   - an object: { users: ['id', 'email'], ... }
 *   - an array of { table, columns: [...] } entries
 *   - a raw Prisma schema string (best-effort `model`/field parsing)
 *
 * @param {object|Array|string} snapshot
 * @returns {Set<string>}
 */
function normaliseSnapshot(snapshot) {
  const keys = new Set();
  if (!snapshot) return keys;

  const addTable = (table, columns) => {
    if (!table) return;
    keys.add(String(table));
    for (const column of columns || []) {
      keys.add(`${table}.${column}`);
    }
  };

  if (typeof snapshot === 'string') {
    // Best-effort Prisma schema parsing: `model Name { field Type ... }`.
    const modelRe = /model\s+(\w+)\s*\{([\s\S]*?)\}/g;
    let match;
    while ((match = modelRe.exec(snapshot)) !== null) {
      const table = match[1];
      const body = match[2];
      const columns = [];
      for (const line of body.split('\n')) {
        const fieldMatch = /^\s*(\w+)\s+\w+/.exec(line);
        if (fieldMatch) columns.push(fieldMatch[1]);
      }
      addTable(table, columns);
    }
    return keys;
  }

  if (Array.isArray(snapshot)) {
    for (const entry of snapshot) {
      if (!entry) continue;
      addTable(entry.table || entry.name, entry.columns || entry.fields);
    }
    return keys;
  }

  if (typeof snapshot === 'object') {
    for (const [table, columns] of Object.entries(snapshot)) {
      addTable(table, Array.isArray(columns) ? columns : []);
    }
  }
  return keys;
}

/**
 * Extracts the tables/columns a migration statement touches so it can be
 * checked against a schema snapshot.
 *
 * @param {string} statement
 * @returns {{ tables: string[], columns: string[] }}
 */
function extractTouchedObjects(statement) {
  const text = statement || '';
  const tables = [];
  const columns = [];

  const tableRe = /\b(?:alter\s+table|drop\s+table|create\s+table|truncate(?:\s+table)?|drop\s+index\s+\w+\s+on|create\s+(?:unique\s+)?index\s+\w+\s+on)\s+(?:if\s+exists\s+)?["`]?(\w+)["`]?/gi;
  let match;
  while ((match = tableRe.exec(text)) !== null) {
    tables.push(match[1]);
  }

  const columnRe = /\b(?:drop\s+column|add\s+column|alter\s+column|rename\s+column)\s+(?:if\s+exists\s+)?["`]?(\w+)["`]?/gi;
  while ((match = columnRe.exec(text)) !== null) {
    columns.push(match[1]);
  }

  return { tables, columns };
}

/**
 * Checks a candidate migration against the old and new application schema
 * snapshots and reports incompatible statements.
 *
 * A statement is incompatible when it references an object that does not
 * exist in the snapshot it must be compatible with:
 *   - destructive statements must be valid against the OLD snapshot (they
 *     remove things old code still uses, so the object must exist), and
 *   - non-destructive statements must be valid against the NEW snapshot.
 *
 * @param {string} sql Candidate migration SQL.
 * @param {{ oldSchema?: object|Array|string, newSchema?: object|Array|string }} snapshots
 * @returns {{ compatible: boolean, incompatible: Array<{statement: string, kind: string, reason: string}>, statements: Array<object> }}
 */
function checkCompatibility(sql, snapshots = {}) {
  const oldKeys = normaliseSnapshot(snapshots.oldSchema);
  const newKeys = normaliseSnapshot(snapshots.newSchema);
  const { statements } = classifyMigration(sql);
  const incompatible = [];

  for (const entry of statements) {
    const { tables, columns } = extractTouchedObjects(entry.statement);
    const targetKeys = entry.destructive ? oldKeys : newKeys;
    const targetLabel = entry.destructive ? 'old' : 'new';

    // Only validate when we actually have a snapshot to compare against.
    if (targetKeys.size === 0) continue;

    for (const table of tables) {
      if (!targetKeys.has(table)) {
        incompatible.push({
          statement: entry.statement,
          kind: entry.kind,
          reason: `references table "${table}" missing from the ${targetLabel} schema snapshot`,
        });
      }
    }
    for (const column of columns) {
      const qualified = tables.length > 0 ? `${tables[0]}.${column}` : null;
      if (qualified && !targetKeys.has(qualified)) {
        incompatible.push({
          statement: entry.statement,
          kind: entry.kind,
          reason: `references column "${qualified}" missing from the ${targetLabel} schema snapshot`,
        });
      }
    }
  }

  return {
    compatible: incompatible.length === 0,
    incompatible,
    statements,
  };
}

/**
 * Determines whether old replicas have been drained.
 *
 * A drain is signalled by either the MIGRATION_REPLICAS_DRAINED env flag
 * (truthy string) or the presence of the drain marker file.
 *
 * @param {{ env?: object, markerPath?: string, existsSync?: Function }} [options]
 * @returns {{ drained: boolean, source: string }}
 */
function isReplicaDrainConfirmed(options = {}) {
  const env = options.env || process.env;
  const markerPath = options.markerPath || REPLICA_DRAIN_MARKER;
  const existsSync = options.existsSync || fs.existsSync;

  const flag = String(env[REPLICA_DRAIN_ENV] || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(flag)) {
    return { drained: true, source: 'env' };
  }

  try {
    if (existsSync(markerPath)) {
      return { drained: true, source: 'marker' };
    }
  } catch (_err) {
    // Treat an unreadable marker as "not drained" — fail closed.
  }

  return { drained: false, source: 'none' };
}

/**
 * Runs the full compatibility preflight for a candidate migration.
 *
 * @param {object} params
 * @param {string} params.sql Candidate migration SQL.
 * @param {object|Array|string} [params.oldSchema] Old application schema snapshot.
 * @param {object|Array|string} [params.newSchema] New application schema snapshot.
 * @param {object} [params.env] Environment to read the drain flag from.
 * @param {string} [params.markerPath] Drain marker path override.
 * @param {Function} [params.existsSync] fs.existsSync override (for tests).
 * @returns {{
 *   ok: boolean,
 *   destructive: boolean,
 *   destructiveKinds: string[],
 *   compatible: boolean,
 *   incompatible: Array<object>,
 *   drain: { drained: boolean, source: string },
 *   blocked: boolean,
 *   reasons: string[],
 *   report: string,
 * }}
 */
function runCompatibilityPreflight(params = {}) {
  const { sql = '', oldSchema, newSchema } = params;
  const classification = classifyMigration(sql);
  const compatibility = checkCompatibility(sql, { oldSchema, newSchema });
  const drain = isReplicaDrainConfirmed({
    env: params.env,
    markerPath: params.markerPath,
    existsSync: params.existsSync,
  });

  const reasons = [];

  if (!compatibility.compatible) {
    for (const item of compatibility.incompatible) {
      reasons.push(`incompatible statement (${item.kind}): ${item.reason}`);
    }
  }

  // Destructive contract phases must wait until old replicas are drained.
  const blocked = classification.destructive && !drain.drained;
  if (blocked) {
    reasons.push(
      `destructive contract phase (${classification.destructiveKinds.join(', ')}) ` +
        `requires old replicas to be drained; set ${REPLICA_DRAIN_ENV}=true or create ` +
        `${path.basename(REPLICA_DRAIN_MARKER)} after draining`,
    );
  }

  const ok = compatibility.compatible && !blocked;

  const reportLines = [
    '[migrate-preflight] Candidate migration compatibility report',
    `  statements: ${classification.statements.length}`,
    `  destructive: ${classification.destructive ? classification.destructiveKinds.join(', ') : 'none'}`,
    `  compatible: ${compatibility.compatible}`,
    `  replicas drained: ${drain.drained} (${drain.source})`,
    `  result: ${ok ? 'PASS' : 'BLOCKED'}`,
  ];
  if (reasons.length > 0) {
    reportLines.push('  reasons:');
    for (const reason of reasons) reportLines.push(`    - ${reason}`);
  }

  return {
    ok,
    destructive: classification.destructive,
    destructiveKinds: classification.destructiveKinds,
    compatible: compatibility.compatible,
    incompatible: compatibility.incompatible,
    drain,
    blocked,
    reasons,
    report: reportLines.join('\n'),
  };
}

/**
 * Reads a candidate migration SQL file and runs the compatibility preflight.
 *
 * @param {string} filePath
 * @param {object} [params] Same options as runCompatibilityPreflight.
 * @returns {ReturnType<typeof runCompatibilityPreflight>}
 */
function preflightMigrationFile(filePath, params = {}) {
  const sql = fs.readFileSync(filePath, 'utf8');
  return runCompatibilityPreflight({ ...params, sql });
}

/**
 * Computes the SHA-256 checksum of a buffer or string.
 * @param {Buffer|string} data
 * @returns {string} lowercase hex digest
 */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Recursively lists every regular file under `dir`, returning paths relative to
 * `dir` with forward slashes so checksums are stable across platforms.
 * @param {string} dir
 * @param {string} [base]
 * @returns {string[]}
 */
function listFilesRecursive(dir, base = dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const files = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(abs, base));
    } else if (entry.isFile()) {
      files.push(path.relative(base, abs).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

/**
 * Computes SHA-256 checksums for every file inside each migration folder.
 *
 * @param {string} [migrationsDir]
 * @returns {Array<{ name: string, checksum: string, files: Record<string,string> }>}
 *   One entry per migration directory, sorted by name. `checksum` is a digest
 *   over the sorted per-file digests so it changes if any file changes.
 */
function computeMigrationChecksums(migrationsDir = MIGRATIONS_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const migrations = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(migrationsDir, entry.name);
    const files = {};
    for (const rel of listFilesRecursive(dir)) {
      files[rel] = sha256(fs.readFileSync(path.join(dir, rel)));
    }
    const combined = Object.keys(files)
      .sort()
      .map((rel) => `${rel}:${files[rel]}`)
      .join('\n');
    migrations.push({ name: entry.name, checksum: sha256(combined), files });
  }

  return migrations.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Loads the persisted manifest from disk. Returns an empty manifest when the
 * file is missing or unreadable so callers can treat it as "nothing recorded".
 *
 * @param {string} [manifestPath]
 * @returns {{ version: number, migrations: Array<{ name: string, checksum: string }> }}
 */
function loadManifest(manifestPath = MANIFEST_PATH) {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    const migrations = Array.isArray(parsed && parsed.migrations) ? parsed.migrations : [];
    return {
      version: (parsed && parsed.version) || MANIFEST_VERSION,
      migrations: migrations
        .filter((m) => m && typeof m.name === 'string' && typeof m.checksum === 'string')
        .map((m) => ({ name: m.name, checksum: m.checksum })),
    };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) {
      return { version: MANIFEST_VERSION, migrations: [] };
    }
    throw err;
  }
}

/**
 * Persists the manifest to disk atomically (write temp file + rename).
 * @param {{ version?: number, migrations: Array<{ name: string, checksum: string }> }} manifest
 * @param {string} [manifestPath]
 * @returns {string} the path written
 */
function saveManifest(manifest, manifestPath = MANIFEST_PATH) {
  const payload = {
    version: manifest.version || MANIFEST_VERSION,
    migrations: (manifest.migrations || []).map((m) => ({
      name: m.name,
      checksum: m.checksum,
    })),
  };
  const tmp = `${manifestPath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, manifestPath);
  return manifestPath;
}

/**
 * Compares the current migration files against the recorded manifest.
 *
 * Read-only: never writes to disk or the database.
 *
 * @param {{
 *   migrations?: Array<{ name: string, checksum: string }>,
 *   manifest?: { migrations: Array<{ name: string, checksum: string }> },
 * }} [options]
 * @returns {{
 *   schemaVersion: string | null,
 *   changed: string[],
 *   missing: string[],
 *   extra: string[],
 *   unrecorded: string[],
 *   drift: boolean,
 * }}
 */
function compareManifest({ migrations, manifest } = {}) {
  const current = migrations || computeMigrationChecksums();
  const recorded = (manifest || loadManifest()).migrations || [];

  const currentByName = new Map(current.map((m) => [m.name, m.checksum]));
  const recordedByName = new Map(recorded.map((m) => [m.name, m.checksum]));

  const changed = [];
  const missing = [];
  const extra = [];
  const unrecorded = [];

  for (const [name, checksum] of recordedByName) {
    if (!currentByName.has(name)) {
      missing.push(name);
    } else if (currentByName.get(name) !== checksum) {
      changed.push(name);
    }
  }
  for (const name of currentByName.keys()) {
    if (!recordedByName.has(name)) unrecorded.push(name);
  }
  for (const name of recordedByName.keys()) {
    if (!currentByName.has(name)) extra.push(name);
  }

  // Highest migration name present in the manifest is the deployed version.
  const appliedNames = recorded.map((m) => m.name).sort();
  const schemaVersion = appliedNames.length ? appliedNames[appliedNames.length - 1] : null;

  return {
    schemaVersion,
    changed: changed.sort(),
    missing: missing.sort(),
    extra: extra.sort(),
    unrecorded: unrecorded.sort(),
    drift: changed.length > 0 || missing.length > 0,
  };
}

/**
 * Builds a read-only report of the deployed schema version and any checksum
 * drift. Never mutates the manifest or the database.
 *
 * @param {{ migrationsDir?: string, manifestPath?: string }} [options]
 * @returns {ReturnType<typeof compareManifest>}
 */
function getSchemaReport({ migrationsDir = MIGRATIONS_DIR, manifestPath = MANIFEST_PATH } = {}) {
  const migrations = computeMigrationChecksums(migrationsDir);
  const manifest = loadManifest(manifestPath);
  return compareManifest({ migrations, manifest });
}

/**
 * Resolves the active migration policy from MIGRATION_POLICY, defaulting to
 * the permissive "warn" mode.
 * @returns {'strict' | 'warn' | 'off'}
 */
function currentPolicy() {
  const raw = (process.env.MIGRATION_POLICY || 'warn').trim().toLowerCase();
  return POLICIES.has(raw) ? raw : 'warn';
}

/**
 * Runs the Prisma CLI directly against the configured database.
 * @returns {Promise<{ code: number, output: string }>}
 */
function runMigrateStatus() {
  return new Promise((resolve, reject) => {
    const child = execFile(
      PRISMA_BIN,
      ['migrate', 'status'],
      {
        cwd: PROJECT_ROOT,
        timeout: MIGRATION_CHECK_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        // Prisma writes diagnostics to both streams, so merge them.
        const output = `${stdout || ''}${stderr || ''}`;
        if (!error) {
          resolve({ code: 0, output });
          return;
        }
        if (typeof error.code === 'number') {
          // The CLI ran and exited non-zero (e.g. pending migrations / drift).
          // That is exactly the "out of sync" signal we want to inspect, not a
          // hard failure, so we capture it instead of rejecting.
          resolve({ code: error.code, output });
          return;
        }
        // Spawn-level failure (ENOENT, EACCES, timeout...). error.code is a
        // string here (e.g. 'ENOENT'), NOT a child exit code — treat it as a
        // hard failure so checkMigrations skips instead of guessing.
        reject(error);
      },
    );
    // Binary-level failure only (ENOENT, EACCES, spawn error). Kept as a guard
    // in case execFile reports the failure via the child 'error' event rather
    // than the completion callback.
    child.on('error', reject);
  });
}

/**
 * Classifies the raw `prisma migrate status` output into a machine-readable
 * result. Matching is deliberately lenient because wording differs across
 * Prisma CLI versions.
 * @param {{ code: number, output: string }} raw
 * @returns {{ status: string, pending: boolean, drift: boolean, output: string }}
 */
function classifyStatus({ code, output }) {
  const text = (output || '').toLowerCase();
  const has = (...needles) => needles.some((needle) => text.includes(needle));

  const result = (status, pending, drift) => ({
    status,
    pending,
    drift,
    output,
  });

  if (has('up to date')) {
    return result('up-to-date', false, false);
  }
  // New migration(s) recorded in the schema but not yet applied to the DB.
  // Match flexibly because wording varies across versions, e.g.
  // "not yet been applied", "have not yet been applied", "not been applied".
  if (/\bnot (?:yet )?been applied\b/.test(text) || has('not applied')) {
    return result('pending', true, false);
  }
  // The DB has been changed in a way the local migrations don't record
  // (drift), or the DB has migrations not present in the local folder.
  if (
    has(
      'differ from the migrations',
      'drift',
      'already been applied',
      'missing from the local migrations folder',
    )
  ) {
    return result('drift', false, true);
  }
  // Nothing recognisable matched. Never pretend a non-zero CLI run is healthy:
  // surface it so drift is never silently hidden behind an unknown state.
  if (code !== 0) {
    return result('unknown', false, false);
  }
  return result('up-to-date', false, false);
}

/**
 * Runs the migration status check according to the active policy.
 *
 * @returns {Promise<{
 *   policy: 'strict'|'warn'|'off',
 *   status: string,
 *   pending: boolean,
 *   drift: boolean,
 *   skipped: boolean,
 *   output: string,
 * }>}
 */
async function checkMigrations() {
  const policy = currentPolicy();

  if (policy === 'off') {
    return { policy, status: 'skipped', pending: false, drift: false, skipped: true, output: '' };
  }

  if (!process.env.DATABASE_URL) {
    // Nothing to compare against; don't block local/dev/mock startup but do
    // say so, since it often indicates a misconfigured environment.
    logger.warn(
      '[migrate-check] DATABASE_URL is not set — skipping migration status check'
    );
    return { policy, status: 'skipped', pending: false, drift: false, skipped: true, output: '' };
  }

  // Checksum manifest comparison is read-only and independent of the CLI, so
  // run it first; a failure here must never block startup.
  let schemaReport = null;
  try {
    schemaReport = getSchemaReport();
  } catch (err) {
    logger.warn(err, '[migrate-check] Could not compute migration checksum manifest');
  }

  let raw;
  try {
    raw = await runMigrateStatus();
  } catch (err) {
    // The CLI itself failed to spawn (missing binary, EACCES...). Do not block
    // startup but surface it so operators can investigate.
    logger.warn(err, '[migrate-check] Could not run "prisma migrate status" — skipping check');
    return {
      policy,
      status: 'error',
      pending: false,
      drift: false,
      skipped: true,
      output: err.message,
      schemaReport,
    };
  }

  const classified = classifyStatus(raw);
  // Fold checksum drift into the CLI classification so a changed historical
  // migration is treated exactly like schema drift.
  const checksumDrift = Boolean(schemaReport && schemaReport.drift);
  return {
    policy,
    ...classified,
    drift: classified.drift || checksumDrift,
    skipped: false,
    schemaReport,
  };
}

/**
 * Logs the result of the check and decides whether startup should abort.
 *
 * @param {ReturnType<typeof checkMigrations> extends Promise<infer T> ? T : never} result
 * @returns {{ shouldExit: boolean }}
 */
function enforceMigrationPolicy(result) {
  const { policy, status, pending, skipped, output, schemaReport } = result;

  if (skipped) {
    return { shouldExit: false };
  }

  const trimmed = (output || '').trim();

  // Surface the deployed schema version and any checksum drift regardless of
  // the CLI classification.
  if (schemaReport) {
    const version = schemaReport.schemaVersion || '(none recorded)';
    if (schemaReport.drift) {
      const details = [];
      if (schemaReport.changed.length) {
        details.push(`changed: ${schemaReport.changed.join(', ')}`);
      }
      if (schemaReport.missing.length) {
        details.push(`missing: ${schemaReport.missing.join(', ')}`);
      }
      logger.warn(
        `[migrate-check] Migration checksum drift detected (schema version ${version}). ` +
          `Historical migration files no longer match the manifest — ${details.join('; ')}.`
      );
    } else {
      logger.info(`[migrate-check] Deployed schema version: ${version}.`);
    }
  }

  if (status === 'up-to-date' && !(schemaReport && schemaReport.drift)) {
    logger.info('[migrate-check] Prisma migrations are up to date.');
    return { shouldExit: false };
  }

  if (status === 'pending' || status === 'drift') {
    const reason = pending
      ? 'there are pending migrations that have not been applied'
      : 'the database schema has drifted from the local migrations';
    const message = [
      '[migrate-check] Database schema is out of sync with Prisma migrations.',
      `Cause: ${reason}.`,
      '',
      'Queries are likely to fail with cryptic Prisma errors (P2010 / P2021 / no such column).',
      'Run "npx prisma migrate deploy" (production/CI) or "npx prisma migrate dev" (development)',
      'to bring the database up to date, then restart the server.',
      '',
      'Raw "prisma migrate status" output:',
      trimmed || '(no output)',
    ].join('\n');

    if (policy === 'strict') {
      logger.error(message);
      return { shouldExit: true };
    }
    logger.warn(message);
    return { shouldExit: false };
  }

  // 'unknown' / 'error' — log the raw output as a warning but keep booting so
  // an unexpected CLI response never takes a healthy environment down.
  logger.warn(
    `[migrate-check] Could not determine migration status (${status}). ` +
      `Raw output:\n${trimmed || '(no output)'}`
  );
  return { shouldExit: false };
}

/**
 * Flushes any buffered log output before the process terminates.
 *
 * Under MIGRATION_POLICY=strict we exit non-zero on drift/pending migrations.
 * In some environments (PM2, Docker with `restart: always`) the process is
 * torn down before the buffered error line reaches disk, producing silent
 * restart loops. Awaiting this helper guarantees the log is written first.
 *
 * Supports both a promise-returning `logger.flush()` and a transport that
 * emits a 'finish' event. Resolves (never rejects) so a flush failure can
 * never mask the intended non-zero exit.
 *
 * @returns {Promise<void>}
 */
function flushLogs() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    // Safety net: never hang startup on a stuck transport.
    const timer = setTimeout(done, 5_000);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      if (logger && typeof logger.flush === 'function') {
        const result = logger.flush();
        if (result && typeof result.then === 'function') {
          result.then(() => {
            clearTimeout(timer);
            done();
          }, () => {
            clearTimeout(timer);
            done();
          });
          return;
        }
        clearTimeout(timer);
        done();
        return;
      }

      const transport = logger && (logger.transport || logger._transport);
      if (transport && typeof transport.once === 'function') {
        transport.once('finish', () => {
          clearTimeout(timer);
          done();
        });
        if (typeof transport.end === 'function') transport.end();
        return;
      }
    } catch (_err) {
      // Fall through to resolve; flushing must never block the exit.
    }

    clearTimeout(timer);
    done();
  });
}

// ---------------------------------------------------------------------------
// Migration SQL lint (expand / contract guard)
// ---------------------------------------------------------------------------
// Enforces the expand-contract migration discipline so rolling deploys stay
// zero-downtime:
//
//   expand    -> additive, backwards-compatible changes (add nullable column,
//                add index, backfill UPDATE). Always allowed.
//   contract  -> destructive changes (DROP COLUMN, DROP TABLE, narrowing a
//                column type, ADD COLUMN ... NOT NULL without a DEFAULT).
//                Rejected unless explicitly allowed, because old instances
//                still running during a rolling deploy would break.
//
// The lint is intentionally a lightweight SQL scanner, not a full parser: it
// strips comments and string literals, then matches the handful of statement
// shapes that matter for compatibility. It errs on the side of flagging.
// ---------------------------------------------------------------------------

/** Types considered "narrower" than their common predecessors. */
const NARROWING_TYPES = new Set([
  'smallint',
  'int2',
  'integer',
  'int',
  'int4',
  'bigint',
  'int8',
  'varchar',
  'character varying',
  'char',
  'character',
  'text',
  'date',
  'timestamp',
  'timestamptz',
  'timestamp with time zone',
  'timestamp without time zone',
  'real',
  'float4',
  'double precision',
  'float8',
  'numeric',
  'decimal',
  'boolean',
  'bool',
  'uuid',
]);

/**
 * Removes SQL line comments (`-- ...`), block comments (`/* ... *\/`) and
 * single-quoted string literals so keyword matching is not fooled by content
 * inside them. String literals are replaced with a placeholder.
 * @param {string} sql
 * @returns {string}
 */
function stripSqlNoise(sql) {
  let out = '';
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Splits a SQL script into individual statements on top-level semicolons.
 * @param {string} sql
 * @returns {string[]}
 */
function splitStatements(sql) {
  return stripSqlNoise(sql)
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

/**
 * Normalises a SQL type expression for comparison.
 * @param {string} raw
 * @returns {string}
 */
function normalizeType(raw) {
  return (raw || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Lints a single migration SQL statement.
 * @param {string} statement
 * @param {{ allowDestructive?: boolean }} [options]
 * @returns {Array<{ rule: string, message: string, statement: string }>}
 */
function lintStatement(statement, options = {}) {
  const allowDestructive = Boolean(options.allowDestructive);
  const findings = [];
  const normalized = statement.replace(/\s+/g, ' ').trim();
  const lower = normalized.toLowerCase();

  const add = (rule, message) => {
    if (allowDestructive) return;
    findings.push({ rule, message, statement: normalized });
  };

  // DROP TABLE
  if (/^drop\s+table\b/.test(lower)) {
    add(
      'drop-table',
      'DROP TABLE is destructive; use the contract phase after all code stops reading the table.'
    );
    return findings;
  }

  // DROP COLUMN (also covers ALTER TABLE ... DROP COLUMN)
  if (/\bdrop\s+column\b/.test(lower)) {
    add(
      'drop-column',
      'DROP COLUMN is destructive; move it to the contract phase once no code references the column.'
    );
    return findings;
  }

  // ALTER COLUMN ... TYPE <narrower>
  const alterType = lower.match(
    /\balter\s+column\s+\S+\s+(?:set\s+data\s+)?type\s+([a-z0-9_ ]+?)(?:\s+using\b|$|\s+(?:not|null|default)\b)/
  );
  if (alterType) {
    const target = normalizeType(alterType[1]);
    if (NARROWING_TYPES.has(target)) {
      add(
        'narrowing-type',
        `ALTER COLUMN ... TYPE ${target} may narrow the column and break old readers; add a new column and backfill instead.`
      );
    }
  }

  // ADD COLUMN ... NOT NULL without DEFAULT
  const addColumn = lower.match(/\badd\s+column\s+(?:if\s+not\s+exists\s+)?\S+/);
  if (addColumn) {
    const hasNotNull = /\bnot\s+null\b/.test(lower);
    const hasDefault = /\bdefault\b/.test(lower);
    if (hasNotNull && !hasDefault) {
      add(
        'add-not-null-without-default',
        'ADD COLUMN ... NOT NULL without DEFAULT fails on non-empty tables and breaks old writers; add it nullable, backfill, then enforce NOT NULL in the contract phase.'
      );
    }
  }

  return findings;
}

/**
 * Lints a migration SQL script.
 *
 * @param {string} sql Raw migration SQL.
 * @param {{ allowDestructive?: boolean }} [options]
 * @returns {{ ok: boolean, findings: Array<{ rule: string, message: string, statement: string }> }}
 */
function lintMigrationSql(sql, options = {}) {
  const findings = [];
  for (const statement of splitStatements(sql || '')) {
    findings.push(...lintStatement(statement, options));
  }
  return { ok: findings.length === 0, findings };
}

/**
 * Lints every `*.sql` file in a directory (non-recursive).
 * @param {string} dir
 * @param {{ allowDestructive?: boolean }} [options]
 * @returns {{ ok: boolean, findings: Array<{ file: string, rule: string, message: string, statement: string }> }}
 */
function lintMigrationDir(dir, options = {}) {
  const findings = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return {
      ok: false,
      findings: [
        {
          file: dir,
          rule: 'read-error',
          message: `Could not read migration directory: ${err.message}`,
          statement: '',
        },
      ],
    };
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  for (const name of files) {
    const fullPath = path.join(dir, name);
    let sql;
    try {
      sql = fs.readFileSync(fullPath, 'utf8');
    } catch (err) {
      findings.push({
        file: name,
        rule: 'read-error',
        message: `Could not read migration file: ${err.message}`,
        statement: '',
      });
      continue;
    }
    const result = lintMigrationSql(sql, options);
    for (const finding of result.findings) {
      findings.push({ file: name, ...finding });
    }
  }

  return { ok: findings.length === 0, findings };
}

/**
 * CLI entry point for the migration lint.
 *
 * Usage:
 *   node src/migrate-check.js --lint <dir> [--allow-destructive]
 *
 * Exits 0 when clean, 1 when violations are found, 2 on usage errors.
 * @param {string[]} argv
 * @returns {number} process exit code
 */
function runLintCli(argv) {
  const args = argv.slice();
  const lintIndex = args.indexOf('--lint');
  if (lintIndex === -1) {
    process.stderr.write('Usage: node src/migrate-check.js --lint <dir> [--allow-destructive]\n');
    return 2;
  }

  const allowDestructive = args.includes('--allow-destructive');
  const dir = args[lintIndex + 1];
  if (!dir || dir.startsWith('--')) {
    process.stderr.write('Error: --lint requires a migration directory argument.\n');
    return 2;
  }

  const result = lintMigrationDir(dir, { allowDestructive });
  if (result.ok) {
    process.stdout.write(`[migrate-lint] ${dir}: no destructive changes detected.\n`);
    return 0;
  }

  process.stderr.write(
    `[migrate-lint] ${result.findings.length} destructive change(s) detected in ${dir}:\n`
  );
  for (const finding of result.findings) {
    process.stderr.write(`  - ${finding.file} [${finding.rule}] ${finding.message}\n`);
    if (finding.statement) {
      process.stderr.write(`      ${finding.statement}\n`);
    }
  }
  process.stderr.write(
    '\nSplit destructive changes into a separate contract-phase migration and re-run with --allow-destructive.\n'
  );
  return 1;
}

// ---------------------------------------------------------------------------
// Production-like snapshot preflight harness (issue #600)
// ---------------------------------------------------------------------------
// Exercises the migration preflight against production-like schema snapshots
// instead of hand-written fixtures. A snapshot is derived from the ordered
// `prisma/migrations` history (each migration folder's `migration.sql`), so the
// harness sees the same schema shape production has after `migrate deploy`.
//
// The harness is deliberately read-only with respect to the real database: it
// never connects to DATABASE_URL. Instead it builds an isolated, throwaway
// in-memory schema model per snapshot, runs the existing compatibility
// preflight + SQL lint against it, and asserts safety invariants:
//   - no destructive drops without explicit approval,
//   - bounded lock / statement timeouts in the candidate SQL,
//   - required indexes are present after the candidate is applied.
//
// Diagnostics never include connection strings, credentials or row data: only
// migration names, object names and rule identifiers.
// ---------------------------------------------------------------------------

/** Default lock/statement timeout ceiling (milliseconds) for candidate SQL. */
const DEFAULT_MAX_LOCK_TIMEOUT_MS = 5_000;

/**
 * Parses a `SET [LOCAL] lock_timeout = '<n><unit>'` / `statement_timeout`
 * value into milliseconds. Returns null when the value is not recognised.
 * @param {string} raw
 * @returns {number|null}
 */
function parseTimeoutMs(raw) {
  const match = /^\s*(\d+)\s*(ms|s|min)?\s*$/i.exec(String(raw || ''));
  if (!match) return null;
  const value = parseInt(match[1], 10);
  const unit = (match[2] || 'ms').toLowerCase();
  if (unit === 's') return value * 1000;
  if (unit === 'min') return value * 60_000;
  return value;
}

/**
 * Extracts the effective lock/statement timeout settings from a SQL script.
 * Only the last assignment of each setting wins, mirroring Postgres semantics.
 * @param {string} sql
 * @returns {{ lockTimeoutMs: number|null, statementTimeoutMs: number|null }}
 */
function extractTimeoutSettings(sql) {
  const cleaned = stripSqlNoise(sql || '');
  let lockTimeoutMs = null;
  let statementTimeoutMs = null;

  const re = /\bset\s+(?:local\s+|session\s+)?(lock_timeout|statement_timeout)\s*(?:=|to)\s*'?([0-9]+\s*(?:ms|s|min)?)'?/gi;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    const key = match[1].toLowerCase();
    const ms = parseTimeoutMs(match[2]);
    if (ms === null) continue;
    if (key === 'lock_timeout') lockTimeoutMs = ms;
    else statementTimeoutMs = ms;
  }
  return { lockTimeoutMs, statementTimeoutMs };
}

/**
 * Lists migration folders in apply order (lexicographic by folder name, which
 * is how Prisma orders timestamped migrations).
 * @param {string} [migrationsDir]
 * @returns {string[]}
 */
function listMigrationNames(migrationsDir = MIGRATIONS_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Builds a production-like schema snapshot from the migration history.
 *
 * Each migration's `migration.sql` is replayed against an in-memory schema
 * model (tables -> columns) so the resulting snapshot reflects what production
 * looks like after `prisma migrate deploy`. This is a best-effort structural
 * replay: it understands CREATE/DROP TABLE, ADD/DROP/RENAME COLUMN and
 * ALTER TABLE ... RENAME TO, which is enough to drive the compatibility
 * preflight. Unrecognised statements are ignored rather than guessed at.
 *
 * @param {{ migrationsDir?: string, upTo?: string }} [options]
 *   `upTo` limits the replay to migrations whose name is <= `upTo` (inclusive),
 *   so a snapshot can be taken at any point in history.
 * @returns {{ tables: Record<string, string[]>, applied: string[] }}
 */
function buildSnapshotFromMigrations({ migrationsDir = MIGRATIONS_DIR, upTo } = {}) {
  const names = listMigrationNames(migrationsDir).filter((name) => !upTo || name <= upTo);
  const tables = new Map();
  const applied = [];

  const ensureTable = (table) => {
    if (!tables.has(table)) tables.set(table, new Set());
    return tables.get(table);
  };

  for (const name of names) {
    const sqlPath = path.join(migrationsDir, name, 'migration.sql');
    let sql;
    try {
      sql = fs.readFileSync(sqlPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw new Error(`Could not read migration "${name}": ${err.message}`);
    }

    for (const statement of parseMigrationStatements(sql)) {
      const text = statement.replace(/\s+/g, ' ').trim();

      const createTable = /^create\s+table\s+(?:if\s+not\s+exists\s+)?["`]?(\w+)["`]?\s*\(([\s\S]*)\)/i.exec(text);
      if (createTable) {
        const table = createTable[1];
        const cols = ensureTable(table);
        for (const part of createTable[2].split(',')) {
          const colMatch = /^\s*["`]?(\w+)["`]?\s+\w+/.exec(part);
          if (!colMatch) continue;
          const colName = colMatch[1];
          if (/^(primary|unique|constraint|foreign|check|index)$/i.test(colName)) continue;
          cols.add(colName);
        }
        continue;
      }

      const dropTable = /^drop\s+table\s+(?:if\s+exists\s+)?["`]?(\w+)["`]?/i.exec(text);
      if (dropTable) {
        tables.delete(dropTable[1]);
        continue;
      }

      const renameTable = /^alter\s+table\s+["`]?(\w+)["`]?\s+rename\s+to\s+["`]?(\w+)["`]?/i.exec(text);
      if (renameTable) {
        const cols = tables.get(renameTable[1]);
        if (cols) {
          tables.delete(renameTable[1]);
          tables.set(renameTable[2], cols);
        }
        continue;
      }

      const alterTable = /^alter\s+table\s+(?:if\s+exists\s+)?["`]?(\w+)["`]?/i.exec(text);
      if (alterTable) {
        const cols = ensureTable(alterTable[1]);
        const addCol = /\badd\s+column\s+(?:if\s+not\s+exists\s+)?["`]?(\w+)["`]?/i.exec(text);
        if (addCol) cols.add(addCol[1]);
        const dropCol = /\bdrop\s+column\s+(?:if\s+exists\s+)?["`]?(\w+)["`]?/i.exec(text);
        if (dropCol) cols.delete(dropCol[1]);
        const renameCol = /\brename\s+column\s+["`]?(\w+)["`]?\s+to\s+["`]?(\w+)["`]?/i.exec(text);
        if (renameCol && cols.has(renameCol[1])) {
          cols.delete(renameCol[1]);
          cols.add(renameCol[2]);
        }
      }
    }

    applied.push(name);
  }

  const snapshot = {};
  for (const [table, cols] of tables) {
    snapshot[table] = Array.from(cols);
  }
  return { tables: snapshot, applied };
}

/**
 * Extracts index definitions (`CREATE [UNIQUE] INDEX ... ON table (cols)`)
 * from a SQL script so the harness can assert required indexes exist.
 * @param {string} sql
 * @returns {Array<{ name: string, table: string, columns: string[] }>}
 */
function extractIndexes(sql) {
  const indexes = [];
  const cleaned = stripSqlNoise(sql || '');
  const re = /\bcreate\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?["`]?(\w+)["`]?\s+on\s+["`]?(\w+)["`]?\s*\(([^)]*)\)/gi;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    const columns = match[3]
      .split(',')
      .map((part) => part.trim().replace(/["`]/g, '').split(/\s+/)[0])
      .filter(Boolean);
    indexes.push({ name: match[1], table: match[2], columns });
  }
  return indexes;
}

/**
 * Runs the production-like snapshot preflight harness.
 *
 * @param {object} [params]
 * @param {string} [params.sql] Candidate migration SQL. When omitted, the
 *   latest migration folder's `migration.sql` is used.
 * @param {string} [params.migrationsDir] Migration history directory.
 * @param {string} [params.candidateName] Name of the candidate migration
 *   (used to derive the "old" snapshot as everything before it).
 * @param {boolean} [params.allowDestructive] Explicit approval for destructive
 *   drops (contract phase).
 * @param {string[]} [params.requiredIndexes] Index names that must exist after
 *   the candidate is applied.
 * @param {number} [params.maxLockTimeoutMs] Ceiling for lock/statement timeouts.
 * @param {object} [params.env] Environment for the replica-drain check.
 * @param {string} [params.markerPath] Drain marker path override.
 * @param {Function} [params.existsSync] fs.existsSync override (for tests).
 * @returns {{
 *   ok: boolean,
 *   snapshot: { tables: Record<string, string[]>, applied: string[] },
 *   candidate: string | null,
 *   compatibility: ReturnType<typeof runCompatibilityPreflight>,
 *   lint: ReturnType<typeof lintMigrationSql>,
 *   timeouts: { lockTimeoutMs: number|null, statementTimeoutMs: number|null },
 *   violations: Array<{ rule: string, message: string }>,
 *   report: string,
 * }}
 */
function runSnapshotPreflight(params = {}) {
  const migrationsDir = params.migrationsDir || MIGRATIONS_DIR;
  const maxLockTimeoutMs =
    typeof params.maxLockTimeoutMs === 'number' ? params.maxLockTimeoutMs : DEFAULT_MAX_LOCK_TIMEOUT_MS;
  const allowDestructive = Boolean(params.allowDestructive);

  const names = listMigrationNames(migrationsDir);
  const candidateName = params.candidateName || (names.length ? names[names.length - 1] : null);

  let sql = params.sql;
  if (sql === undefined) {
    if (!candidateName) {
      throw new Error('No candidate migration found to preflight.');
    }
    const candidatePath = path.join(migrationsDir, candidateName, 'migration.sql');
    sql = fs.readFileSync(candidatePath, 'utf8');
  }

  // "Old" snapshot = everything applied before the candidate.
  const oldSnapshot = candidateName
    ? buildSnapshotFromMigrations({ migrationsDir, upTo: candidateName }).tables
    : {};
  // "New" snapshot = old snapshot with the candidate replayed on top.
  const newSnapshot = buildSnapshotFromMigrations({ migrationsDir }).tables;

  const compatibility = runCompatibilityPreflight({
    sql,
    oldSchema: oldSnapshot,
    newSchema: newSnapshot,
    env: params.env,
    markerPath: params.markerPath,
    existsSync: params.existsSync,
  });

  const lint = lintMigrationSql(sql, { allowDestructive });
  const timeouts = extractTimeoutSettings(sql);
  const violations = [];

  // Invariant 1: destructive drops require explicit approval.
  if (compatibility.destructive && !allowDestructive) {
    violations.push({
      rule: 'destructive-without-approval',
      message:
        `Candidate contains destructive statement(s) (${compatibility.destructiveKinds.join(', ')}); ` +
        'pass allowDestructive / --allow-destructive only after old replicas are drained.',
    });
  }

  // Invariant 2: bounded lock / statement timeouts.
  if (timeouts.lockTimeoutMs !== null && timeouts.lockTimeoutMs > maxLockTimeoutMs) {
    violations.push({
      rule: 'lock-timeout-too-high',
      message: `lock_timeout ${timeouts.lockTimeoutMs}ms exceeds the ${maxLockTimeoutMs}ms ceiling.`,
    });
  }
  if (timeouts.statementTimeoutMs !== null && timeouts.statementTimeoutMs > maxLockTimeoutMs) {
    violations.push({
      rule: 'statement-timeout-too-high',
      message: `statement_timeout ${timeouts.statementTimeoutMs}ms exceeds the ${maxLockTimeoutMs}ms ceiling.`,
    });
  }

  // Invariant 3: required indexes exist after the candidate is applied.
  const presentIndexes = new Set(extractIndexes(sql).map((idx) => idx.name));
  for (const required of params.requiredIndexes || []) {
    if (!presentIndexes.has(required)) {
      violations.push({
        rule: 'missing-required-index',
        message: `Required index "${required}" is not created by the candidate migration.`,
      });
    }
  }

  const ok = compatibility.ok && lint.ok && violations.length === 0;

  const reportLines = [
    '[migrate-preflight] Production-like snapshot preflight',
    `  candidate: ${candidateName || '(inline sql)'}`,
    `  snapshot migrations applied: ${oldSnapshot && Object.keys(oldSnapshot).length ? 'yes' : 'no'}`,
    `  compatibility: ${compatibility.compatible ? 'ok' : 'incompatible'}`,
    `  lint: ${lint.ok ? 'ok' : `${lint.findings.length} finding(s)`}`,
    `  result: ${ok ? 'PASS' : 'BLOCKED'}`,
  ];
  if (compatibility.reasons.length > 0) {
    reportLines.push('  compatibility reasons:');
    for (const reason of compatibility.reasons) reportLines.push(`    - ${reason}`);
  }
  if (lint.findings.length > 0) {
    reportLines.push('  lint findings:');
    for (const finding of lint.findings) {
      reportLines.push(`    - [${finding.rule}] ${finding.message}`);
    }
  }
  if (violations.length > 0) {
    reportLines.push('  safety violations:');
    for (const violation of violations) {
      reportLines.push(`    - [${violation.rule}] ${violation.message}`);
    }
  }

  return {
    ok,
    snapshot: { tables: oldSnapshot, applied: names },
    candidate: candidateName,
    compatibility,
    lint,
    timeouts,
    violations,
    report: reportLines.join('\n'),
  };
}

/**
 * CLI entry point for the snapshot preflight harness.
 *
 * Usage:
 *   node src/migrate-check.js --preflight-snapshot [--migrations-dir <dir>]
 *     [--candidate <name>] [--allow-destructive] [--require-index <name>]...
 *     [--max-lock-timeout-ms <ms>]
 *
 * Exits 0 when safe, 1 when unsafe conditions are found, 2 on usage errors.
 * @param {string[]} argv
 * @returns {number} process exit code
 */
function runSnapshotPreflightCli(argv) {
  const args = argv.slice();
  const flagValue = (flag) => {
    const idx = args.indexOf(flag);
    if (idx === -1) return undefined;
    const value = args[idx + 1];
    if (!value || value.startsWith('--')) return undefined;
    return value;
  };

  const migrationsDir = flagValue('--migrations-dir') || MIGRATIONS_DIR;
  const candidateName = flagValue('--candidate');
  const allowDestructive = args.includes('--allow-destructive');
  const maxLockTimeoutRaw = flagValue('--max-lock-timeout-ms');
  const maxLockTimeoutMs = maxLockTimeoutRaw ? parseInt(maxLockTimeoutRaw, 10) : undefined;

  const requiredIndexes = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--require-index' && args[i + 1] && !args[i + 1].startsWith('--')) {
      requiredIndexes.push(args[i + 1]);
      i += 1;
    }
  }

  let result;
  try {
    result = runSnapshotPreflight({
      migrationsDir,
      candidateName,
      allowDestructive,
      requiredIndexes,
      maxLockTimeoutMs: Number.isFinite(maxLockTimeoutMs) ? maxLockTimeoutMs : undefined,
    });
  } catch (err) {
    process.stderr.write(`[migrate-preflight] Snapshot load error: ${err.message}\n`);
    return 1;
  }

  if (result.ok) {
    process.stdout.write(`${result.report}\n`);
    return 0;
  }

  process.stderr.write(`${result.report}\n`);
  return 1;
}

module.exports = {
======>>>REPLACE

<<<<<<< SEARCH
  REPLICA_DRAIN_ENV,
  REPLICA_DRAIN_MARKER,
  DESTRUCTIVE_PATTERNS,
};
=======
  REPLICA_DRAIN_ENV,
  REPLICA_DRAIN_MARKER,
  DESTRUCTIVE_PATTERNS,
  // Production-like snapshot preflight harness (issue #600)
  parseTimeoutMs,
  extractTimeoutSettings,
  listMigrationNames,
  buildSnapshotFromMigrations,
  extractIndexes,
  runSnapshotPreflight,
  runSnapshotPreflightCli,
  DEFAULT_MAX_LOCK_TIMEOUT_MS,
};
  checkMigrations,
  enforceMigrationPolicy,
  currentPolicy,
  classifyStatus,
  runMigrateStatus,
  flushLogs,
  lintMigrationSql,
  lintMigrationDir,
  runLintCli,
  PRISMA_BIN,
  // Compatibility preflight (issue #469)
  parseMigrationStatements,
  classifyStatement,
  classifyMigration,
  normaliseSnapshot,
  extractTouchedObjects,
  checkCompatibility,
  isReplicaDrainConfirmed,
  runCompatibilityPreflight,
  preflightMigrationFile,
  REPLICA_DRAIN_ENV,
  REPLICA_DRAIN_MARKER,
  DESTRUCTIVE_PATTERNS,
};
