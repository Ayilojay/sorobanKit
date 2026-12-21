'use strict';

/**
 * Startup environment validation.
 *
 * Fails fast on missing required configuration and warns about optional
 * configuration that enables Redis-backed features.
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

module.exports = {
  REQUIRED_VARS,
  checkEnv,
  checkDeploymentEnv,
  checkLogRetention,
  checkToolVersions,
  checkNotProduction,
  validateEnv,
};
