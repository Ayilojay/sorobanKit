'use strict';

/**
 * Startup environment validation.
 *
 * Fails fast on missing required configuration and warns about optional
 * configuration that enables Redis-backed features.
 *
 * Troubleshooting guide (see also docs/configuration-validation.md):
 *
 * 1. Required variables
 *    - DATABASE_URL, JWT_SECRET, STELLAR_NETWORK must be non-empty.
 *    - Failure: checkEnv() reports "Missing required environment variable: <NAME>"
 *      and validateEnv() throws before the process starts.
 *    - Recovery: set the variable in your .env / deployment config and restart.
 *
 * 2. Tool versions (options.checkTools)
 *    - Node.js >= 18, PostgreSQL >= 14, Redis >= 6, Docker >= 20.
 *    - Failure: actionable upgrade instructions are returned per tool.
 *    - Environment note: Node version is read from process.versions.node when
 *      tools.node is not supplied; other tools are only checked when provided.
 *
 * 3. Production guard (options.checkProduction)
 *    - NODE_ENV=production and production-looking DATABASE_URL hosts are rejected
 *      for the local bootstrap. Error messages intentionally include the matched
 *      DATABASE_URL so operators can identify the target; never log JWT_SECRET
 *      or other credentials.
 *
 * 4. Redis-dependent features
 *    - ENABLE_IDEMPOTENCY, ENABLE_RATE_LIMITER, ENABLE_FEDERATION_CACHE and
 *      ENABLE_WEBHOOK_WORKER warn when REDIS_URL is unset. This is a warning,
 *      not a startup failure; set REDIS_URL or start Redis via Docker Compose.
 *
 * Diagnostics never include secret values (e.g. JWT_SECRET) or private payloads.
 */

const REQUIRED_VARS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'STELLAR_NETWORK',
];

// Minimum tool versions required for the local development bootstrap.
const MIN_NODE_MAJOR = 18;
const MIN_POSTGRES_MAJOR = 14;
const MIN_REDIS_MAJOR = 6;
const MIN_DOCKER_MAJOR = 20;

// Patterns that indicate a production-looking database target. The bootstrap
// must never point at production resources.
const PRODUCTION_DB_PATTERNS = [
  /prod/i,
  /\.rds\.amazonaws\.com/i,
  /\.neon\.tech/i,
  /\.supabase\.co/i,
  /\.azure\.com/i,
  /\.render\.com/i,
  /\.herokuapp\.com/i,
];

// Per-service container log retention limits. Each service may override the
// defaults via LOG_MAX_SIZE_<SERVICE> / LOG_MAX_FILE_<SERVICE> (e.g.
// LOG_MAX_SIZE_API=20m, LOG_MAX_FILE_API=5). Values are validated so unsafe
// or unbounded configurations fail visibly instead of silently falling back.
const LOG_RETENTION_DEFAULTS = {
  maxSize: '10m',
  maxFile: 3,
};

const LOG_RETENTION_SERVICES = ['api', 'worker', 'postgres', 'redis'];

// Docker's json-file driver accepts a size with a unit suffix (k, m, g).
const LOG_MAX_SIZE_PATTERN = /^\d+[kmg]$/i;
const MAX_LOG_MAX_FILE = 100;

// Deployment rollout validation. These checks run before a rollout so unsafe
// or incomplete deployment configuration fails visibly instead of surfacing
// as a runtime outage. Error messages never echo secret values.
const VALID_STELLAR_NETWORKS = ['testnet', 'mainnet', 'futurenet', 'standalone'];
const MIN_JWT_SECRET_LENGTH = 32;
const PLACEHOLDER_SECRET_PATTERN = /^(changeme|change-me|secret|password|default|example|test|todo|xxx+)$/i;
const VALID_DATABASE_PROTOCOLS = ['postgres:', 'postgresql:'];

function parseLogMaxSize(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!LOG_MAX_SIZE_PATTERN.test(normalized)) return null;
  const amount = Number.parseInt(normalized, 10);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return normalized;
}

function parseLogMaxFile(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  if (!/^\d+$/.test(normalized)) return null;
  const amount = Number.parseInt(normalized, 10);
  if (!Number.isFinite(amount) || amount < 1 || amount > MAX_LOG_MAX_FILE) return null;
  return amount;
}

