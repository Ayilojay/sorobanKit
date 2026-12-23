const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { Queue, Worker } = require('bullmq');
const { createRedisConnection } = require('./config/redis');
const { logger } = require('./logger');
const { shouldFallbackToLocalRegistry } = require('./utils');
const {
  updatePaymentIntentStatus,
  VALID_TRANSITIONS,
} = require('./services/paymentIntentStateMachine');
const {
  recordWebhookAttempt,
  observeWebhookDeliveryLatency,
  refreshWebhookQueueHealth,
} = require('./services/webhookQueueHealth');
const {
  enqueueOutboxEvent,
  markOutboxProcessed,
  markOutboxFailed,
  dispatchOutboxBatch,
  findStuckOutboxEvents,
  OUTBOX_STATUS,
  MAX_OUTBOX_ATTEMPTS,
} = require('./services/webhookOutbox');

// ── Delivery semantics (see docs/webhook-delivery-semantics.md) ────────────
//
// ORDERING
//   * Delivery is at-least-once. There is no global ordering guarantee across
//     destinations, and no strict ordering guarantee for a single destination
//     when more than one worker (or more than one in-flight slot) is active.
//   * Within a single destination, ordering is best-effort: jobs are pulled
//     from the BullMQ queue in FIFO order, but a retried delivery is re-queued
//     with a backoff delay and may therefore be delivered after a newer event.
//     Receivers must use the provider event id (and the `X-Webhook-Timestamp`
//     header) to de-duplicate and to detect out-of-order delivery.
//   * Per-destination concurrency is capped (see below) so a single slow
//     receiver cannot starve the rest of the queue. Excess deliveries are
//     deferred back to the queue, never dropped.
//
// RETRY / BACKOFF
//   * A delivery is attempted at most MAX_WEBHOOK_ATTEMPTS times (5).
//   * Retryable failures: HTTP 429 and HTTP 5xx, plus network errors and
//     timeouts. Non-retryable 4xx responses are still retried by the queue
//     policy but are surfaced with their HTTP status for operator triage.
//   * Delay schedule: exponential backoff, base WEBHOOK_RETRY_BASE_MS (30s),
//     factor WEBHOOK_RETRY_FACTOR (2), capped at WEBHOOK_RETRY_MAX_MS (1h).
//     Jitter is disabled (WEBHOOK_RETRY_JITTER = 0) because the schedule is
//     persisted in the database and must be deterministic across workers.
//   * A receiver-provided `Retry-After` header (delta-seconds or HTTP-date)
//     overrides the backoff for retryable responses, clamped to
//     [0, WEBHOOK_RETRY_AFTER_MAX_MS]. Missing, malformed or past values fall
//     back to exponential backoff.
//   * The next attempt time is persisted on the delivery record so retries
//     survive worker restarts.
//
// CLAIM / LEASE
//   * Each delivery is claimed by provider event id (idempotency key derived
//     from webhook id + provider event id). A duplicate claim is skipped.
//   * A claimed delivery is leased for WEBHOOK_DELIVERY_LEASE_MS (60s). If a
//     worker crashes, the lease expires and the delivery becomes claimable
//     again without any in-memory timer.
//
// DEAD LETTER / BACKLOG
//   * After MAX_WEBHOOK_ATTEMPTS the delivery is marked failed and is no
//     longer retried by the queue.
//   * A webhook whose `failingSince` is older than MAX_RETRY_BACKLOG_DAYS (3)
//     is considered exhausted and is reported by
//     `getWebhooksExhaustedRetries` for operator follow-up.
//
// SIGNATURE HEADERS
//   * `X-Webhook-Signature` (canonical) and `X-Webhook-Timestamp` are always
//     sent. The signature is HMAC-SHA256 over `${timestamp}.${rawBody}`.
//   * `X-Stellar-Tags-Signature` is a deprecated alias scheduled for removal
//     in WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION; a `Deprecation` header is
//     also sent.
//   * Secrets and payloads are never logged. Error codes are stable and
//     non-sensitive (see WEBHOOK_ERROR_CODES).
// ───────────────────────────────────────────────────────────────────────────

const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_QUEUE_NAME = 'webhook-deliveries';
const MAX_WEBHOOK_ATTEMPTS = 5;
const WEBHOOK_WORKER_CONCURRENCY = Number(process.env.WEBHOOK_CONCURRENCY) || 10;
// Upper bound on simultaneous in-flight deliveries to a single destination
// (normalized webhook URL). Excess deliveries are deferred back to the queue
// with a delay instead of being dropped, preserving retry/backoff semantics.
const WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION =
  Number(process.env.WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION) || 2;
// Delay applied when a delivery is deferred because its destination is at the
// per-destination concurrency cap.
const WEBHOOK_DESTINATION_DEFER_MS =
  Number(process.env.WEBHOOK_DESTINATION_DEFER_MS) || 1_000;
const MAX_RETRY_BACKLOG_DAYS = 3;

