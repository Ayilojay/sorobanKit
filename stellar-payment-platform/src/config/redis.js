const IORedis = require('ioredis');

const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';

// Bounded retry/backoff defaults. These keep reconnection attempts predictable
// during fault-injection tests (disconnect, slow response, reconnection) while
// still allowing BullMQ workers to block on commands.
const DEFAULT_RETRY_STRATEGY = (times) => Math.min(times * 100, 2000);
const DEFAULT_MAX_RETRIES_PER_REQUEST = null;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_ENABLE_OFFLINE_QUEUE = true;

const parseBoolean = (value, fallback) => {
  if (value === undefined || value === null) return fallback;
  return String(value).toLowerCase() === 'true';
};

const parseInteger = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const buildRedisOptions = (overrides = {}) => {
  return {
    // BullMQ workers require blocking Redis commands to wait indefinitely.
    maxRetriesPerRequest: parseInteger(
      process.env.REDIS_MAX_RETRIES_PER_REQUEST,
      DEFAULT_MAX_RETRIES_PER_REQUEST
    ),
    retryStrategy: DEFAULT_RETRY_STRATEGY,
    connectTimeout: parseInteger(
      process.env.REDIS_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS
    ),
    commandTimeout: parseInteger(
      process.env.REDIS_COMMAND_TIMEOUT_MS,
      DEFAULT_COMMAND_TIMEOUT_MS
    ),
    enableOfflineQueue: parseBoolean(
      process.env.REDIS_ENABLE_OFFLINE_QUEUE,
      DEFAULT_ENABLE_OFFLINE_QUEUE
    ),
    // Do not let a single connection attempt hang forever in tests.
    enableReadyCheck: true,
    lazyConnect: false,
    ...overrides,
  };
};

const attachConnectionHandlers = (client, { logger = console } = {}) => {
  if (!client || typeof client.on !== 'function') return client;

  client.on('error', (err) => {
    // Swallow connection errors so an outage does not crash the process; the
    // retry strategy handles reconnection. Tests can assert on this behavior.
    if (logger && typeof logger.warn === 'function') {
      logger.warn('[redis] connection error', err && err.message);
    }
  });

  client.on('reconnecting', (delay) => {
    if (logger && typeof logger.info === 'function') {
      logger.info(`[redis] reconnecting in ${delay}ms`);
    }
  });

  client.on('ready', () => {
    if (logger && typeof logger.info === 'function') {
      logger.info('[redis] connection ready');
    }
  });

  return client;
};

const createRedisConnection = (overrides = {}) => {
  const url = overrides.url || process.env.REDIS_URL || DEFAULT_REDIS_URL;
  const { url: _ignoredUrl, logger, ...rest } = overrides;
  const client = new IORedis(url, buildRedisOptions(rest));
  return attachConnectionHandlers(client, { logger });
};

/**
 * Gracefully close an ioredis client.
 *
 * Uses QUIT so pending commands are flushed before the socket closes, falling
 * back to a hard disconnect if QUIT fails. Safe to call multiple times and with
 * already-closed or missing clients, so the shutdown coordinator can invoke it
 * idempotently.
 *
 * @param {import('ioredis').Redis|null|undefined} connection
 * @returns {Promise<void>}
 */
const closeRedisConnection = async (connection) => {
  if (!connection) {
    return;
  }

  // ioredis exposes status: 'wait' | 'connecting' | 'connect' | 'ready' |
  // 'close' | 'reconnecting' | 'end'. 'end' means the client is fully closed.
  if (connection.status === 'end') {
    return;
  }

  try {
    await connection.quit();
  } catch (error) {
    // QUIT can fail if the connection is already broken; ensure the socket is
    // torn down so we do not leak handles during shutdown.
    try {
      connection.disconnect();
    } catch (_disconnectError) {
      // Ignore: the client is already unusable.
    }
  }
};

// ---------------------------------------------------------------------------
// Per-destination webhook delivery concurrency helpers
// ---------------------------------------------------------------------------
//
// Webhook deliveries are processed by potentially many worker instances, so
// in-flight counts must live in Redis rather than in process memory. Each
// in-flight delivery is represented by a lease key with a bounded TTL; if a
// worker crashes without releasing its lease, the key expires and the slot is
// reclaimed automatically. Counts are derived from the lease keys themselves
// (no separate counter) so there is a single source of truth and no drift.
//
// When Redis is unavailable the helpers degrade gracefully: callers receive a
// "degraded" result and can fall back to local limiting instead of failing the
// delivery outright.

const DEFAULT_CONCURRENCY_LEASE_TTL_MS = 60000;
const DEFAULT_CONCURRENCY_KEY_PREFIX = 'webhook:concurrency';

const concurrencyKeyPrefix = () =>
  process.env.WEBHOOK_CONCURRENCY_KEY_PREFIX || DEFAULT_CONCURRENCY_KEY_PREFIX;

const concurrencyLeaseTtlMs = () =>
  Math.max(
    1000,
    parseInteger(
      process.env.WEBHOOK_CONCURRENCY_LEASE_TTL_MS,
      DEFAULT_CONCURRENCY_LEASE_TTL_MS
    )
  );

const destinationLeasePattern = (destinationId) =>
  `${concurrencyKeyPrefix()}:${destinationId}:*`;