function checkLogRetention(env = {}) {
  const errors = [];
  const services = {};

  for (const service of LOG_RETENTION_SERVICES) {
    const upper = service.toUpperCase();
    const sizeVar = `LOG_MAX_SIZE_${upper}`;
    const fileVar = `LOG_MAX_FILE_${upper}`;

    let maxSize = LOG_RETENTION_DEFAULTS.maxSize;
    if (env[sizeVar] !== undefined && String(env[sizeVar]).trim() !== '') {
      const parsed = parseLogMaxSize(env[sizeVar]);
      if (parsed === null) {
        errors.push(
          `Invalid ${sizeVar}="${env[sizeVar]}". Expected a positive size with a unit suffix ` +
            '(e.g. "10m", "500k", "1g"). Unbounded container logs are not allowed.'
        );
      } else {
        maxSize = parsed;
      }
    }

    let maxFile = LOG_RETENTION_DEFAULTS.maxFile;
    if (env[fileVar] !== undefined && String(env[fileVar]).trim() !== '') {
      const parsed = parseLogMaxFile(env[fileVar]);
      if (parsed === null) {
        errors.push(
          `Invalid ${fileVar}="${env[fileVar]}". Expected an integer between 1 and ${MAX_LOG_MAX_FILE}.`
        );
      } else {
        maxFile = parsed;
      }
    }

    services[service] = { maxSize, maxFile };
  }

  return { errors, services };
}

function parseMajor(version) {
  if (version === undefined || version === null) return null;
  const match = String(version).trim().match(/^v?(\d+)/);
  if (!match) return null;
  return Number.parseInt(match[1], 10);
}

function checkToolVersions(tools = {}) {
  const errors = [];

  const nodeVersion = tools.node !== undefined ? tools.node : process.versions && process.versions.node;
  const nodeMajor = parseMajor(nodeVersion);
  if (nodeMajor === null) {
    errors.push(
      `Unable to determine Node.js version (got "${nodeVersion}"). ` +
        `Install Node.js ${MIN_NODE_MAJOR}+ (e.g. via nvm: "nvm install ${MIN_NODE_MAJOR}").`
    );
  } else if (nodeMajor < MIN_NODE_MAJOR) {
    errors.push(
      `Node.js ${nodeVersion} is too old; the local bootstrap requires Node.js ${MIN_NODE_MAJOR}+. ` +
        `Upgrade with "nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}".`
    );
  }

  const postgresMajor = parseMajor(tools.postgres);
  if (postgresMajor !== null && postgresMajor < MIN_POSTGRES_MAJOR) {
    errors.push(
      `PostgreSQL ${tools.postgres} is too old; the local bootstrap requires PostgreSQL ${MIN_POSTGRES_MAJOR}+. ` +
        'Upgrade Postgres or use the Docker Compose service (docker compose up postgres).'
    );
  }

  const redisMajor = parseMajor(tools.redis);
  if (redisMajor !== null && redisMajor < MIN_REDIS_MAJOR) {
    errors.push(
      `Redis ${tools.redis} is too old; the local bootstrap requires Redis ${MIN_REDIS_MAJOR}+. ` +
        'Upgrade Redis or use the Docker Compose service (docker compose up redis).'
    );
  }

  const dockerMajor = parseMajor(tools.docker);
  if (dockerMajor !== null && dockerMajor < MIN_DOCKER_MAJOR) {
    errors.push(
      `Docker ${tools.docker} is too old; the local bootstrap requires Docker ${MIN_DOCKER_MAJOR}+. ` +
        'Upgrade Docker Desktop or the docker engine.'
    );
  }

  return errors;
}

function checkNotProduction(env = {}) {
  const errors = [];

  const nodeEnv = env.NODE_ENV && String(env.NODE_ENV).trim().toLowerCase();
  if (nodeEnv === 'production') {
    errors.push(
      'NODE_ENV=production is not allowed for the local development bootstrap. ' +
        'Unset NODE_ENV or set NODE_ENV=development before running the bootstrap.'
    );
  }

  const databaseUrl = env.DATABASE_URL && String(env.DATABASE_URL).trim();
  if (databaseUrl) {
    const matched = PRODUCTION_DB_PATTERNS.find((pattern) => pattern.test(databaseUrl));
    if (matched) {
      errors.push(
        `DATABASE_URL looks like a production database (${databaseUrl}). ` +
          'The local bootstrap refuses to touch production resources; point DATABASE_URL at a local ' +
          'Postgres instance (e.g. postgres://postgres:postgres@localhost:5432/app_dev).'
      );
    }
  }

  return errors;
}

