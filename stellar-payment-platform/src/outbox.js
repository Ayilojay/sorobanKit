'use strict';

/**
 * Transactional outbox for domain events (issue #391).
 *
 * Domain mutations enqueue an OutboxEvent row *inside the same transaction*
 * as the mutation itself (see `enqueueOutboxEvent`). A dispatcher then reads
 * pending rows, delivers them to consumers with bounded retries and
 * exponential backoff, and marks them processed or failed. Consumers are
 * expected to be idempotent keyed on (eventId, version); the dispatcher
 * passes both along and records delivery attempts.
 *
 * A reconciliation helper reports stuck / failed events so operators can
 * inspect or replay them.
 *
 * Delivery ordering
 * -----------------
 * Ordering is best-effort and scoped per aggregate, not global:
 *   - `claimBatch` orders due rows by `next_attempt_at ASC, id ASC`, so rows
 *     that are due at the same instant are claimed in insertion order.
 *   - A failed attempt pushes `next_attempt_at` into the future, which lets
 *     later events for the same aggregate be claimed and delivered first.
 *     Consumers MUST NOT assume that events for an aggregate arrive in
 *     `version` order; they must tolerate gaps and out-of-order delivery and
 *     use `(eventId, version)` for idempotency and de-duplication.
 *   - Concurrent dispatchers are safe because claiming uses
 *     `FOR UPDATE SKIP LOCKED`; a row is owned by exactly one dispatcher at a
 *     time, but the relative order across dispatchers is not guaranteed.
 *
 * Retry semantics
 * ---------------
 *   - Attempts are 1-based and counted per event (`attempts` column).
 *   - On failure the delay is `min(baseDelayMs * 2^(attempt-1), maxDelayMs)`
 *     (see `computeBackoffDelay`), and the row returns to `pending` with
 *     `next_attempt_at` set to now + delay.
 *   - Once `attempts >= maxAttempts` the row is marked `failed` permanently
 *     and is only retried via operator reconciliation/replay.
 *   - `last_error` stores the error message only; payloads and trace context
 *     are never written to logs or error columns.
 */

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_STUCK_AFTER_MS = 5 * 60 * 1000;

/**
 * Structured metric names emitted by the dispatcher. Only event ids and
 * attempt counts are ever attached to these metrics — never payloads,
 * credentials or other sensitive data.
 */
const OUTBOX_METRICS = Object.freeze({
  DISPATCH_ATTEMPT: 'outbox.dispatch.attempt',
  DISPATCH_SUCCESS: 'outbox.dispatch.success',
  DISPATCH_RETRY: 'outbox.dispatch.retry',
  DISPATCH_FAILED: 'outbox.dispatch.failed',
  DISPATCH_SKIPPED: 'outbox.dispatch.skipped',
});

// W3C Trace Context header names (https://www.w3.org/TR/trace-context/).
const TRACEPARENT_HEADER = 'traceparent';
const TRACESTATE_HEADER = 'tracestate';

// traceparent: version(2 hex) - trace-id(32 hex) - parent-id(16 hex) - flags(2 hex)
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

const OUTBOX_STATUS = Object.freeze({
=======
  PENDING: 'pending',
  PROCESSING: 'processing',
  PROCESSED: 'processed',
  FAILED: 'failed',
});

/**
 * Compute the exponential backoff delay for a given attempt (1-based).
 * delay = min(base * 2^(attempt-1), max)
 */
function computeBackoffDelay(attempt, baseDelayMs = DEFAULT_BASE_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS) {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = baseDelayMs * Math.pow(2, safeAttempt - 1);
  return Math.min(raw, maxDelayMs);
}

