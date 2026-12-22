'use strict';

const crypto = require('crypto');
const { Horizon } = require('@stellar/stellar-sdk');
const logger = require('../utils/logger');

const NETWORK_PASSPHRASES = {
  mainnet: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
};

// Schema identifier stamped onto persisted event payloads at the persistence
// boundary. Bump EVENT_SCHEMA_VERSION when the persisted shape changes.
const EVENT_SCHEMA_ID = 'stellar.payment.event';
const EVENT_SCHEMA_VERSION = 1;
const SUPPORTED_EVENT_SCHEMA_VERSIONS = [1];

// Canonical payment lifecycle statuses. These are the only values that may be
// persisted for a payment; legacy values are migrated via PAYMENT_STATUS_ALIASES.
const PAYMENT_STATUS = Object.freeze({
  PENDING: 'pending',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  REVERSED: 'reversed',
});

const PAYMENT_STATUSES = Object.freeze(Object.values(PAYMENT_STATUS));

// Allowed payment lifecycle transitions. Terminal states have no outgoing edges.
const PAYMENT_TRANSITIONS = Object.freeze({
  [PAYMENT_STATUS.PENDING]: [PAYMENT_STATUS.SUCCEEDED, PAYMENT_STATUS.FAILED],
  [PAYMENT_STATUS.SUCCEEDED]: [PAYMENT_STATUS.REVERSED],
  [PAYMENT_STATUS.FAILED]: [],
  [PAYMENT_STATUS.REVERSED]: [],
});

// Legacy persisted payment status values mapped to canonical values.
const PAYMENT_STATUS_ALIASES = Object.freeze({
  success: PAYMENT_STATUS.SUCCEEDED,
  succeeded: PAYMENT_STATUS.SUCCEEDED,
  complete: PAYMENT_STATUS.SUCCEEDED,
  completed: PAYMENT_STATUS.SUCCEEDED,
  confirmed: PAYMENT_STATUS.SUCCEEDED,
  error: PAYMENT_STATUS.FAILED,
  failed: PAYMENT_STATUS.FAILED,
  rejected: PAYMENT_STATUS.FAILED,
  refunded: PAYMENT_STATUS.REVERSED,
  reversed: PAYMENT_STATUS.REVERSED,
  pending: PAYMENT_STATUS.PENDING,
  processing: PAYMENT_STATUS.PENDING,
});

// Canonical webhook lifecycle statuses.
const WEBHOOK_STATUS = Object.freeze({
  PENDING: 'pending',
  DELIVERED: 'delivered',
  FAILED: 'failed',
  DEAD: 'dead',
});

const WEBHOOK_STATUSES = Object.freeze(Object.values(WEBHOOK_STATUS));

// Allowed webhook lifecycle transitions. Terminal states have no outgoing edges.
const WEBHOOK_TRANSITIONS = Object.freeze({
  [WEBHOOK_STATUS.PENDING]: [WEBHOOK_STATUS.DELIVERED, WEBHOOK_STATUS.FAILED],
  [WEBHOOK_STATUS.FAILED]: [WEBHOOK_STATUS.PENDING, WEBHOOK_STATUS.DEAD],
  [WEBHOOK_STATUS.DELIVERED]: [],
  [WEBHOOK_STATUS.DEAD]: [],
});

// Legacy persisted webhook status values mapped to canonical values.
const WEBHOOK_STATUS_ALIASES = Object.freeze({
  pending: WEBHOOK_STATUS.PENDING,
  queued: WEBHOOK_STATUS.PENDING,
  retrying: WEBHOOK_STATUS.PENDING,
  delivered: WEBHOOK_STATUS.DELIVERED,
  success: WEBHOOK_STATUS.DELIVERED,
  sent: WEBHOOK_STATUS.DELIVERED,
  failed: WEBHOOK_STATUS.FAILED,
  error: WEBHOOK_STATUS.FAILED,
  dead: WEBHOOK_STATUS.DEAD,
  exhausted: WEBHOOK_STATUS.DEAD,
});

// Time-based partitioning for high-volume history tables. Partitions are
// monthly, half-open ranges [start, end) on the event timestamp column. The
// partition key is derived from the same timestamp used by Prisma queries so
// existing read/write paths are unaffected; unique identities (id) remain
// globally unique across partitions.
const PARTITION_INTERVAL = 'month';
const PARTITIONED_TABLES = Object.freeze(['payment_history', 'webhook_history']);