// Features that require a Redis connection when enabled.
const REDIS_DEPENDENT_FLAGS = [
  'ENABLE_IDEMPOTENCY',
  'ENABLE_RATE_LIMITER',
  'ENABLE_FEDERATION_CACHE',
  'ENABLE_WEBHOOK_WORKER',
];

function isEnabled(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * Validate deployment environment variables before a rollout.
 *
 * Returns actionable errors for missing or malformed values and unsafe
 * combinations. Secret values (JWT_SECRET, credentials embedded in URLs) are
 * never included in error messages.
 */
function checkDeploymentEnv(env = {}) {
  const errors = [];

  for (const name of REQUIRED_VARS) {
    if (!env[name] || String(env[name]).trim() === '') {
      errors.push(`Missing required environment variable: ${name}`);
    }
  }

  const jwtSecret = env.JWT_SECRET && String(env.JWT_SECRET).trim();
  if (jwtSecret) {
    if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
      errors.push(
        `JWT_SECRET is too short (${jwtSecret.length} chars). ` +
          `Use a random secret of at least ${MIN_JWT_SECRET_LENGTH} characters.`
      );
    } else if (PLACEHOLDER_SECRET_PATTERN.test(jwtSecret)) {
      errors.push(
        'JWT_SECRET appears to be a placeholder value. ' +
          'Generate a unique random secret before rolling out.'
      );
    }
  }

  const stellarNetwork = env.STELLAR_NETWORK && String(env.STELLAR_NETWORK).trim().toLowerCase();
  if (stellarNetwork && !VALID_STELLAR_NETWORKS.includes(stellarNetwork)) {
    errors.push(
      `Invalid STELLAR_NETWORK="${env.STELLAR_NETWORK}". ` +
        `Expected one of: ${VALID_STELLAR_NETWORKS.join(', ')}.`
    );
  }

  const databaseUrl = env.DATABASE_URL && String(env.DATABASE_URL).trim();
  if (databaseUrl) {
    let parsed = null;
    try {
      parsed = new URL(databaseUrl);
    } catch (err) {
      parsed = null;
    }
    if (!parsed || !VALID_DATABASE_PROTOCOLS.includes(parsed.protocol)) {
      errors.push(
        'DATABASE_URL is not a valid Postgres connection string. ' +
          'Expected a URL starting with postgres:// or postgresql://.'
      );
    }
  }

  const redisUrl = env.REDIS_URL && String(env.REDIS_URL).trim();
  if (redisUrl) {
    let parsed = null;
    try {
      parsed = new URL(redisUrl);
    } catch (err) {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:')) {
      errors.push(
        'REDIS_URL is not a valid Redis connection string. ' +
          'Expected a URL starting with redis:// or rediss://.'
      );
    }
  }

  const nodeEnv = env.NODE_ENV && String(env.NODE_ENV).trim().toLowerCase();
  if (nodeEnv === 'production') {
    if (stellarNetwork && stellarNetwork !== 'mainnet') {
      errors.push(
        `NODE_ENV=production requires STELLAR_NETWORK=mainnet (got "${env.STELLAR_NETWORK}").`
      );
    }
    if (!redisUrl) {
      errors.push(
        'NODE_ENV=production requires REDIS_URL to be set for rate limiting and idempotency.'
      );
    }
  }

  errors.push(...checkLogRetention(env).errors);

  return { errors };
}