function nowIso(clock) {
  const d = typeof clock === 'function' ? clock() : new Date();
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

/**
 * Normalize a configured per-event attempt bound. Invalid values fall back to
 * the default so a misconfiguration can never disable the bound.
 */
function resolveMaxAttempts(value) {
  if (Number.isInteger(value) && value >= 1) return value;
  return DEFAULT_MAX_ATTEMPTS;
}

/**
 * Parse and validate a W3C `traceparent` header value.
 * Returns { traceId, parentId, flags } or null when invalid.
 * Version `ff` is forbidden by the spec; all-zero trace/parent ids are invalid.
 */
function parseTraceparent(value) {
  if (typeof value !== 'string') return null;
  const match = TRACEPARENT_RE.exec(value.trim().toLowerCase());
  if (!match) return null;
  const [, version, traceId, parentId, flags] = match;
  if (version === 'ff') return null;
  if (traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) return null;
  return { traceId, parentId, flags };
}

/**
 * Validate a W3C `tracestate` header value. Returns the trimmed string or null.
 * Bounded to the spec's 512-byte limit to avoid unbounded storage.
 */
function normalizeTracestate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  return trimmed;
}

/**
 * Extract W3C trace context from a carrier (e.g. HTTP headers or an active
 * tracing context object). Accepts either `traceparent`/`tracestate` keys or
 * a pre-parsed `{ traceId, parentId, flags, tracestate }` shape.
 * Returns { traceparent, tracestate } with nulls for missing/invalid parts.
 */
function extractTraceContext(carrier) {
  if (!carrier || typeof carrier !== 'object') {
    return { traceparent: null, tracestate: null };
  }
  let traceparent = null;
  if (typeof carrier.traceparent === 'string') {
    traceparent = carrier.traceparent.trim().toLowerCase();
  } else if (typeof carrier[TRACEPARENT_HEADER] === 'string') {
    traceparent = carrier[TRACEPARENT_HEADER].trim().toLowerCase();
  } else if (typeof carrier.traceId === 'string' && typeof carrier.parentId === 'string') {
    const flags = typeof carrier.flags === 'string' ? carrier.flags : '01';
    traceparent = `00-${carrier.traceId}-${carrier.parentId}-${flags}`;
  }
  if (!parseTraceparent(traceparent)) traceparent = null;

  const rawState = carrier.tracestate !== undefined
    ? carrier.tracestate
    : carrier[TRACESTATE_HEADER];
  const tracestate = normalizeTracestate(rawState);

  return { traceparent, tracestate };
}

/**
 * Build a W3C traceparent string from parts. Returns null if invalid.
 */
function formatTraceparent({ traceId, parentId, flags = '01' } = {}) {
  if (typeof traceId !== 'string' || !TRACE_ID_RE.test(traceId)) return null;
  if (typeof parentId !== 'string' || !SPAN_ID_RE.test(parentId)) return null;
  if (traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) return null;
  const safeFlags = typeof flags === 'string' && /^[0-9a-f]{2}$/.test(flags) ? flags : '01';
  return `00-${traceId}-${parentId}-${safeFlags}`;
}

/**
 * Parse the stored trace context columns on an outbox row into a carrier
 * suitable for restoring an active trace in the dispatcher.
 */
function traceContextFromRow(row) {
  if (!row || typeof row !== 'object') return null;
  const traceparent = typeof row.traceparent === 'string' ? row.traceparent : null;
  if (!parseTraceparent(traceparent)) return null;
  const tracestate = normalizeTracestate(row.tracestate);
  return { traceparent, tracestate };
}

/**
 * Enqueue a domain event into the outbox.
 *
 * MUST be called with the same transaction/client used for the domain
 * mutation so the row commits or rolls back atomically with it.
 *
 * @param {object} params
 * @param {object} params.client  DB client bound to the current transaction.
 * @param {string} params.aggregateType
 * @param {string} params.aggregateId
 * @param {string} params.eventType
 * @param {object} [params.payload]
 * @param {number} [params.version]  Aggregate/event version (defaults to 1).
 * @param {string} [params.idempotencyKey] Optional dedupe key.
 * @param {object} [params.traceContext]  W3C trace context carrier
 *   (`traceparent`/`tracestate` or `{ traceId, parentId, flags, tracestate }`)
 *   captured from the originating request so background dispatch continues
 *   the same trace.
 * @param {Function} [params.clock]
 * @returns {Promise<object>} the inserted outbox row
 */