// ---------------------------------------------------------------------------
// Archival of completed payment records (issue #394).
//
// Archival eligibility is restricted to terminal payment statuses that are old
// enough to be safely off the hot path. Active reconciliation and payment
// queries continue to read from the live tables; only records that have been
// terminal for at least ARCHIVE_MIN_AGE_MS are eligible. Archived records are
// serialized into an encrypted, integrity-checked envelope and can be restored
// through an authorized, bounded-latency API.
// ---------------------------------------------------------------------------

// Terminal statuses eligible for archival. PENDING is never eligible because
// it may still transition and is required by active reconciliation.
const ARCHIVABLE_PAYMENT_STATUSES = Object.freeze([
  PAYMENT_STATUS.SUCCEEDED,
  PAYMENT_STATUS.FAILED,
  PAYMENT_STATUS.REVERSED,
]);

// Minimum age (since the record reached a terminal state) before it may be
// archived. Defaults to 90 days; overridable via ARCHIVE_MIN_AGE_MS.
const DEFAULT_ARCHIVE_MIN_AGE_MS = 90 * 24 * 60 * 60 * 1000;

// Retention window for archived records. Archives older than this are eligible
// for purge. Defaults to 7 years; overridable via ARCHIVE_RETENTION_MS.
const DEFAULT_ARCHIVE_RETENTION_MS = 7 * 365 * 24 * 60 * 60 * 1000;

// Bounded restore latency: the maximum number of records a single restore call
// may return, and the maximum wall-clock budget for a restore operation.
const ARCHIVE_RESTORE_MAX_RECORDS = 1000;
const ARCHIVE_RESTORE_MAX_LATENCY_MS = 5000;

// Archive envelope format identifier and version.
const ARCHIVE_FORMAT_ID = 'stellar.payment.archive';
const ARCHIVE_FORMAT_VERSION = 1;
const SUPPORTED_ARCHIVE_FORMAT_VERSIONS = [1];

// Encryption parameters for the archive envelope. AES-256-GCM provides both
// confidentiality and an authenticated integrity tag over the ciphertext.
const ARCHIVE_CIPHER = 'aes-256-gcm';
const ARCHIVE_IV_BYTES = 12;
const ARCHIVE_AUTH_TAG_BYTES = 16;

function resolveArchiveMinAgeMs(env = process.env) {
  const raw = env && env.ARCHIVE_MIN_AGE_MS;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_ARCHIVE_MIN_AGE_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ARCHIVE_MIN_AGE_MS: ${raw}`);
  }
  return parsed;
}

function resolveArchiveRetentionMs(env = process.env) {
  const raw = env && env.ARCHIVE_RETENTION_MS;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_ARCHIVE_RETENTION_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ARCHIVE_RETENTION_MS: ${raw}`);
  }
  return parsed;
}

// Determine whether a payment record is eligible for archival. A record is
// eligible only when its status is terminal, it has a valid terminal timestamp,
// and it has been terminal for at least minAgeMs. PENDING records and records
// with unknown statuses are never eligible, keeping active reconciliation and
// hot-path payment queries unaffected.
function isArchivablePayment(record, options = {}) {
  if (!record || typeof record !== 'object') {
    return false;
  }
  const status = PAYMENT_STATUS_ALIASES[String(record.status || '').toLowerCase()];
  if (!ARCHIVABLE_PAYMENT_STATUSES.includes(status)) {
    return false;
  }

  const minAgeMs = options.minAgeMs !== undefined
    ? options.minAgeMs
    : resolveArchiveMinAgeMs(options.env);
  const now = options.now instanceof Date ? options.now.getTime() : (options.now !== undefined ? new Date(options.now).getTime() : Date.now());
  if (Number.isNaN(now)) {
    throw new Error(`Invalid archival reference time: ${options.now}`);
  }

  const terminalAtRaw = record.terminalAt || record.updatedAt || record.createdAt;
  if (!terminalAtRaw) {
    return false;
  }
  const terminalAt = terminalAtRaw instanceof Date ? terminalAtRaw.getTime() : new Date(terminalAtRaw).getTime();
  if (Number.isNaN(terminalAt)) {
    return false;
  }

  return now - terminalAt >= minAgeMs;
}