function checkEnv(env = process.env, options = {}) {
  const errors = [];
  const warnings = [];

  for (const name of REQUIRED_VARS) {
    if (!env[name] || String(env[name]).trim() === '') {
      errors.push(`Missing required environment variable: ${name}`);
    }
  }

  if (options.checkTools) {
    errors.push(...checkToolVersions(options.tools || {}));
  }

  if (options.checkProduction) {
    errors.push(...checkNotProduction(env));
  }

  if (options.checkDeployment) {
    errors.push(...checkDeploymentEnv(env).errors);
  }

  const logRetention = checkLogRetention(env);
  errors.push(...logRetention.errors);

  const redisUrl = env.REDIS_URL && String(env.REDIS_URL).trim();
  if (!redisUrl) {
    const enabledFeatures = REDIS_DEPENDENT_FLAGS.filter((flag) => isEnabled(env[flag]));
    if (enabledFeatures.length > 0) {
      warnings.push(
        `REDIS_URL is not set but Redis-dependent features are enabled (${enabledFeatures.join(', ')}). ` +
          'Idempotency, rate limiting, federation caching, and the webhook worker will fail to connect. ' +
          'Set REDIS_URL (e.g. redis://localhost:6379) or start Redis via the Docker Compose profile.'
      );
    }
  }

  return { errors, warnings, logRetention: logRetention.services };
}