async function enqueueOutboxEvent({
  client,
  aggregateType,
  aggregateId,
  eventType,
  payload = {},
  version = 1,
  idempotencyKey = null,
  traceContext = null,
  clock,
}) {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('enqueueOutboxEvent requires a transactional DB client');
  }
  if (!aggregateType || !aggregateId || !eventType) {
    throw new TypeError('enqueueOutboxEvent requires aggregateType, aggregateId and eventType');
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new TypeError('enqueueOutboxEvent requires a positive integer version');
  }

  const createdAt = nowIso(clock);
  const { traceparent, tracestate } = extractTraceContext(traceContext);
  const result = await client.query(
    `INSERT INTO outbox_events
       (aggregate_type, aggregate_id, event_type, payload, version,
        idempotency_key, status, attempts, next_attempt_at, created_at, updated_at,
        traceparent, tracestate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $8, $8, $9, $10)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [
      aggregateType,
      aggregateId,
      eventType,
      JSON.stringify(payload),
      version,
      idempotencyKey,
      OUTBOX_STATUS.PENDING,
      createdAt,
      traceparent,
      tracestate,
    ],
  );

  // If the idempotency key already existed, fetch the existing row so callers
  // get a stable reference (idempotent enqueue).
  if (result.rows.length === 0 && idempotencyKey) {
    const existing = await client.query(
      `SELECT * FROM outbox_events WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return existing.rows[0] || null;
  }
  return result.rows[0] || null;
}

/**
 * Transactional outbox dispatcher.
 */
class OutboxDispatcher {
  /**
   * @param {object} deps
   * @param {object} deps.db  Pool/client with `.query`.
   * @param {Function} deps.handler  async (event) => void. Must be idempotent
   *   keyed on event.id + event.version.
   * @param {number} [deps.maxAttempts]  Per-event attempt bound (>= 1).
   * @param {number} [deps.baseDelayMs]
   * @param {number} [deps.maxDelayMs]
   * @param {number} [deps.batchSize]
   * @param {Function} [deps.clock]
   * @param {Function} [deps.sleep]  Injectable for tests.
   * @param {object} [deps.logger]
   * @param {Function} [deps.metrics]  Optional (name, labels) => void sink.
   * @param {Function} [deps.runWithTraceContext]  Optional tracing hook:
   *   `(carrier, fn) => Promise`. When provided, the handler runs inside the
   *   restored W3C trace context so downstream spans continue the originating
   *   trace. Defaults to invoking `fn` directly.
   */
  constructor({
    db,
    handler,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    batchSize = DEFAULT_BATCH_SIZE,
    clock,
    sleep,
    logger = console,
    metrics,
    runWithTraceContext,
  }) {
    if (!db || typeof db.query !== 'function') {
      throw new TypeError('OutboxDispatcher requires a db with .query');
    }
    if (typeof handler !== 'function') {
      throw new TypeError('OutboxDispatcher requires a handler function');
    }
    this.db = db;
    this.handler = handler;
    this.maxAttempts = resolveMaxAttempts(maxAttempts);
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.batchSize = batchSize;
    this.clock = clock;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.logger = logger;
    this.metrics = typeof metrics === 'function' ? metrics : null;
    this.runWithTraceContext = typeof runWithTraceContext === 'function'
      ? runWithTraceContext
      : (carrier, fn) => fn();
  }

  /**
   * Emit a metric. Labels are restricted to the event id and attempt count so
   * no payload or credential material can leak into telemetry.
   */
  emitMetric(name, eventId, attempts) {
    if (!this.metrics) return;
    try {
      this.metrics(name, { eventId, attempts });
    } catch (_) {
      // Metrics must never break dispatch.
    }
  }

  /**
   * Structured log line. Only event id, attempt count and the bound are
   * included; error messages are passed through the logger's own formatting
   * and never include payloads.
   */
  log(level, message, fields) {
    if (!this.logger || typeof this.logger[level] !== 'function') return;
    this.logger[level](message, fields);
  }