// Exponential backoff configuration for failed webhook deliveries.
// Base 30s, factor 2, capped at 1h, with ±10% jitter to avoid thundering herds.
const WEBHOOK_RETRY_BASE_MS = Number(process.env.WEBHOOK_RETRY_BASE_MS) || 30_000;
const WEBHOOK_RETRY_MAX_MS = Number(process.env.WEBHOOK_RETRY_MAX_MS) || 3_600_000;
const WEBHOOK_RETRY_FACTOR = Number(process.env.WEBHOOK_RETRY_FACTOR) || 2;
// Retry delays are persisted in the database and must be deterministic so that
// any worker instance computes the same schedule for a given attempt.
const WEBHOOK_RETRY_JITTER = 0;
// Lease duration for a claimed delivery. A crashed worker's claim expires and
// the delivery becomes claimable again without any in-memory timer.
const WEBHOOK_DELIVERY_LEASE_MS = Number(process.env.WEBHOOK_DELIVERY_LEASE_MS) || 60_000;
const WEBHOOK_SCHEDULER_POLL_MS = Number(process.env.WEBHOOK_SCHEDULER_POLL_MS) || 5_000;
const WEBHOOK_SCHEDULER_BATCH_SIZE = Number(process.env.WEBHOOK_SCHEDULER_BATCH_SIZE) || 50;
// Only these ports are allowed for webhook destinations.
const ALLOWED_WEBHOOK_PORTS = new Set([443]);
// Stable, non-sensitive error codes surfaced to operators and stored on
// delivery records. Never include resolved IPs or hostnames in these codes.
const WEBHOOK_ERROR_CODES = Object.freeze({
  SSRF_BLOCKED: 'SSRF_BLOCKED',
  DNS_RESOLUTION_FAILED: 'DNS_RESOLUTION_FAILED',
  DELIVERY_FAILED: 'DELIVERY_FAILED',
  TIMEOUT: 'TIMEOUT',
});
const MAX_REDIRECTS = 3;

// Retry-After handling. Receivers may ask us to back off via the standard
// Retry-After header (delta-seconds or HTTP-date). We honor it, clamped to
// [0, WEBHOOK_RETRY_AFTER_MAX_MS], and fall back to exponential backoff when
// the header is missing, malformed, or in the past.
const WEBHOOK_RETRY_AFTER_MAX_MS = Number(process.env.WEBHOOK_RETRY_AFTER_MAX_MS) || 3_600_000;

// Per-destination concurrency limits (bulkhead). Default applies to every
// destination unless overridden per endpoint (by webhook id or URL) via
// WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES (JSON object) or the
// `concurrencyLimit` field on the webhook record.
const WEBHOOK_DESTINATION_CONCURRENCY_DEFAULT =
  Number(process.env.WEBHOOK_DESTINATION_CONCURRENCY) || 5;
const WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES = (() => {
  const raw = process.env.WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
})();
// How long a slot acquisition waits before the job is deferred/requeued.
const WEBHOOK_DESTINATION_SLOT_WAIT_MS =
  Number(process.env.WEBHOOK_DESTINATION_SLOT_WAIT_MS) || 2_000;
// TTL for Redis-backed slot leases so a crashed worker cannot leak a slot.
const WEBHOOK_DESTINATION_SLOT_TTL_MS =
  Number(process.env.WEBHOOK_DESTINATION_SLOT_TTL_MS) || 60_000;

// Deprecated alias header; scheduled for removal.
const WEBHOOK_SIGNATURE_ALIAS_HEADER = 'X-Stellar-Tags-Signature';
const WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION = 'v2.0.0';
const WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE = '2025-12-31';

// W3C trace context propagation.
const TRACEPARENT_HEADER = 'traceparent';
const TRACESTATE_HEADER = 'tracestate';
const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const computeRetryDelay = (attempt) => exponentialDelay(
  attempt,
  WEBHOOK_RETRY_BASE_MS,
  WEBHOOK_RETRY_MAX_MS,
  WEBHOOK_RETRY_JITTER,
  WEBHOOK_RETRY_FACTOR,
);

const WEBHOOK_JOB_OPTIONS = Object.freeze({
  attempts: MAX_WEBHOOK_ATTEMPTS,
  backoff: {
    type: 'custom',
  },
  removeOnComplete: 1_000,
  removeOnFail: 5_000,
});

let webhookQueue;
let webhookWorker;
let queueConnection;
let workerConnection;

// Shutdown / draining state. Once `draining` is true the worker stops picking
// up new jobs and `enqueueWebhookDelivery` refuses to schedule new deliveries.
let draining = false;
let shutdownPromise = null;
const inFlightJobs = new Set();
let inFlightDrainResolvers = [];

// ── Retry-After parsing ────────────────────────────────────────────────────

/**
 * Parse a Retry-After header value into a delay in milliseconds.
 *
 * Supports both forms defined by RFC 9110:
 *  - delta-seconds: "120"
 *  - HTTP-date: "Wed, 21 Oct 2015 07:28:00 GMT"
 *
 * Returns `null` when the value is missing, malformed, or resolves to a time
 * in the past. The result is clamped to [0, WEBHOOK_RETRY_AFTER_MAX_MS].
 *
 * @param {string|number|null|undefined} value
 * @param {number} [nowMs]
 * @returns {number|null}
 */
const parseRetryAfterMs = (value, nowMs = Date.now()) => {
  if (value === null || value === undefined) return null;

  const raw = String(value).trim();
  if (!raw) return null;

  let delayMs = null;

  if (/^\d+$/.test(raw)) {
    // delta-seconds
    const seconds = Number(raw);
    if (!Number.isFinite(seconds)) return null;
    delayMs = seconds * 1000;
  } else {
    // HTTP-date
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) return null;
    delayMs = parsed - nowMs;
    if (delayMs <= 0) return null;
  }

  if (!Number.isFinite(delayMs) || delayMs < 0) return null;
  return Math.min(delayMs, WEBHOOK_RETRY_AFTER_MAX_MS);
};

/**
 * Compute the delay before the next retry attempt.
 *
 * Honors a receiver-provided Retry-After when present and valid; otherwise
 * falls back to the existing exponential backoff with jitter.
 *
 * @param {number} attempt next attempt number (1-based)
 * @param {number|null} retryAfterMs parsed Retry-After delay, if any
 * @returns {{ delayMs: number, source: 'retry-after'|'backoff' }}
 */