// Filter a batch of payment records down to those eligible for archival.
function selectArchivablePayments(records, options = {}) {
  return (records || []).filter((record) => isArchivablePayment(record, options));
}

function resolveArchiveKey(key) {
  const material = key || (process.env && process.env.ARCHIVE_ENCRYPTION_KEY);
  if (!material) {
    throw new Error('Archive encryption key is required');
  }
  if (Buffer.isBuffer(material)) {
    if (material.length !== 32) {
      throw new Error('Archive encryption key must be 32 bytes');
    }
    return material;
  }
  const decoded = Buffer.from(String(material), 'base64');
  if (decoded.length !== 32) {
    throw new Error('Archive encryption key must decode to 32 bytes');
  }
  return decoded;
}

// ---------------------------------------------------------------------------
// Payment event stream reconnection with cursor continuity (issue #529).
//
// Horizon exposes a cursor-based SSE stream (`/accounts/{id}/payments`). When
// the stream drops (network change, slow/failed request, account switch) we
// must resume from the last successfully processed cursor rather than
// restarting from `now`, otherwise events are silently lost. The cursor is
// persisted per account so a process restart or account switch resumes
// correctly. Reconnection uses bounded exponential backoff with jitter and
// never logs credentials or raw payloads.
// ---------------------------------------------------------------------------

const STREAM_CURSOR_START = 'now';
const STREAM_RECONNECT_BASE_MS = 1000;
const STREAM_RECONNECT_MAX_MS = 30000;
const STREAM_RECONNECT_MAX_ATTEMPTS = 10;

function isValidStreamCursor(cursor) {
  if (cursor === undefined || cursor === null) {
    return false;
  }
  const value = String(cursor).trim();
  if (value === '' || value === STREAM_CURSOR_START) {
    return false;
  }
  // Horizon cursors are opaque tokens; accept paging tokens and numeric
  // ledger/event ids, reject anything with whitespace or control characters.
  return /^[A-Za-z0-9_.:-]+$/.test(value);
}

function normalizeStreamCursor(cursor) {
  if (!isValidStreamCursor(cursor)) {
    return STREAM_CURSOR_START;
  }
  return String(cursor).trim();
}

function computeReconnectDelayMs(attempt, options = {}) {
  const base = options.baseMs !== undefined ? options.baseMs : STREAM_RECONNECT_BASE_MS;
  const max = options.maxMs !== undefined ? options.maxMs : STREAM_RECONNECT_MAX_MS;
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const exp = Math.min(max, base * Math.pow(2, safeAttempt));
  const jitter = options.jitter !== undefined ? options.jitter : Math.random();
  // Full jitter in [exp/2, exp] to avoid thundering herds on reconnect.
  return Math.round(exp / 2 + (exp / 2) * Math.min(1, Math.max(0, jitter)));
}

class PaymentEventStream {
  constructor(options = {}) {
    this.accountId = options.accountId;
    this.server = options.server;
    this.onEvent = options.onEvent || (() => {});
    this.onError = options.onError || (() => {});
    this.cursorStore = options.cursorStore || null;
    this.maxAttempts = options.maxAttempts !== undefined ? options.maxAttempts : STREAM_RECONNECT_MAX_ATTEMPTS;
    this.reconnectOptions = options.reconnectOptions || {};
    this.cursor = STREAM_CURSOR_START;
    this.attempts = 0;
    this.closed = false;
    this.closeHandler = null;
    this.reconnectTimer = null;
  }

  async loadCursor() {
    if (!this.cursorStore || typeof this.cursorStore.get !== 'function') {
      return STREAM_CURSOR_START;
    }
    try {
      const stored = await this.cursorStore.get(this.accountId);
      return normalizeStreamCursor(stored);
    } catch (err) {
      logger.warn('Failed to load payment stream cursor; starting from now', {
        accountId: this.accountId,
        error: err && err.message ? err.message : 'unknown',
      });
      return STREAM_CURSOR_START;
    }
  }