  /**
   * Claim a batch of due pending events using SELECT ... FOR UPDATE SKIP LOCKED
   * so concurrent dispatchers do not double-process rows.
   *
   * Rows are claimed in `next_attempt_at ASC, id ASC` order. This is a
   * best-effort ordering hint only: a retried event is re-queued with a later
   * `next_attempt_at` and may be overtaken by newer events for the same
   * aggregate. Consumers must be idempotent on `(eventId, version)`.
   */
  async claimBatch(limit = this.batchSize) {
    const now = nowIso(this.clock);
    const result = await this.db.query(
      `UPDATE outbox_events
          SET status = $1, updated_at = $2
        WHERE id IN (
          SELECT id FROM outbox_events
           WHERE status = $3
             AND next_attempt_at <= $2
           ORDER BY next_attempt_at ASC, id ASC
           LIMIT $4
           FOR UPDATE SKIP LOCKED
        )
        RETURNING *`,
      [OUTBOX_STATUS.PROCESSING, now, OUTBOX_STATUS.PENDING, limit],
    );
    return result.rows;
  }

  /**
   * Dispatch one event through the handler, applying bounded retries.
   * Returns { status, attempts }.
   *
   * Retry policy: on handler failure the event is re-queued as `pending` with
   * `next_attempt_at = now + computeBackoffDelay(attempts)`, until
   * `attempts >= maxAttempts`, at which point it becomes `failed`. Only the
   * error message is persisted/logged — never the payload or trace context.
   */
  async dispatchEvent(event) {
    if (event.status === OUTBOX_STATUS.PROCESSED) {
      this.emitMetric(OUTBOX_METRICS.DISPATCH_SKIPPED, event.id, event.attempts || 0);
      this.log('info', '[outbox] skipping already processed event', {
        eventId: event.id,
        attempts: event.attempts || 0,
      });
      return { status: OUTBOX_STATUS.PROCESSED, attempts: event.attempts || 0, skipped: true };
    }

    const attempts = (event.attempts || 0) + 1;
    this.emitMetric(OUTBOX_METRICS.DISPATCH_ATTEMPT, event.id, attempts);
    const traceContext = traceContextFromRow(event);
    try {
      const handlerEvent = {
        id: event.id,
        eventId: event.id,
        version: event.version,
        aggregateType: event.aggregate_type,
        aggregateId: event.aggregate_id,
        eventType: event.event_type,
        payload: typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload,
        attempts,
        traceContext,
      };
      await this.runWithTraceContext(traceContext, () => this.handler(handlerEvent));

      const processedAt = nowIso(this.clock);
      await this.db.query(
        `UPDATE outbox_events
            SET status = $1, attempts = $2, processed_at = $3, updated_at = $3, last_error = NULL
          WHERE id = $4`,
        [OUTBOX_STATUS.PROCESSED, attempts, processedAt, event.id],
      );
      this.emitMetric(OUTBOX_METRICS.DISPATCH_SUCCESS, event.id, attempts);
      this.log('info', '[outbox] event processed', {
        eventId: event.id,
        attempts,
      });
      return { status: OUTBOX_STATUS.PROCESSED, attempts };
    } catch (err) {
      const message = err && err.message ? String(err.message) : String(err);
      const exhausted = attempts >= this.maxAttempts;
      const updatedAt = nowIso(this.clock);

      if (exhausted) {
        await this.db.query(
          `UPDATE outbox_events
              SET status = $1, attempts = $2, last_error = $3, updated_at = $4
            WHERE id = $5`,
          [OUTBOX_STATUS.FAILED, attempts, message, updatedAt, event.id],
        );
        this.emitMetric(OUTBOX_METRICS.DISPATCH_FAILED, event.id, attempts);
        this.log('error', '[outbox] event failed permanently', {
          eventId: event.id,
          attempts,
          maxAttempts: this.maxAttempts,
          error: message,
        });
        return { status: OUTBOX_STATUS.FAILED, attempts, error: message };
      }

      const delay = computeBackoffDelay(attempts, this.baseDelayMs, this.maxDelayMs);
      const nextAttemptAt = new Date(
        (typeof this.clock === 'function' ? this.clock() : new Date()).getTime() + delay,
      ).toISOString();

      await this.db.query(
        `UPDATE outbox_events
            SET status = $1, attempts = $2, last_error = $3,
                next_attempt_at = $4, updated_at = $5
          WHERE id = $6`,
        [OUTBOX_STATUS.PENDING, attempts, message, nextAttemptAt, updatedAt, event.id],
      );
      if (this.logger && typeof this.logger.warn === 'function') {
        this.logger.warn(
          `[outbox] event ${event.id} attempt ${attempts} failed, retrying in ${delay}ms: ${message}`,
        );
      }
      // Note: `message` is the handler's error message only; payloads and
      // trace context are intentionally excluded from diagnostics.
      return { status: OUTBOX_STATUS.PENDING, attempts, error: message, retryInMs: delay };
    }
  }