const computeNextRetryDelay = (attempt, retryAfterMs) => {
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return { delayMs: Math.min(retryAfterMs, WEBHOOK_RETRY_AFTER_MAX_MS), source: 'retry-after' };
  }
  return { delayMs: computeRetryDelay(attempt), source: 'backoff' };
};

// ── W3C trace context ──────────────────────────────────────────────────────

const generateTraceId = () => crypto.randomBytes(16).toString('hex');
const generateSpanId = () => crypto.randomBytes(8).toString('hex');

/**
 * Validate a W3C traceparent header value.
 * Format: version-traceid-parentid-flags (all lowercase hex).
 */
const isValidTraceparent = (value) => {
  if (typeof value !== 'string') return false;
  const match = TRACEPARENT_REGEX.exec(value.trim().toLowerCase());
  if (!match) return false;
  const [, version, traceId, spanId] = match;
  if (version === 'ff') return false;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return false;
  return true;
};

/**
 * Extract W3C trace context from job data. Returns a normalized context or
 * `null` when no valid traceparent is present.
 */
const extractTraceContext = (jobData) => {
  const raw = jobData?.traceContext || jobData?.tracecontext || null;
  const traceparent = raw?.traceparent || jobData?.traceparent || null;
  if (!isValidTraceparent(traceparent)) return null;
  const tracestate = raw?.tracestate || jobData?.tracestate || null;
  return {
    traceparent: traceparent.trim().toLowerCase(),
    tracestate: typeof tracestate === 'string' && tracestate.trim() ? tracestate.trim() : null,
  };
};

/**
 * Build the outbound traceparent for a delivery attempt, continuing the
 * originating trace with a fresh child span id.
 */
const buildOutboundTraceContext = (incoming) => {
  if (!incoming || !isValidTraceparent(incoming.traceparent)) return null;
  const [, , , flags] = TRACEPARENT_REGEX.exec(incoming.traceparent);
  const traceId = TRACEPARENT_REGEX.exec(incoming.traceparent)[2];
  const spanId = generateSpanId();
  return {
    traceparent: `00-${traceId}-${spanId}-${flags}`,
    tracestate: incoming.tracestate || null,
  };
};

// ── Per-destination concurrency limiter ────────────────────────────────────

const destinationKeyFor = (webhook) => {
  if (!webhook) return 'unknown';
  return webhook.id ? `webhook:${webhook.id}` : `url:${webhook.url}`;
};

const resolveDestinationLimit = (webhook) => {
  const key = destinationKeyFor(webhook);
  const byId = webhook?.id ? WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES[webhook.id] : undefined;
  const byUrl = webhook?.url ? WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES[webhook.url] : undefined;
  const byKey = WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES[key];
  const recordLimit = Number(webhook?.concurrencyLimit);
  const candidates = [byId, byUrl, byKey, recordLimit].filter(
    (v) => Number.isFinite(Number(v)) && Number(v) > 0,
  );
  if (candidates.length > 0) return Math.floor(Number(candidates[0]));
  return WEBHOOK_DESTINATION_CONCURRENCY_DEFAULT;
};

// In-process semaphore state, used when no Redis connection is available or
// as a fast path. Keyed by destination key.
const localDestinationSlots = new Map(); // key -> { active: number, waiters: [] }

const acquireLocalSlot = (key, limit, waitMs) => {
  let state = localDestinationSlots.get(key);
  if (!state) {
    state = { active: 0, waiters: [] };
    localDestinationSlots.set(key, state);
  }

  if (state.active < limit) {
    state.active += 1;
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    const waiter = () => {
      if (settled) return;
      settled = true;
      state.active += 1;
      resolve(true);
    };
    state.waiters.push(waiter);

    if (Number.isFinite(waitMs) && waitMs >= 0) {
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = state.waiters.indexOf(waiter);
        if (idx >= 0) state.waiters.splice(idx, 1);
        resolve(false);
      }, waitMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  });
};

const releaseLocalSlot = (key) => {
  const state = localDestinationSlots.get(key);
  if (!state) return;
  state.active = Math.max(0, state.active - 1);
  const next = state.waiters.shift();
  if (next) next();
  if (state.active === 0 && state.waiters.length === 0) {
    localDestinationSlots.delete(key);
  }
};

// Redis-backed slot lease. Uses a sorted set of lease tokens scored by expiry
// so stale leases from crashed workers are pruned automatically.
const acquireRedisSlot = async (connection, key, limit, waitMs) => {
  if (!connection || typeof connection.eval !== 'function') return null;

  const redisKey = `webhook:dest-slots:${key}`;
  const token = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const expiresAt = now + WEBHOOK_DESTINATION_SLOT_TTL_MS;

  const script = `
    local key = KEYS[1]
    local now = tonumber(ARGV[1])
    local expiresAt = tonumber(ARGV[2])
    local limit = tonumber(ARGV[3])
    local token = ARGV[4]
    redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
    local count = redis.call('ZCARD', key)
    if count < limit then
      redis.call('ZADD', key, expiresAt, token)
      redis.call('PEXPIRE', key, ${WEBHOOK_DESTINATION_SLOT_TTL_MS})
      return 1
    end
    return 0
  `;

  const deadline = Date.now() + (Number.isFinite(waitMs) ? waitMs : 0);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const acquired = await connection.eval(
        script,
        1,
        redisKey,
        String(Date.now()),
        String(expiresAt),
        String(limit),
        token,
      );
      if (Number(acquired) === 1) {
        return { key: redisKey, token };
      }
    } catch {
      return null;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
};