  async persistCursor(cursor) {
    if (!this.cursorStore || typeof this.cursorStore.set !== 'function') {
      return;
    }
    try {
      await this.cursorStore.set(this.accountId, cursor);
    } catch (err) {
      logger.warn('Failed to persist payment stream cursor', {
        accountId: this.accountId,
        error: err && err.message ? err.message : 'unknown',
      });
    }
  }

  async start() {
    this.closed = false;
    this.cursor = await this.loadCursor();
    this._open();
  }

  _open() {
    if (this.closed) {
      return;
    }
    const cursor = normalizeStreamCursor(this.cursor);
    let closeStream;
    try {
      closeStream = this.server
        .payments()
        .forAccount(this.accountId)
        .cursor(cursor)
        .stream({
          onmessage: (record) => this._handleMessage(record),
          onerror: (err) => this._handleStreamError(err),
        });
    } catch (err) {
      this._handleStreamError(err);
      return;
    }
    this.closeHandler = typeof closeStream === 'function' ? closeStream : null;
  }

  _handleMessage(record) {
    if (this.closed) {
      return;
    }
    // Reset backoff once we successfully receive an event.
    this.attempts = 0;
    const nextCursor = record && (record.paging_token || record.id);
    if (isValidStreamCursor(nextCursor)) {
      this.cursor = String(nextCursor).trim();
      this.persistCursor(this.cursor);
    }
    try {
      this.onEvent(record);
    } catch (err) {
      logger.error('Payment stream event handler failed', {
        accountId: this.accountId,
        error: err && err.message ? err.message : 'unknown',
      });
    }
  }

  _handleStreamError(err) {
    if (this.closed) {
      return;
    }
    this._closeCurrentStream();
    this.attempts += 1;
    const message = err && err.message ? err.message : 'stream error';
    if (this.attempts > this.maxAttempts) {
      logger.error('Payment event stream exceeded max reconnect attempts', {
        accountId: this.accountId,
        attempts: this.attempts,
        error: message,
      });
      this.onError(err || new Error(message));
      return;
    }
    const delay = computeReconnectDelayMs(this.attempts - 1, this.reconnectOptions);
    logger.warn('Payment event stream disconnected; reconnecting with cursor', {
      accountId: this.accountId,
      attempt: this.attempts,
      delayMs: delay,
      error: message,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._open();
    }, delay);
    if (this.reconnectTimer && typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  _closeCurrentStream() {
    if (this.closeHandler) {
      try {
        this.closeHandler();
      } catch (err) {
        // Ignore close errors; the stream is already considered dead.
      }
      this.closeHandler = null;
    }
  }

  stop() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._closeCurrentStream();
  }
}

module.exports = {
  NETWORK_PASSPHRASES,
  EVENT_SCHEMA_ID,
  EVENT_SCHEMA_VERSION,
  SUPPORTED_EVENT_SCHEMA_VERSIONS,
  PAYMENT_STATUS,
  PAYMENT_STATUSES,
  PAYMENT_TRANSITIONS,
  PAYMENT_STATUS_ALIASES,
  WEBHOOK_STATUS,
  WEBHOOK_STATUSES,
  WEBHOOK_TRANSITIONS,
  WEBHOOK_STATUS_ALIASES,
  PARTITION_INTERVAL,
  PARTITIONED_TABLES,
  ARCHIVABLE_PAYMENT_STATUSES,
  DEFAULT_ARCHIVE_MIN_AGE_MS,
  DEFAULT_ARCHIVE_RETENTION_MS,
  ARCHIVE_RESTORE_MAX_RECORDS,
  ARCHIVE_RESTORE_MAX_LATENCY_MS,
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_VERSION,
  SUPPORTED_ARCHIVE_FORMAT_VERSIONS,
  ARCHIVE_CIPHER,
  ARCHIVE_IV_BYTES,
  ARCHIVE_AUTH_TAG_BYTES,
  resolveArchiveMinAgeMs,
  resolveArchiveRetentionMs,
  isArchivablePayment,
  selectArchivablePayments,
  resolveArchiveKey,
  STREAM_CURSOR_START,
  STREAM_RECONNECT_BASE_MS,
  STREAM_RECONNECT_MAX_MS,
  STREAM_RECONNECT_MAX_ATTEMPTS,
  isValidStreamCursor,
  normalizeStreamCursor,
  computeReconnectDelayMs,
  PaymentEventStream,
};
