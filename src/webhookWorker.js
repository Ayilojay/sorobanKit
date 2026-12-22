'use strict';

const { WebhookEvent } = require('./models');
const { deliverWebhook } = require('./webhookDelivery');
const {
  webhookDeliveriesTotal,
  webhookDeliveryDurationSeconds,
  webhookDlqSize,
  webhookAttemptsTotal,
  webhookOldestPendingAgeSeconds,
  webhookDlqOldestAgeSeconds,
} = require('./metrics');

const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 1000;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const CLAIM_LEASE_MS = 60 * 1000;
const DEFAULT_BATCH_SIZE = 25;

// Stable, client-safe error codes for destination validation failures.
// These are persisted in last_error so operators can diagnose without
// exposing resolved addresses or internal network details.
const DESTINATION_ERROR_CODES = Object.freeze({
  INVALID_URL: 'webhook_destination_invalid_url',
  UNRESOLVABLE: 'webhook_destination_unresolvable',
  BLOCKED_ADDRESS: 'webhook_destination_blocked',
});

function isRetryableStatus(status) {
  return RETRYABLE_STATUS_CODES.has(status);
}

function backoffDelayMs(attempt) {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const delay = BASE_BACKOFF_MS * Math.pow(2, safeAttempt - 1);
  return Math.min(delay, MAX_BACKOFF_MS);
}

function nextAttemptAt(attempt, now = Date.now()) {
  return new Date(now + backoffDelayMs(attempt));
}

function destinationError(code) {
  const err = new Error(code);
  err.code = code;
  err.retryable = false;
  return err;
}

function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

function isBlockedIpv4(octets) {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isBlockedIpv6(host) {
  const normalized = host.toLowerCase();
  if (normalized === '::' || normalized === '::1') {
    return true; // unspecified / loopback
  }
  if (normalized.startsWith('fe80:') || normalized.startsWith('fe80::')) {
    return true; // link-local
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true; // unique local fc00::/7
  }
  if (normalized.startsWith('ff')) {
    return true; // multicast
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:xxxx)
  const mapped = normalized.match(/^::ffff:(.+)$/);
  if (mapped) {
    const tail = mapped[1];
    const v4 = parseIpv4(tail);
    if (v4) {
      return isBlockedIpv4(v4);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
      }
    }
  }
  return false;
}

function isBlockedAddress(address) {
  if (typeof address !== 'string' || address.length === 0) {
    return true;
  }
  const v4 = parseIpv4(address);
  if (v4) {
    return isBlockedIpv4(v4);
  }
  if (address.includes(':')) {
    return isBlockedIpv6(address);
  }
  return true;
}

function isBlockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) {
    return true;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (host === 'metadata.google.internal' || host.endsWith('.internal')) {
    return true;
  }
  return false;
}

async function resolveDestinationAddresses(hostname) {
  const dns = require('dns').promises;
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!Array.isArray(results) || results.length === 0) {
    throw destinationError(DESTINATION_ERROR_CODES.UNRESOLVABLE);
  }
  return results.map((entry) => entry.address);
}

/**
 * Re-validates the webhook destination on every delivery attempt.
 * DNS is resolved fresh each time so a hostname that previously pointed at a
 * public address cannot be re-pointed at a private/loopback/link-local/metadata
 * address between attempts (DNS rebinding).
 */
async function validateDestination(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw destinationError(DESTINATION_ERROR_CODES.INVALID_URL);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw destinationError(DESTINATION_ERROR_CODES.INVALID_URL);
  }
  const hostname = parsed.hostname;
  if (!hostname) {
    throw destinationError(DESTINATION_ERROR_CODES.INVALID_URL);
  }
  if (isBlockedHostname(hostname)) {
    throw destinationError(DESTINATION_ERROR_CODES.BLOCKED_ADDRESS);
  }
  // Literal IP addresses skip DNS resolution but still get blocked checks.
  const literalV4 = parseIpv4(hostname);
  if (literalV4) {
    if (isBlockedIpv4(literalV4)) {
      throw destinationError(DESTINATION_ERROR_CODES.BLOCKED_ADDRESS);
    }
    return { hostname, addresses: [hostname] };
  }
  if (hostname.includes(':')) {
    const bare = hostname.replace(/^\[|\]$/g, '');
    if (isBlockedIpv6(bare)) {
      throw destinationError(DESTINATION_ERROR_CODES.BLOCKED_ADDRESS);
    }
    return { hostname, addresses: [bare] };
  }

  let addresses;
  try {
    addresses = await resolveDestinationAddresses(hostname);
  } catch (err) {
    if (err && err.code === DESTINATION_ERROR_CODES.UNRESOLVABLE) {
      throw err;
    }
    throw destinationError(DESTINATION_ERROR_CODES.UNRESOLVABLE);
  }
  for (const address of addresses) {
    if (isBlockedAddress(address)) {
      throw destinationError(DESTINATION_ERROR_CODES.BLOCKED_ADDRESS);
    }
  }
  return { hostname, addresses };
}