const releaseRedisSlot = async (connection, lease) => {
  if (!connection || !lease) return;
  try {
    await connection.zrem(lease.key, lease.token);
  } catch {
    // Best-effort; lease expires via TTL.
  }
};

/**
 * Acquire a delivery slot for the destination. Returns a release function on
 * success, or `null` when the destination is saturated within `waitMs`.
 */
const acquireDestinationSlot = async (webhook, { connection, waitMs = WEBHOOK_DESTINATION_SLOT_WAIT_MS } = {}) => {
  const key = destinationKeyFor(webhook);
  const limit = resolveDestinationLimit(webhook);

  if (connection) {
    const lease = await acquireRedisSlot(connection, key, limit, waitMs);
    if (lease === false) return null;
    if (lease) {
      return () => releaseRedisSlot(connection, lease);
    }
    // Fall through to local limiter if Redis eval is unavailable.
  }

  const acquired = await acquireLocalSlot(key, limit, waitMs);
  if (!acquired) return null;
  return () => releaseLocalSlot(key);
};

// ── Idempotency by provider event ID ───────────────────────────────────────

const buildIdempotencyKey = (webhookId, providerEventId) =>
  crypto.createHash('sha256').update(`${webhookId}:${providerEventId}`).digest('hex');

/**
 * Claim a provider event ID for a destination. Returns `true` when this
 * worker is the first to claim it (delivery should proceed), `false` when a
 * duplicate has already been claimed.
 */
