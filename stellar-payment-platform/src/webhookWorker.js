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
    // Deprecated alias kept for backward compatibility.
    // Scheduled for removal in ${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION}
    // (${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE}). See docs/web