function redactUrl(url) {
  if (typeof url !== 'string' || url.length === 0) {
    return null;
  }
  try {
    return new URL(url).hostname || null;
  } catch (err) {
    return null;
  }
}

function safeLogContext(event) {
  return {
    event_id: event && event.id ? event.id : null,
    event_type: event && event.event_type ? event.event_type : null,
    merchant_id: event && event.merchant_id ? event.merchant_id : null,
    webhook_domain: redactUrl(event && event.url),
  };
}

function recordAttempt(attempt) {
  try {
    if (webhookAttemptsTotal && typeof webhookAttemptsTotal.inc === 'function') {
      webhookAttemptsTotal.inc({ attempt: String(attempt) });
    }
  } catch (err) {
    // best-effort: metrics must never break delivery
  }
}

function observeDuration(durationSeconds) {
  try {
    if (
      webhookDeliveryDurationSeconds &&
      typeof webhookDeliveryDurationSeconds.observe === 'function'
    ) {
      webhookDeliveryDurationSeconds.observe(durationSeconds);
    }
  } catch (err) {
    // best-effort: metrics must never break delivery
  }
}

function ageSecondsFrom(date) {
  if (!date) {
    return null;
  }
  const ms = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (!Number.isFinite(ms)) {
    return null;
  }
  const age = (Date.now() - ms) / 1000;
  return age > 0 ? age : 0;
}

async function refreshQueueHealthMetrics() {
  try {
    const oldestPending = await WebhookEvent.findOne({
      where: { status: ['pending', 'retrying'] },
      order: [['created_at', 'ASC']],
      attributes: ['created_at'],
    });
    const pendingAge = oldestPending ? ageSecondsFrom(oldestPending.created_at) : null;
    if (
      webhookOldestPendingAgeSeconds &&
      typeof webhookOldestPendingAgeSeconds.set === 'function'
    ) {
      webhookOldestPendingAgeSeconds.set(pendingAge === null ? 0 : pendingAge);
    }
  } catch (err) {
    // best-effort: DB may be unavailable
  }

  try {
    const oldestDlq = await WebhookEvent.findOne({
      where: { status: 'dead_letter' },
      order: [['created_at', 'ASC']],
      attributes: ['created_at'],
    });
    const dlqAge = oldestDlq ? ageSecondsFrom(oldestDlq.created_at) : null;
    if (webhookDlqOldestAgeSeconds && typeof webhookDlqOldestAgeSeconds.set === 'function') {
      webhookDlqOldestAgeSeconds.set(dlqAge === null ? 0 : dlqAge);
    }
  } catch (err) {
    // best-effort: DB may be unavailable
  }
}

/**
 * Claims a single due webhook event idempotently. The claim is a conditional
 * update on status + attempt_count so two workers racing on the same row
 * cannot both deliver it. Returns the claimed event or null.
 */
async function claimDueEvent(event) {
  const currentAttempt = Number.isInteger(event.attempt_count) ? event.attempt_count : 0;
  const [updated] = await WebhookEvent.update(
    {
      status: 'retrying',
      attempt_count: currentAttempt + 1,
      locked_until: new Date(Date.now() + CLAIM_LEASE_MS),
    },
    {
      where: {
        id: event.id,
        status: ['pending', 'retrying'],
        attempt_count: currentAttempt,
      },
    }
  );
  if (!updated) {
    return null;
  }
  return WebhookEvent.findByPk(event.id);
}

/**
 * Processes a single claimed webhook event exactly one attempt. Retry state is
 * persisted (next_attempt_at + attempt_count) rather than slept on in memory,
 * so a worker restart does not lose the schedule.
 */