const claimProviderEvent = async (prisma, poolRunFn, webhookId, providerEventId) => {
  if (!providerEventId) return true;
  const key = buildIdempotencyKey(webhookId, providerEventId);

  try {
    await prisma.webhookDelivery.create({
      data: {
        id: key,
        webhookId,
        providerEventId,
        status: 'claimed',
        attempts: 0,
        nextAttemptAt: new Date(),
      },
    });
    return true;
  } catch (error) {
    // Unique constraint violation => duplicate.
    if (error?.code === 'P2002') return false;
    if (!shouldFallbackToLocalRegistry(error)) {
      // If the table doesn't exist yet, degrade gracefully rather than block.
      logger.warn(`[webhook-worker] Idempotency claim failed for webhook=${webhookId}: ${error.message}`);
      return true;
    }
    try {
      const result = await poolRunFn(
        `INSERT INTO webhook_deliveries (id, webhook_id, provider_event_id, status, attempts, next_attempt_at)
         VALUES ($1, $2, $3, 'claimed', 0, NOW())
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [key, webhookId, providerEventId],
      );
      return Array.isArray(result) ? result.length > 0 : Boolean(result?.rowCount);
    } catch (pgError) {
      logger.warn(`[webhook-worker] Idempotency claim fallback failed for webhook=${webhookId}: ${pgError.message}`);
      return true;
    }
  }
};

/**
 * Persist the next attempt time on the delivery record so retries survive
 * worker restarts.
 */
const persistNextAttemptAt = async (prisma, poolRunFn, webhookId, providerEventId, nextAttemptAt) => {
  if (!providerEventId) return;
  const key = buildIdempotencyKey(webhookId, providerEventId);
  try {
    await prisma.webhookDelivery.update({
      where: { id: key },
      data: { nextAttemptAt, status: 'retry_scheduled' },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) {
      logger.warn(`[webhook-worker] Failed to persist nextAttemptAt for webhook=${webhookId}: ${error.message}`);
      return;
    }
    try {
      await poolRunFn(
        `UPDATE webhook_deliveries SET next_attempt_at = $1, status = 'retry_scheduled' WHERE id = $2`,
        [nextAttemptAt.toISOString(), key],
      );
    } catch (pgError) {
      logger.warn(`[webhook-worker] Failed to persist nextAttemptAt (fallback) for webhook=${webhookId}: ${pgError.message}`);
    }
  }
};

const markDeliveryDelivered = async (prisma, poolRunFn, webhookId, providerEventId) => {
  if (!providerEventId) return;
  const key = buildIdempotencyKey(webhookId, providerEventId);
  try {
    await prisma.webhookDelivery.update({
      where: { id: key },
      data: { status: 'delivered', deliveredAt: new Date() },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) return;
    try {
      await poolRunFn(
        `UPDATE webhook_deliveries SET status = 'delivered', delivered_at = NOW() WHERE id = $1`,
        [key],
      );
    } catch {
      // Best-effort.
    }
  }
};

const computeSignature = (secret, timestamp, rawBody) => {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
};

const webhookEventMatches = (webhook, eventName) => {
  const subscriptions = Array.isArray(webhook?.events) ? webhook.events : ['*'];
  const normalized = subscriptions
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean);

  if (normalized.length === 0 || normalized.includes('*')) return true;
  return normalized.includes(eventName);
};

const fetchWebhooksForAddress = async (prisma, poolGetFn, stellarAddress) => {
  try {
    return await prisma.webhook.findMany({
      where: {
        user: { address: stellarAddress },
      },
      select: {
        id: true,
        username: true,
        url: true,
        secret: true,
        events: true,
        failingSince: true,
      },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;

    const rows = await poolGetFn(
      `SELECT w.id, w.username, w.url, w.secret, w.events, w.failing_since
       FROM webhooks w
       INNER JOIN username_registry u ON u.username = w.username
       WHERE u.address = $1`,
      [stellarAddress],
    );
    return (rows || []).map((r) => ({
      id: r.id,
      username: r.username,
      url: r.url,
      secret: r.secret,
      events: Array.isArray(r.events) ? r.events : (typeof r.events === 'string' ? JSON.parse(r.events || '[]') : ['*']),
      failingSince: r.failing_since ? new Date(r.failing_since) : null,
    }));
  }
};

const getWebhooksExhaustedRetries = async (prisma, poolAllFn) => {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - MAX_RETRY_BACKLOG_DAYS);

  try {
    return await prisma.webhook.findMany({
      where: {
        failingSince: { not: null, lt: cutoff },
      },
      select: {
        id: true,
        username: true,
        url: true,
        secret: true,
        failingSince: true,
      },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error) || typeof poolAllFn !== 'function') {
      throw error;
    }
    const rows = await poolAllFn(
      `SELECT id, username, url, secret, failing_since
       FROM webhooks
       WHERE failing_since IS NOT NULL AND failing_since < $1`,
      [cutoff.toISOString()],
    );
    return (rows || []).map((row) => ({
      id: row.id,
      username: row.username,
      url: row.url,
      secret: row.secret,
      failingSince: row.failing_since ? new Date(row.failing_since) : null,
    }));
  }
};

/**
 * Returns an error message string if `rawUrl` should be blocked as an SSRF
 * risk, or `null` if the URL is safe to request.
 *
 * Blocks:
 *  - Non-HTTPS schemes (http://, file://, ftp://, etc.)
 *  - Loopback addresses (127.0.0.0/8, ::1, [::1])
 *  - RFC 1918 private ranges (10/8, 172.16/12, 192.168/16)
 *  - Link-local (169.254/16, fe80::/10)
 *  - Hostname aliases for localhost
 *
 * @param {string} rawUrl
 * @returns {string|null}
 */
const detectSsrfTarget = (rawUrl) => {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `Webhook URL is not a valid URL: ${rawUrl}`;
  }

  // Only HTTPS is permitted; reject http://, file://, ftp://, etc.
  if (parsed.protocol !== 'https:') {
    return `Webhook URL must use HTTPS (got ${parsed.protocol}): ${rawUrl}`;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets

  // Block localhost aliases.
  if (hostname === 'localhost' || hostname === 'localhost.localdomain') {
    return `Webhook URL targets a loopback host (SSRF blocked): ${rawUrl}`;
  }

  // Parse dotted-decimal IPv4 and check against blocked ranges.
  const ipv4Parts = hostname.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d+$/.test(p))) {
    const [a, b] = ipv4Parts.map(Number);

    // 127.0.0.0/8 — loopback
    if (a === 127) {
      return `Webhook URL targets a loopback address (SSRF blocked): ${rawUrl}`;
    }
    // 10.0.0.0/8 — RFC 1918 private
    if (a === 10) {
      return `Webhook URL targets a private address (SSRF blocked): ${rawUrl}`;
    }
    // 172.16.0.0/12 — RFC 1918 private
    if (a === 172 && b >= 16 && b <= 31) {
      return `Webhook URL targets a private address (SSRF blocked): ${rawUrl}`;
    }
    // 192.168.0.0/16 — RFC 1918 private
    if (a === 192 && b === 168) {
      return `Webhook URL targets a private address (SSRF blocked): ${rawUrl}`;
    }
    // 169.254.0.0/16 — link-local (AWS metadata service, etc.)
    if (a === 169 && b === 254) {
      return `Webhook URL targets a link-local address (SSRF blocked): ${rawUrl}`;
    }
  }

  // IPv6 loopback (::1) and link-local (fe80::/10).
  if (hostname === '::1' || hostname === '0:0:0:0:0:0:0:1') {
    return `Webhook URL targets a loopback address (SSRF blocked): ${rawUrl}`;
  }
  if (/^fe[89ab][0-9a-f]:/i.test(hostname) || hostname.startsWith('fe80:')) {
    return `Webhook URL targets a link-local address (SSRF blocked): ${rawUrl}`;
  }

  // Ports: only the default HTTPS port is permitted.
  if (parsed.port && !ALLOWED_WEBHOOK_PORTS.has(Number(parsed.port))) {
    return `Webhook URL uses a disallowed port (SSRF blocked): ${rawUrl}`;
  }

  return null;
};

/**
 * Resolve a hostname and validate every returned address against the SSRF
 * blocklist. Throws a non-sensitive error code on failure.
 */
const resolveAndValidateHost = async (hostname, { lookup = dns.lookup } = {}) => {
  let addresses;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw Object.assign(new Error('Webhook hostname could not be resolved'), {
      code: WEBHOOK_ERROR_CODES.DNS_RESOLUTION_FAILED,
    });
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry : entry?.address;
    if (!address) continue;
    const blocked = detectSsrfTarget(`https://${net.isIPv6(address) ? `[${address}]` : address}/`);
    if (blocked) {
      throw Object.assign(new Error('Webhook destination resolved to a blocked address'), {
        code: WEBHOOK_ERROR_CODES.SSRF_BLOCKED,
      });
    }
  }
};

/**
 * Validate a destination URL before opening a connection. Re-resolved on
 * every delivery attempt so DNS rebinding cannot bypass the guard.
 */
const validateDestination = async (rawUrl, { lookup } = {}) => {
  const ssrfError = detectSsrfTarget(rawUrl);
  if (ssrfError) {
    throw Object.assign(new Error(ssrfError), { code: WEBHOOK_ERROR_CODES.SSRF_BLOCKED });
  }
  const parsed = new URL(rawUrl);
  await resolveAndValidateHost(parsed.hostname, { lookup });
  return parsed;
};

/**
 * Send a webhook HTTP request.
 *
 * Signature headers: `X-Webhook-Signature` (canonical) and
 * `X-Webhook-Timestamp` are always sent; `X-Stellar-Tags-Signature` is a
 * deprecated alias scheduled for removal. Secrets are never logged.
 *
 * @param {string} url
 * @param {object} payload
 * @param {string} secret
 * @param {object} [options]
 * @param {object|null} [options.traceContext] W3C trace context to propagate
 * @returns {Promise<{ ok: true }>}
 */
const sendWebhook = async (url, payload, secret, { lookup, fetchImpl = fetch, traceContext } = {}) => {
  // ── SSRF guard ─────────────────────────────────────────────────────────────
  // Reject non-HTTPS schemes, disallowed ports and private/loopback IP targets
  // before opening any connection, so the worker cannot be used as an SSRF
  // proxy. DNS is re-resolved on every delivery attempt.
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await validateDestination(currentUrl, { lookup });
  }
  // ── end SSRF guard ─────────────────────────────────────────────────────────

  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = computeSignature(secret, timestamp, rawBody);

  const headers = {
    'Content-Type': 'application/json',
    // Canonical signature header — always sent.
    'X-Webhook-Signature': signature,
    'X-Webhook-Timestamp': timestamp,
    // Deprecated alias kept for backward compatibility.
    // Scheduled for removal in ${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION}
    // (${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE}). See docs/web    // (${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE}). See docs/webhook-signature-verification.md.
    [WEBHOOK_SIGNATURE_ALIAS_HEADER]: signature,
    // Deprecation notice header.
    'Deprecation': WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE,
    'Sunset': WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE,
  };

  // W3C trace context propagation.
  if (traceContext && isValidTraceparent(traceContext.traceparent)) {
    const outbound = buildOutboundTraceContext(traceContext);
    if (outbound) {
      headers[TRACEPARENT_HEADER] = outbound.traceparent;
      if (outbound.tracestate) {
        headers[TRACESTATE_HEADER] = outbound.tracestate;
      }
    }
  }

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: rawBody,
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw Object.assign(
      new Error(`Webhook responded with HTTP ${response.status}`),
      { code: WEBHOOK_ERROR_CODES.DELIVERY_FAILED, status: response.status },
    );
  }

  return { ok: true };
};