  /**
   * Process a single batch. Returns a summary.
   */
  async runOnce() {
    const events = await this.claimBatch();
    const summary = { claimed: events.length, processed: 0, retried: 0, failed: 0 };
    for (const event of events) {
      const outcome = await this.dispatchEvent(event);
      if (outcome.status === OUTBOX_STATUS.PROCESSED) summary.processed += 1;
      else if (outcome.status === OUTBOX_STATUS.FAILED) summary.failed += 1;
      else summary.retried += 1;
    }
    return summary;
  }

  /**
   * Drain due events until no more are claimable. Bounded by maxBatches to
   * avoid unbounded loops in a single tick.
   */
  async drain({ maxBatches = 100 } = {}) {
    const totals = { batches: 0, claimed: 0, processed: 0, retried: 0, failed: 0 };
    for (let i = 0; i < maxBatches; i += 1) {
      const summary = await this.runOnce();
      totals.batches += 1;
      totals.claimed += summary.claimed;
      totals.processed += summary.processed;
      totals.retried += summary.retried;
      totals.failed += summary.failed;
      if (summary.claimed === 0) break;
    }
    return totals;
  }
}

/**
 * Reconciliation report for stuck or failed outbox events.
 *
 * A row is "stuck" when it is still `pending` or `processing` and has not been
 * updated for at least `stuckAfterMs`. Stuck rows are typically the result of a
 * dispatcher crash between claim and completion; operators can reset them to
 * `pending` (with `next_attempt_at = now`) to replay. `failed` rows have
 * exhausted `maxAttempts` and require explicit replay.
 *
 * Returned rows include the stored payload; callers must treat the report as
 * sensitive and avoid logging it verbatim.
 *
 * @param {object} params
 * @param {object} params.db
 * @param {number} [params.stuckAfterMs]  Age after which a processing/pending
 *   event is considered stuck.
 * @param {Function} [params.clock]
 * @returns {Promise<{stuck: object[], failed: object[], counts: object}>}
 */
async function reconcileOutbox({
  db,
  stuckAfterMs = DEFAULT_STUCK_AFTER_MS,
  clock,
}) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('reconcileOutbox requires a db with .query');
  }
  const now = typeof clock === 'function' ? clock() : new Date();
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const stuckBefore = new Date(nowMs - stuckAfterMs).toISOString();

  const stuckResult = await db.query(
    `SELECT * FROM outbox_events
      WHERE status IN ($1, $2)
        AND updated_at <= $3
      ORDER BY updated_at ASC`,
    [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING, stuckBefore],
  );

  const failedResult = await db.query(
    `SELECT * FROM outbox_events
      WHERE status = $1
      ORDER BY updated_at ASC`,
    [OUTBOX_STATUS.FAILED],
  );

  const countsResult = await db.query(
    `SELECT status, COUNT(*)::int AS count
       FROM outbox_events
      GROUP BY status`,
  );

  const counts = {};
  for (const row of countsResult.rows) {
    counts[row.status] = row.count;
  }

  return {
    stuck: stuckResult.rows,
    failed: failedResult.rows,
    counts,
    generatedAt: new Date(nowMs).toISOString(),
  };
}

module.exports = {
  OUTBOX_STATUS,
  OUTBOX_METRICS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_BATCH_SIZE,
  DEFAULT_STUCK_AFTER_MS,
  computeBackoffDelay,
  resolveMaxAttempts,
  parseTraceparent,
  normalizeTracestate,
  extractTraceContext,
  formatTraceparent,
  traceContextFromRow,
  enqueueOutboxEvent,
  OutboxDispatcher,
  reconcileOutbox,
};