async function processWebhookEvent(event) {
  const attempt = Number.isInteger(event.attempt_count) && event.attempt_count > 0
    ? event.attempt_count
    : 1;
  recordAttempt(attempt);

  let lastError = null;
  let retryable = false;

  try {
    await validateDestination(event.url);
  } catch (err) {
    lastError = err && err.code ? err.code : DESTINATION_ERROR_CODES.INVALID_URL;
    retryable = false;
    await event.update({
      status: 'failed',
      attempt_count: attempt,
      last_error: lastError,
      next_attempt_at: null,
      locked_until: null,
    });
    webhookDeliveriesTotal.inc({ status: 'failure' });
    await moveToDeadLetterQueue(event);
    await refreshQueueHealthMetrics();
    return event;
  }

  let response;
  const deliveryStart = process.hrtime.bigint();
  try {
    response = await deliverWebhook(event);
  } catch (err) {
    const durationSeconds = Number(process.hrtime.bigint() - deliveryStart) / 1e9;
    observeDuration(durationSeconds);
    lastError = err && err.message ? err.message : String(err);
    retryable = true;
  }

  if (response) {
    const durationSeconds = Number(process.hrtime.bigint() - deliveryStart) / 1e9;
    observeDuration(durationSeconds);

    if (response.status >= 200 && response.status < 300) {
      await event.update({
        status: 'delivered',
        attempt_count: attempt,
        last_error: null,
        delivered_at: new Date(),
        next_attempt_at: null,
        locked_until: null,
      });
      webhookDeliveriesTotal.inc({ status: 'success' });
      await refreshQueueHealthMetrics();
      return event;
    }

    lastError = `HTTP ${response.status}`;
    retryable = isRetryableStatus(response.status);
  }

  if (retryable && attempt < MAX_ATTEMPTS) {
    await event.update({
      status: 'retrying',
      attempt_count: attempt,
      last_error: lastError,
      next_attempt_at: nextAttemptAt(attempt),
      locked_until: null,
    });
    await refreshQueueHealthMetrics();
    return event;
  }

  await event.update({
    status: 'failed',
    attempt_count: attempt,
    last_error: lastError,
    next_attempt_at: null,
    locked_until: null,
  });
  webhookDeliveriesTotal.inc({ status: 'failure' });
  await moveToDeadLetterQueue(event);
  await refreshQueueHealthMetrics();
  return event;
}

/**
 * Drains due webhook events. Each event is claimed idempotently and processed
 * for a single attempt; retries are scheduled via next_attempt_at and picked
 * up on a later poll. Returns the number of events processed.
 */
async function processDueWebhooks(options = {}) {
  const batchSize = Number.isInteger(options.batchSize) && options.batchSize > 0
    ? options.batchSize
    : DEFAULT_BATCH_SIZE;
  const now = options.now instanceof Date ? options.now : new Date();
  const due = await WebhookEvent.findAll({
    where: {
      status: ['pending', 'retrying'],
      next_attempt_at: { [require('sequelize').Op.lte]: now },
    },
    order: [['next_attempt_at', 'ASC'], ['created_at', 'ASC']],
    limit: batchSize,
  });

  let processed = 0;
  for (const candidate of due) {
    const claimed = await claimDueEvent(candidate);
    if (!claimed) {
      continue;
    }
    await processWebhookEvent(claimed);
    processed += 1;
  }
  return processed;
}

async function moveToDeadLetterQueue(event) {
  await WebhookEvent.create({
    event_type: event.event_type,
    payload: event.payload,
    merchant_id: event.merchant_id,
    status: 'dead_letter',
    attempt_count: event.attempt_count,
    last_error: event.last_error,
    original_event_id: event.id,
  });
  const dlqDepth = await WebhookEvent.count({ where: { status: 'dead_letter' } });
  webhookDlqSize.set(dlqDepth);
}

module.exports = {
  processWebhookEvent,
  processDueWebhooks,
  claimDueEvent,
  validateDestination,
  isBlockedAddress,
  isBlockedHostname,
  isRetryableStatus,
  backoffDelayMs,
  nextAttemptAt,
  redactUrl,
  safeLogContext,
  refreshQueueHealthMetrics,
  MAX_ATTEMPTS,
  MAX_BACKOFF_MS,
  CLAIM_LEASE_MS,
  RETRYABLE_STATUS_CODES,
  DESTINATION_ERROR_CODES,
};