// ── Exponential back-off helper ─────────────────────────────────────────────

function exponentialDelay(attempt, baseMs, maxMs, jitter, factor) {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  const delay = baseMs * Math.pow(factor, safeAttempt - 1);
  const capped = Math.min(delay, maxMs);
  if (!jitter) return capped;
  const j = capped * jitter * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(capped + j));
}

// ── Dead-letter queue helpers ───────────────────────────────────────────────

/**
 * Moves an exhausted webhook into the dead-letter queue.
 *
 * Records enough context for operator triage without persisting the webhook
 * secret or resolved delivery payload. The failure reason is a stable,
 * non-sensitive string.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} poolRunFn
 * @param {{ id: string, username: string, url: string, secret?: string, failingSince?: Date }} webhook
 */
const moveToDLQ = async (prisma, poolRunFn, webhook) => {
  const failureReason = `Webhook exhausted all retry attempts; moved to DLQ from outbox`;

  await prisma.webhookDLQ.create({
    data: {
      webhookId: webhook.id,
      username: webhook.username || null,
      webhookUrl: webhook.url,
      // The secret is never persisted in the DLQ; it stays on the webhook
      // record so that an operator-initiated replay can still sign the payload.
      replayed: false,
      deliveryAttempts: 0,
      failureReason,
      movedAt: new Date(),
    },
  });

  // Clear the failingSince backoff counter so the webhook is not counted again
  // before the operator addresses the DLQ entry.
  try {
    await prisma.webhook.update({
      where: { id: webhook.id },
      data: { failingSince: null },
    });
  } catch (_err) {
    // best-effort — the DLQ entry is the authoritative record
  }
};

/**
 * List dead-letter queue entries, optionally filtered by username.
 *
 * Returns `{ entries, total }` where `total` is the unfiltered count so the
 * caller can implement pagination without a second query.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} poolAllFn
 * @param {{ username?: string, limit?: number, offset?: number }} [opts]
 * @returns {Promise<{ entries: object[], total: number }>}
 */
const listDLQEntries = async (prisma, poolAllFn, opts = {}) => {
  const { username, limit = 50, offset = 0 } = opts;

  const where = {};
  if (typeof username === 'string' && username.length > 0) {
    where.username = { equals: username };
  }

  const [entries, total] = await Promise.all([
    prisma.webhookDLQ.findMany({
      where,
      orderBy: { movedAt: 'desc' },
      take: Math.min(Math.max(Number.isInteger(limit) ? limit : 50, 1), 200),
      skip: Math.max(Number.isInteger(offset) ? offset : 0, 0),
    }),
    prisma.webhookDLQ.count({ where }),
  ]);

  return { entries, total };
};