function validateEnv(env = process.env, logger = console, options = {}) {
  const { errors, warnings } = checkEnv(env, options);

  for (const warning of warnings) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[env] ${warning}`);
    }
  }

  if (errors.length > 0) {
    for (const error of errors) {
      if (logger && typeof logger.error === 'function') {
        logger.error(`[env] ${error}`);
      }
    }
    const err = new Error(`Environment validation failed:\n- ${errors.join('\n- ')}`);
    err.errors = errors;
    throw err;
  }

  return { warnings };
}

// ---------------------------------------------------------------------------
// Cross-target configuration drift detection
// ---------------------------------------------------------------------------

const crypto = require('crypto');

// Variable names whose values are treated as secrets. Their values are never
// emitted in resolved snapshots or drift reports; only a salted hash is kept.
const SECRET_KEY_PATTERNS = [
  /SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /TOKEN/i,
  /PRIVATE/i,
  /CREDENTIAL/i,
  /API_?KEY/i,
  /ACCESS_?KEY/i,
  /SIGNING/i,
  /_DSN$/i,
  /^DATABASE_URL$/i,
  /^REDIS_URL$/i,
  /^SENTRY_DSN$/i,
];

// Values that are safe to compare verbatim even when the key looks secret-ish
// (e.g. booleans or short enum-like flags).
const NON_SECRET_VALUE_PATTERN = /^(true|false|yes|no|on|off|0|1|development|staging|production|test)$/i;

function isSecretKey(name) {
  const key = String(name);
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function hashValue(value, salt) {
  return crypto
    .createHash('sha256')
    .update(`${salt || ''}\u0000${String(value)}`)
    .digest('hex');
}

/**
 * Resolve a single target's environment into a canonical, redacted snapshot.
 *
 * @param {object} env - raw environment object for the target
 * @param {object} [options]
 * @param {string} [options.salt] - optional salt used when hashing secret values
 * @returns {{keys: string[], entries: object}}
 */
function resolveTargetConfig(env = {}, options = {}) {
  const salt = options.salt || '';
  const keys = [];
  const entries = {};

  for (const name of Object.keys(env || {}).sort()) {
    const raw = env[name];
    const present = raw !== undefined && raw !== null && String(raw).trim() !== '';
    keys.push(name);

    if (!present) {
      entries[name] = { present: false, secret: isSecretKey(name) };
      continue;
    }

    const value = String(raw);
    const secret = isSecretKey(name) && !NON_SECRET_VALUE_PATTERN.test(value.trim());

    if (secret) {
      entries[name] = { present: true, secret: true, hash: hashValue(value, salt) };
    } else {
      entries[name] = { present: true, secret: false, value };
    }
  }

  return { keys, entries };
}

function describeEntry(entry) {
  if (!entry || !entry.present) return '<unset>';
  if (entry.secret) return `<redacted sha256:${String(entry.hash).slice(0, 12)}>`;
  return entry.value;
}

/**
 * Compare a target's resolved config against a baseline and report drift.
 *
 * @param {object} baseline - resolved snapshot from resolveTargetConfig
 * @param {object} target - resolved snapshot from resolveTargetConfig
 * @param {object} [options]
 * @param {string} [options.targetName] - label used in the report
 * @returns {{target: string, missing: string[], extra: string[], mismatched: object[], hasDrift: boolean}}
 */
function diffTargetConfig(baseline, target, options = {}) {
  const baseEntries = (baseline && baseline.entries) || {};
  const targetEntries = (target && target.entries) || {};
  const targetName = options.targetName || 'target';

  const baseKeys = new Set(Object.keys(baseEntries));
  const targetKeys = new Set(Object.keys(targetEntries));

  const missing = [];
  const extra = [];
  const mismatched = [];

  for (const key of Array.from(baseKeys).sort()) {
    if (!targetKeys.has(key)) {
      missing.push(key);
      continue;
    }
    const baseEntry = baseEntries[key];
    const targetEntry = targetEntries[key];

    if (Boolean(baseEntry.present) !== Boolean(targetEntry.present)) {
      mismatched.push({
        key,
        baseline: describeEntry(baseEntry),
        target: describeEntry(targetEntry),
        secret: Boolean(baseEntry.secret || targetEntry.secret),
      });
      continue;
    }

    if (!baseEntry.present && !targetEntry.present) continue;

    const baseComparable = baseEntry.secret ? baseEntry.hash : baseEntry.value;
    const targetComparable = targetEntry.secret ? targetEntry.hash : targetEntry.value;

    if (baseComparable !== targetComparable) {
      mismatched.push({
        key,
        baseline: describeEntry(baseEntry),
        target: describeEntry(targetEntry),
        secret: Boolean(baseEntry.secret || targetEntry.secret),
      });
    }
  }

  for (const key of Array.from(targetKeys).sort()) {
    if (!baseKeys.has(key)) {
      extra.push(key);
    }
  }

  return {
    target: targetName,
    missing,
    extra,
    mismatched,
    hasDrift: missing.length > 0 || extra.length > 0 || mismatched.length > 0,
  };
}

/**
 * Detect configuration drift across deploy targets.
 *
 * @param {object} targets - map of target name -> raw env object
 * @param {object} [options]
 * @param {string} [options.baseline] - name of the baseline target (defaults to first key)
 * @param {string} [options.salt] - salt used when hashing secret values
 * @returns {{baseline: string, reports: object[], hasDrift: boolean}}
 */
function detectConfigDrift(targets = {}, options = {}) {
  const names = Object.keys(targets || {});
  if (names.length === 0) {
    return { baseline: null, reports: [], hasDrift: false };
  }

  const baselineName = options.baseline && targets[options.baseline] !== undefined ? options.baseline : names[0];
  const salt = options.salt || '';
  const resolved = {};
  for (const name of names) {
    resolved[name] = resolveTargetConfig(targets[name], { salt });
  }

  const reports = [];
  for (const name of names) {
    if (name === baselineName) continue;
    reports.push(diffTargetConfig(resolved[baselineName], resolved[name], { targetName: name }));
  }

  return {
    baseline: baselineName,
    reports,
    hasDrift: reports.some((report) => report.hasDrift),
  };
}

/**
 * Format a drift report into human-readable, redacted lines.
 */
function formatDriftReport(result) {
  const lines = [];
  if (!result || !result.baseline) {
    return ['No deploy targets provided for drift detection.'];
  }
  if (!result.hasDrift) {
    return [`No configuration drift detected against baseline "${result.baseline}".`];
  }
  for (const report of result.reports) {
    if (!report.hasDrift) continue;
    lines.push(`Drift detected for target "${report.target}" (baseline "${result.baseline}"):`);
    for (const key of report.missing) {
      lines.push(`  - missing: ${key}`);
    }
    for (const key of report.extra) {
      lines.push(`  + extra: ${key}`);
    }
    for (const mismatch of report.mismatched) {
      lines.push(
        `  ~ mismatched: ${mismatch.key} (baseline=${mismatch.baseline}, target=${mismatch.target})`
      );
    }
  }
  return lines;
}

module.exports = {
  REQUIRED_VARS,
  checkEnv,
  checkDeploymentEnv,
  checkLogRetention,
  checkToolVersions,
  checkNotProduction,
  resolveTargetConfig,
  diffTargetConfig,
  detectConfigDrift,
  formatDriftReport,
  isSecretKey,
  REQUIRED_VARS,
  REDIS_DEPENDENT_FLAGS,
  MIN_NODE_MAJOR,
  MIN_POSTGRES_MAJOR,
  MIN_REDIS_MAJOR,
  MIN_DOCKER_MAJOR,
  PRODUCTION_DB_PATTERNS,
  SECRET_KEY_PATTERNS,
};
