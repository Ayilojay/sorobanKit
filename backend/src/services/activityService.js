const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

/**
 * @typedef {Object} ActivityEvent
 * @property {string} userId
 * @property {string} action
 * @property {string} [entityType]
 * @property {string} [entityId]
 * @property {Object} [metadata]
 */

/**
 * Current schema version for persisted activity event metadata. Bump this
 * whenever the metadata shape changes in a backward-incompatible way and add
 * a corresponding entry to METADATA_MIGRATIONS.
 */
const CURRENT_METADATA_VERSION = 1;

/**
 * Key under which the schema version is stored inside the persisted metadata
 * JSON. Kept inside the JSON blob so no migration of the activity_log table is
 * required and historical rows remain readable.
 */
const METADATA_VERSION_KEY = 'schemaVersion';

/**
 * Adapters that upgrade historical (unversioned or older) metadata to the
 * current schema. Each entry receives metadata at version N and returns
 * metadata at version N + 1. Unversioned rows are treated as version 0.
 *
 * @type {Record<number, (metadata: Object) => Object>}
 */
const METADATA_MIGRATIONS = {
  // v0 -> v1: unversioned rows simply gain an explicit schemaVersion.
  0: (metadata) => ({ ...metadata }),
};

/**
 * Validate metadata against the current schema. Throws on invalid input so
 * persistence boundaries fail fast rather than storing corrupt payloads.
 *
 * @param {Object} metadata
 * @returns {Object} the validated metadata
 */
function validateMetadata(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('activity metadata must be a plain object');
  }

  const version = metadata[METADATA_VERSION_KEY];
  if (version !== CURRENT_METADATA_VERSION) {
    throw new RangeError(
      `activity metadata schemaVersion must be ${CURRENT_METADATA_VERSION}, got ${version}`
    );
  }

  return metadata;
}

/**
 * Upgrade historical metadata (unversioned or older versions) to the current
 * schema version. Unknown future versions are rejected: we cannot safely
 * downgrade data written by a newer writer, so callers must handle them.
 *
 * @param {Object|null|undefined} metadata
 * @returns {Object} metadata at CURRENT_METADATA_VERSION
 */
function upgradeMetadata(metadata) {
  if (metadata === null || metadata === undefined) {
    metadata = {};
  }
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('activity metadata must be a plain object');
  }

  let current = { ...metadata };
  let version = Number.isInteger(current[METADATA_VERSION_KEY])
    ? current[METADATA_VERSION_KEY]
    : 0;

  if (version > CURRENT_METADATA_VERSION) {
    throw new RangeError(
      `activity metadata schemaVersion ${version} is newer than supported ${CURRENT_METADATA_VERSION}`
    );
  }

  while (version < CURRENT_METADATA_VERSION) {
    const migrate = METADATA_MIGRATIONS[version];
    if (!migrate) {
      throw new RangeError(`no migration registered for activity metadata version ${version}`);
    }
    current = migrate(current);
    version += 1;
    current[METADATA_VERSION_KEY] = version;
  }

  return current;
}

/**
 * Prepare metadata for persistence: upgrade historical shapes and stamp the
 * current schema version, then validate. Returns undefined when no metadata
 * was supplied so the column stays null.
 *
 * @param {Object|null|undefined} metadata
 * @returns {Object|undefined}
 */
function prepareMetadataForWrite(metadata) {
  if (metadata === null || metadata === undefined) {
    return undefined;
  }
  const upgraded = upgradeMetadata(metadata);
  upgraded[METADATA_VERSION_KEY] = CURRENT_METADATA_VERSION;
  return validateMetadata(upgraded);
}

/**
 * Prepare metadata read from persistence: upgrade historical rows to the
 * current schema. Unknown future versions are surfaced as-is (with a warning)
 * so readers do not crash on data written by a newer deployment; retention
 * logic treats them as opaque and never rewrites them.
 *
 * @param {Object|null|undefined} metadata
 * @returns {Object|null|undefined}
 */
function prepareMetadataForRead(metadata) {
  if (metadata === null || metadata === undefined) {
    return metadata;
  }
  try {
    return upgradeMetadata(metadata);
  } catch (err) {
    if (err instanceof RangeError) {
      // Unknown future version: retain the row untouched for forward compat.
      return metadata;
    }
    throw err;
  }
}