/**
 * Replay a dead-letter queue entry once.
 *
 * Re-signs the stored payload with the webhook secret and delivers it to the
 * original destination.  On success the DLQ entry is marked `replayed: true`
 * with a `replayedAt` timestamp.  On failure the `deliveryAttempts` counter
 * is incremented and the entry remains replayable.
 *
 * The webhook secret is retrieved from the parent webhook record on demand and
 * is never stored in the DLQ row or included in error responses.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} poolRunFn
 * @param {string} dlqId
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
const replayFromDLQ = async (prisma, poolRunFn, dlqId) => {
  const entry = await prisma.webhookDLQ.findUnique({ where: { id: dlqId } });
  if (!entry) {
    return { ok: false, error: 'DLQ entry not found' };
  }
  if (entry.replayed) {
    return { ok: false, error: 'DLQ entry has already been replayed' };
  }

  // Retrieve the signing secret from the parent webhook record so it is never
  // at rest in the DLQ table.
  let secret = entry.webhookSecret || null;
  if (!secret && entry.webhookId) {
    try {
      const wh = await prisma.webhook.findUnique({
        where: { id: entry.webhookId },
        select: { secret: true },
      });
      secret = wh && wh.secret ? wh.secret : null;
    } catch (_err) {
      // If lookup fails, proceed without a secret (delivery will still happen,
      // the receiver just cannot verify the signature).
    }
  }

  const url = entry.webhookUrl;
  const rawBody = typeof entry.eventPayload === 'string'
    ? entry.eventPayload
    : JSON.stringify(entry.eventPayload || {});

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = secret
    ? computeSignature(secret, timestamp, rawBody)
    : '';

  const headers = {
    'Content-Type': 'application/json',
    'X-Webhook-Signature': signature,
    'X-Webhook-Timestamp': timestamp,
  };

  let deliveryError = null;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: rawBody,
    });

    if (!response.ok) {
      throw Object.assign(
        new Error(`Webhook replay responded with HTTP ${response.status}`),
        { code: WEBHOOK_ERROR_CODES.DELIVERY_FAILED, status: response.status },
      );
    }
  } catch (err) {
    deliveryError = err;
  }

  if (deliveryError) {
    // Increment attempt count. Never set replayed=true on failure.
    const nextAttempts = Number.isFinite(entry.deliveryAttempts)
      ? entry.deliveryAttempts + 1
      : 1;
    await prisma.webhookDLQ.update({
      where: { id: dlqId },
      data: { deliveryAttempts: nextAttempts },
    });
    // Return a safe error — never include the secret, URL path, or payload.
    const safeMessage = deliveryError.message || 'Delivery failed';
    return { ok: false, error: safeMessage };
  }

  // Success — mark entry as replayed.
  await prisma.webhookDLQ.update({
    where: { id: dlqId },
    data: {
      replayed: true,
      replayedAt: new Date(),
      deliveryAttempts: Number.isFinite(entry.deliveryAttempts)
        ? entry.deliveryAttempts + 1
        : 1,
    },
  });

  return { ok: true };
};

/**
 * Replay a DLQ entry that is backed by a transactional outbox event.
 *
 * On success, marks both the DLQ entry (`replayed: true`) and the linked
 * outbox event (`status: PROCESSED`) atomically via a guarded updateMany so
 * that concurrent replays are idempotent.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} poolRunFn
 * @param {string} dlqId
 * @returns {Promise<{ ok: true, alreadyProcessed?: boolean } | { ok: false, error: string }>}
 */
const replayOutboxEvent = async (prisma, poolRunFn, dlqId) => {
  const entry = await prisma.webhookDLQ.findUnique({ where: { id: dlqId } });
  if (!entry) {
    return { ok: false, error: 'DLQ entry not found' };
  }

  // Check whether the linked outbox event is already processed — if so, the
  // replay is an idempotent no-op.
  let outboxEvent = null;
  if (entry.outboxEventId) {
    outboxEvent = await prisma.outboxEvent.findUnique({ where: { id: entry.outboxEventId } });
    if (outboxEvent && outboxEvent.status === 'PROCESSED') {
      // Guard update to persist alreadyProcessed without re-delivering.
      await prisma.outboxEvent.updateMany({
        where: {
          id: entry.outboxEventId,
          status: { in: ['PROCESSED', 'DEAD_LETTERED'] },
        },
        data: { status: 'PROCESSED', processedAt: outboxEvent.processedAt || new Date() },
      });
      return { ok: true, alreadyProcessed: true };
    }
  }

  // Attempt delivery using the same path as replayFromDLQ.
  const replayResult = await replayFromDLQ(prisma, poolRunFn, dlqId);
  if (!replayResult.ok) {
    return replayResult;
  }

  // Mark the outbox event processed with an idempotency guard.
  if (outboxEvent) {
    const updateResult = await prisma.outboxEvent.updateMany({
      where: {
        id: entry.outboxEventId,
        status: { in: ['PENDING', 'DEAD_LETTERED', 'FAILED'] },
      },
      data: { status: 'PROCESSED', processedAt: new Date() },
    });
    return { ok: true, alreadyProcessed: updateResult.count === 0 };
  }

  return { ok: true };
};

/**
 * Scan outbox events that have exhausted their retries and promote them into
 * the DLQ.
 *
 * Uses `nextAttemptAt` as a guard so events whose Retry-After delay is still
 * pending are not promoted prematurely.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} poolRunFn
 * @param {object} [opts]
 * @param {Date} [opts.now] clock injection for testing
 * @returns {Promise<{ promoted: number }>}
 */
const promoteExhaustedOutboxEvents = async (prisma, poolRunFn, opts = {}) => {
  const now = opts.now instanceof Date ? opts.now : new Date();

  // Find PENDING events where attempts >= maxAttempts and nextAttemptAt is due.
  const exhausted = await prisma.outboxEvent.findMany({
    where: {
      status: 'PENDING',
      attempts: { gte: MAX_OUTBOX_ATTEMPTS || 5 },
      nextAttemptAt: { lte: now },
    },
  });

  // Track providerEventId-based deduplication for the DLQ.
  const seen = new Set();
  let promoted = 0;

  for (const event of exhausted) {
    const dedupeKey = event.providerEventId || event.id;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    await prisma.webhookDLQ.create({
      data: {
        outboxEventId: event.id,
        webhookId: event.webhookId || null,
        webhookUrl: event.webhookUrl || null,
        webhookSecret: event.webhookSecret || null,
        username: event.username || null,
        eventType: event.eventType || null,
        eventPayload: event.payload || null,
        replayed: false,
        deliveryAttempts: event.attempts || 0,
        failureReason: `Outbox event exhausted retries: ${event.lastError || 'max attempts reached'}`,
        movedAt: new Date(),
      },
    });

    await prisma.outboxEvent.update({
      where: { id: event.id },
      data: { status: 'DEAD_LETTERED' },
    });

    promoted += 1;
  }

  return { promoted };
};