const destinationLeaseKey = (destinationId, leaseId) =>
  `${concurrencyKeyPrefix()}:${destinationId}:${leaseId}`;

// Atomically count live leases for a destination and, if below the limit,
// create a new lease. Returns 1 when the lease was acquired, 0 when the limit
// is reached. Expired leases are ignored by Redis automatically.
const ACQUIRE_LEASE_SCRIPT = `
local pattern = ARGV[1]
local leaseKey = ARGV[2]
local limit = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local keys = redis.call('KEYS', pattern)
local count = 0
for _, k in ipairs(keys) do
  if k ~= leaseKey then
    count = count + 1
  end
end
if count >= limit then
  return 0
end
redis.call('SET', leaseKey, '1', 'PX', ttl)
return 1
`;

// Refresh the TTL of an existing lease. Returns 1 if the lease still exists.
const REFRESH_LEASE_SCRIPT = `
local leaseKey = ARGV[1]
local ttl = tonumber(ARGV[2])
if redis.call('EXISTS', leaseKey) == 1 then
  redis.call('PEXPIRE', leaseKey, ttl)
  return 1
end
return 0
`;

const isRedisUsable = (client) =>
  Boolean(client) &&
  typeof client.eval === 'function' &&
  (client.status === undefined || client.status === 'ready');

/**
 * Attempt to acquire a concurrency lease for a destination.
 *
 * @param {import('ioredis').Redis|null|undefined} client
 * @param {string} destinationId
 * @param {string} leaseId Unique id for this delivery attempt.
 * @param {number} limit Maximum concurrent deliveries for the destination.
 * @param {{ ttlMs?: number }} [options]
 * @returns {Promise<{ acquired: boolean, degraded: boolean }>}
 */
const acquireDestinationLease = async (
  client,
  destinationId,
  leaseId,
  limit,
  options = {}
) => {
  if (!destinationId || !leaseId || !Number.isFinite(limit) || limit < 1) {
    return { acquired: false, degraded: false };
  }
  if (!isRedisUsable(client)) {
    return { acquired: false, degraded: true };
  }
  const ttl = Math.max(1000, options.ttlMs || concurrencyLeaseTtlMs());
  try {
    const result = await client.eval(
      ACQUIRE_LEASE_SCRIPT,
      0,
      destinationLeasePattern(destinationId),
      destinationLeaseKey(destinationId, leaseId),
      String(Math.floor(limit)),
      String(ttl)
    );
    return { acquired: Number(result) === 1, degraded: false };
  } catch (err) {
    return { acquired: false, degraded: true };
  }
};

/**
 * Refresh the TTL of a held lease so long-running deliveries keep their slot.
 *
 * @returns {Promise<{ refreshed: boolean, degraded: boolean }>}
 */
const refreshDestinationLease = async (
  client,
  destinationId,
  leaseId,
  options = {}
) => {
  if (!destinationId || !leaseId) {
    return { refreshed: false, degraded: false };
  }
  if (!isRedisUsable(client)) {
    return { refreshed: false, degraded: true };
  }
  const ttl = Math.max(1000, options.ttlMs || concurrencyLeaseTtlMs());
  try {
    const result = await client.eval(
      REFRESH_LEASE_SCRIPT,
      0,
      destinationLeaseKey(destinationId, leaseId),
      String(ttl)
    );
    return { refreshed: Number(result) === 1, degraded: false };
  } catch (err) {
    return { refreshed: false, degraded: true };
  }
};

/**
 * Release a held lease. Safe to call multiple times (idempotent).
 *
 * @returns {Promise<{ released: boolean, degraded: boolean }>}
 */
const releaseDestinationLease = async (client, destinationId, leaseId) => {
  if (!destinationId || !leaseId) {
    return { released: false, degraded: false };
  }
  if (!isRedisUsable(client)) {
    return { released: false, degraded: true };
  }
  try {
    const removed = await client.del(destinationLeaseKey(destinationId, leaseId));
    return { released: Number(removed) > 0, degraded: false };
  } catch (err) {
    return { released: false, degraded: true };
  }
};

/**
 * Count currently in-flight deliveries for a destination.
 *
 * @returns {Promise<{ count: number|null, degraded: boolean }>}
 */
const getDestinationInFlightCount = async (client, destinationId) => {
  if (!destinationId) {
    return { count: 0, degraded: false };
  }
  if (!isRedisUsable(client)) {
    return { count: null, degraded: true };
  }
  try {
    const keys = await client.keys(destinationLeasePattern(destinationId));
    return { count: Array.isArray(keys) ? keys.length : 0, degraded: false };
  } catch (err) {
    return { count: null, degraded: true };
  }
};

module.exports = {
  createRedisConnection,
  closeRedisConnection,
  buildRedisOptions,
  attachConnectionHandlers,
  acquireDestinationLease,
  refreshDestinationLease,
  releaseDestinationLease,
  getDestinationInFlightCount,
  DEFAULT_REDIS_URL,
  DEFAULT_RETRY_STRATEGY,
  DEFAULT_MAX_RETRIES_PER_REQUEST,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_ENABLE_OFFLINE_QUEUE,
  DEFAULT_CONCURRENCY_LEASE_TTL_MS,
  DEFAULT_CONCURRENCY_KEY_PREFIX,
};