/**
 * Time-based partitioning helpers for high-volume history tables.
 *
 * Payment and webhook history grow without bound and are almost always queried
 * by recency. Partitioning them by calendar month keeps each partition small,
 * makes retention a cheap DROP PARTITION, and preserves the original unique
 * identity (id) so Prisma reads/writes and upserts behave exactly as before.
 *
 * The helpers below are pure so they can be unit-tested for boundary values
 * (month edges, year rollover, invalid input) without a live database.
 */

/**
 * Compute the inclusive lower bound and exclusive upper bound of the monthly
 * partition that contains `date`. Boundaries are UTC so partitioning is stable
 * regardless of server timezone.
 *
 * @param {Date|string|number} date
 * @returns {{ name: string, start: Date, end: Date }}
 */
function getMonthlyPartitionBounds(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError('invalid date for partition bounds');
  }

  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  const name = formatPartitionName(start);

  return { name, start, end };
}

/**
 * Format a partition name as `<prefix>_YYYY_MM` from the UTC month of `date`.
 *
 * @param {Date} date
 * @param {string} [prefix='activity_log']
 * @returns {string}
 */
function formatPartitionName(date, prefix = 'activity_log') {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${prefix}_${year}_${month}`;
}

/**
 * Build the SQL DDL that creates a monthly range partition for the given
 * month. The partition inherits the parent table's unique constraints (id),
 * so Prisma's `findUnique`/`upsert` on `id` continue to work unchanged.
 *
 * @param {Date|string|number} date
 * @param {Object} [options]
 * @param {string} [options.parent='activity_log']
 * @returns {string}
 */
function buildCreatePartitionSql(date, options = {}) {
  const parent = options.parent || 'activity_log';
  const { name, start, end } = getMonthlyPartitionBounds(date);
  const partitionName = formatPartitionName(start, parent);
  const startIso = start.toISOString();
  const endIso = end.toISOString();

  return (
    `CREATE TABLE IF NOT EXISTS ${partitionName} ` +
    `PARTITION OF ${parent} ` +
    `FOR VALUES FROM ('${startIso}') TO ('${endIso}');`
  );
}

/**
 * Build the SQL DDL that detaches and drops a monthly partition older than the
 * retention cutoff. Returns null when the partition is still within retention
 * so callers can skip it safely.
 *
 * @param {Date|string|number} date month to consider
 * @param {Object} [options]
 * @param {string} [options.parent='activity_log']
 * @param {Date|string|number} [options.cutoff] retention cutoff (exclusive)
 * @returns {string|null}
 */
function buildDropPartitionSql(date, options = {}) {
  const parent = options.parent || 'activity_log';
  const { start } = getMonthlyPartitionBounds(date);

  if (options.cutoff !== undefined && options.cutoff !== null) {
    const cutoff = options.cutoff instanceof Date ? options.cutoff : new Date(options.cutoff);
    if (Number.isNaN(cutoff.getTime())) {
      throw new RangeError('invalid retention cutoff');
    }
    // Only drop partitions whose entire range is older than the cutoff.
    if (start.getTime() >= cutoff.getTime()) {
      return null;
    }
  }

  const partitionName = formatPartitionName(start, parent);
  return (
    `ALTER TABLE ${parent} DETACH PARTITION ${partitionName}; ` +
    `DROP TABLE IF EXISTS ${partitionName};`
  );
}

/**
 * Payment event stream cursor helpers.
 *
 * Payment event streams are consumed by the dashboard over a long-lived
 * connection. When the connection drops (network change, deploy, slow
 * consumer) the client reconnects and resumes from the last cursor it saw so
 * no payment events are skipped or duplicated. Cursors are opaque, signed
 * tokens so clients cannot forge or tamper with their position, and they
 * encode the account scope so a cursor from one account can never be replayed
 * against another.
 */

const STREAM_CURSOR_VERSION = 1;
const STREAM_CURSOR_SECRET =
  process.env.PAYMENT_STREAM_CURSOR_SECRET ||
  process.env.ACTIVITY_STREAM_CURSOR_SECRET ||
  'dev-payment-stream-cursor-secret';

/**
 * Encode a payment event stream cursor for a given account and position.
 * The cursor is base64url(JSON payload) + '.' + base64url(HMAC-SHA256).
 *
 * @param {{ accountId: string, sequence: number, issuedAt?: number }} position
 * @returns {string}
 */
function encodePaymentStreamCursor(position) {
  if (!position || typeof position !== 'object') {
    throw new TypeError('cursor position must be an object');
  }
  const { accountId, sequence } = position;
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new TypeError('cursor accountId must be a non-empty string');
  }
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new RangeError('cursor sequence must be a non-negative integer');
  }

  const payload = {
    v: STREAM_CURSOR_VERSION,
    a: accountId,
    s: sequence,
    t: Number.isInteger(position.issuedAt) ? position.issuedAt : Date.now(),
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', STREAM_CURSOR_SECRET)
    .update(body)
    .digest('base64url');
  return `${body}.${signature}`;
}

/**
 * Decode and verify a payment event stream cursor. Returns the decoded
 * position, or throws a typed error describing why the cursor is invalid so
 * callers can decide whether to resume or fall back to a fresh stream.
 *
 * @param {string} cursor
 * @param {{ accountId?: string }} [options]
 * @returns {{ accountId: string, sequence: number, issuedAt: number }}
 */
function decodePaymentStreamCursor(cursor, options = {}) {
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw new TypeError('cursor must be a non-empty string');
  }
  const parts = cursor.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new RangeError('cursor is malformed');
  }
  const [body, signature] = parts;
  const expected = crypto
    .createHmac('sha256', STREAM_CURSOR_SECRET)
    .update(body)
    .digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new RangeError('cursor signature is invalid');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (err) {
    throw new RangeError('cursor payload is not valid JSON');
  }
  if (!payload || typeof payload !== 'object') {
    throw new RangeError('cursor payload is malformed');
  }
  if (payload.v !== STREAM_CURSOR_VERSION) {
    throw new RangeError(`unsupported cursor version ${payload.v}`);
  }
  if (typeof payload.a !== 'string' || payload.a.length === 0) {
    throw new RangeError('cursor accountId is missing');
  }
  if (!Number.isInteger(payload.s) || payload.s < 0) {
    throw new RangeError('cursor sequence is invalid');
  }
  if (options.accountId !== undefined && payload.a !== options.accountId) {
    throw new RangeError('cursor does not belong to the requested account');
  }

  return {
    accountId: payload.a,
    sequence: payload.s,
    issuedAt: Number.isInteger(payload.t) ? payload.t : 0,
  };
}

/**
 * Resolve the starting sequence for a (re)connecting payment event stream.
 *
 * - No cursor: start from the beginning (sequence 0).
 * - Valid cursor for the same account: resume from the next sequence so the
 *   last delivered event is not duplicated.
 * - Invalid, tampered, or cross-account cursor: fall back to a fresh stream
 *   from sequence 0 and report `resumed: false` so the caller can surface a
 *   diagnostic without leaking cursor contents.
 *
 * @param {{ cursor?: string|null, accountId: string }} params
 * @returns {{ sequence: number, resumed: boolean, reason?: string }}
 */
function resolvePaymentStreamStart(params) {
  const { cursor, accountId } = params || {};
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new TypeError('accountId must be a non-empty string');
  }
  if (cursor === undefined || cursor === null || cursor === '') {
    return { sequence: 0, resumed: false };
  }
  try {
    const decoded = decodePaymentStreamCursor(cursor, { accountId });
    return { sequence: decoded.sequence + 1, resumed: true };
  } catch (err) {
    // Never echo the cursor or signature in diagnostics.
    return {
      sequence: 0,
      resumed: false,
      reason: err instanceof RangeError ? err.message : 'cursor could not be decoded',
    };
  }
}

module.exports = {
  CURRENT_METADATA_VERSION,
  METADATA_VERSION_KEY,
  validateMetadata,
  upgradeMetadata,
  prepareMetadataForWrite,
  prepareMetadataForRead,
  getMonthlyPartitionBounds,
  formatPartitionName,
  buildCreatePartitionSql,
  buildDropPartitionSql,
  encodePaymentStreamCursor,
  decodePaymentStreamCursor,
  resolvePaymentStreamStart,
};