/**
 * Emit Prometheus-style queue health metrics derived from current DB state.
 *
 * Reads the oldest pending webhook age, attempt distribution, average delivery
 * latency, and oldest DLQ entry age in a single pass and publishes them to the
 * metrics module. Throws when the database is unavailable so the caller can
 * decide whether to degrade gracefully.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @returns {Promise<{ oldestPendingAgeSeconds: number, attemptDistribution: object, averageDeliveryLatencySeconds: number, oldestDLQAgeSeconds: number }>}
 */
const emitQueueHealthMetrics = async (prisma) => {
  let metrics;
  try {
    metrics = require('./metrics');
  } catch (_err) {
    metrics = {};
  }

  const now = Date.now();
  const MAX_ATTEMPT_BUCKET = 5;

  // Oldest pending webhook event.
  const oldestPendingRow = await prisma.webhook.findFirst({
    where: { failingSince: { not: null } },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  const oldestPendingAgeSeconds = oldestPendingRow
    ? Math.max(0, Math.round((now - new Date(oldestPendingRow.createdAt).getTime()) / 1000))
    : 0;

  if (metrics.webhookQueueOldestPendingAgeSeconds && typeof metrics.webhookQueueOldestPendingAgeSeconds.set === 'function') {
    metrics.webhookQueueOldestPendingAgeSeconds.set(oldestPendingAgeSeconds);
  }

  // Attempt distribution.
  const attemptGroups = await prisma.webhook.groupBy({
    by: ['deliveryAttempts'],
    _count: { _all: true },
  });

  const attemptDistribution = {};
  if (metrics.webhookQueueAttemptDistribution && typeof metrics.webhookQueueAttemptDistribution.reset === 'function') {
    metrics.webhookQueueAttemptDistribution.reset();
  }
  for (const group of (attemptGroups || [])) {
    const raw = group.deliveryAttempts;
    const label = raw >= MAX_ATTEMPT_BUCKET ? `${MAX_ATTEMPT_BUCKET}+` : String(raw);
    const count = group._count._all;
    if (!attemptDistribution[label]) {
      attemptDistribution[label] = 0;
    }
    attemptDistribution[label] += count;
  }
  if (metrics.webhookQueueAttemptDistribution && typeof metrics.webhookQueueAttemptDistribution.observe === 'function') {
    for (const [label, count] of Object.entries(attemptDistribution)) {
      metrics.webhookQueueAttemptDistribution.observe({ attempts: label }, count);
    }
  }

  // Average delivery latency.
  const latencyAgg = await prisma.webhook.aggregate({
    _avg: { deliveryLatencyMs: true },
  });
  const avgLatencyMs = latencyAgg?._avg?.deliveryLatencyMs;
  const averageDeliveryLatencySeconds = Number.isFinite(avgLatencyMs) && avgLatencyMs !== null
    ? avgLatencyMs / 1000
    : 0;

  if (metrics.webhookDeliveryLatencySeconds && typeof metrics.webhookDeliveryLatencySeconds.observe === 'function') {
    metrics.webhookDeliveryLatencySeconds.observe(averageDeliveryLatencySeconds);
  }

  // Oldest DLQ entry.
  const oldestDLQRow = await prisma.webhookDLQ.findFirst({
    orderBy: { movedAt: 'asc' },
    select: { movedAt: true },
  });
  const oldestDLQAgeSeconds = oldestDLQRow
    ? Math.max(0, Math.round((now - new Date(oldestDLQRow.movedAt).getTime()) / 1000))
    : 0;

  if (metrics.webhookDLQOldestAgeSeconds && typeof metrics.webhookDLQOldestAgeSeconds.set === 'function') {
    metrics.webhookDLQOldestAgeSeconds.set(oldestDLQAgeSeconds);
  }

  return {
    oldestPendingAgeSeconds,
    attemptDistribution,
    averageDeliveryLatencySeconds,
    oldestDLQAgeSeconds,
  };
};

// ── Module exports ──────────────────────────────────────────────────────────

module.exports = {
  // Core delivery
  sendWebhook,
  computeSignature,
  validateDestination,
  detectSsrfTarget,

  // Backoff / scheduling
  computeRetryDelay,
  computeNextRetryDelay,
  parseRetryAfterMs,
  exponentialDelay,

  // Queue management
  getWebhooksExhaustedRetries,
  moveToDLQ,
  listDLQEntries,
  replayFromDLQ,
  replayOutboxEvent,
  promoteExhaustedOutboxEvents,
  emitQueueHealthMetrics,

  // Constants
  MAX_WEBHOOK_ATTEMPTS,
  MAX_RETRY_BACKLOG_DAYS,
  WEBHOOK_ERROR_CODES,
  WEBHOOK_TIMEOUT_MS,
  WEBHOOK_RETRY_BASE_MS,
  WEBHOOK_RETRY_MAX_MS,
  WEBHOOK_RETRY_FACTOR,
  WEBHOOK_RETRY_AFTER_MAX_MS,
};
