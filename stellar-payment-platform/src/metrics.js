const client = require('prom-client');
const { getPoolMetrics } = require('./db-pool-monitor');

// Collect default Node.js metrics (memory, CPU, event loop, etc.)
const collectDefaultMetrics = client.collectDefaultMetrics;
collectDefaultMetrics({ prefix: 'stellar_tags_' });

// Custom counter: total HTTP requests by method, route, status
const httpRequestCounter = new client.Counter({
  name: 'stellar_tags_http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
});

// Custom histogram: request duration in seconds, bucketed for SLO work
// (10ms, 50ms, 100ms, 500ms, 1s, 5s) so p50/p95/p99 latency can be derived.
const httpRequestDuration = new client.Histogram({
  name: 'stellar_tags_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
});

// ---------------------------------------------------------------------------
// Service-level indicator (SLI) metrics.
//
// These back the SLOs documented in docs/operations/slo.md. Label sets are
// deliberately low-cardinality: only route templates, operation names, status
// classes and network identifiers are allowed. User identifiers (Stellar
// addresses, emails, usernames, intent/payment ids) must never be used as
// label values.
// ---------------------------------------------------------------------------

// Status classes collapse concrete HTTP codes so cardinality stays bounded.
const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx'];

/**
 * Maps an HTTP status code to a coarse status class label value.
 * Unknown codes fall back to 'unknown' rather than leaking the raw code.
 */
function statusClass(statusCode) {
  const code = Number(statusCode);
  if (!Number.isFinite(code)) return 'unknown';
  if (code >= 200 && code < 300) return '2xx';
  if (code >= 300 && code < 400) return '3xx';
  if (code >= 400 && code < 500) return '4xx';
  if (code >= 500 && code < 600) return '5xx';
  return 'unknown';
}

// Counter: SLI events for the three user-facing flows. `operation` is a fixed
// enum (e.g. "register", "federation_lookup", "payment_submit") and `status`
// is a status class or outcome enum, never a user-supplied value.
const sliEventsTotal = new client.Counter({
  name: 'stellar_tags_sli_events_total',
  help: 'Service-level indicator events by flow, operation and status class',
  labelNames: ['flow', 'operation', 'status'],
});

// Histogram: end-to-end latency for SLI flows, bucketed for p50/p95/p99.
const sliLatencySeconds = new client.Histogram({
  name: 'stellar_tags_sli_latency_seconds',
  help: 'Latency in seconds for user-facing SLI flows',
  labelNames: ['flow', 'operation', 'status'],
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

// Histogram: time from payment submission to ledger finality, per network.
// `outcome` is a fixed enum: success | failed | timeout | reverted.
const ledgerFinalitySeconds = new client.Histogram({
  name: 'stellar_tags_ledger_finality_seconds',
  help: 'Time from payment submission to ledger finality, by network and outcome',
  labelNames: ['network', 'outcome'],
  buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300],
});

// Gauge: age in seconds of the oldest unreconciled payment intent, per network.
// Set from a periodic reconciliation sweep; never labelled by intent id.
const oldestUnreconciledIntentAgeSeconds = new client.Gauge({
  name: 'stellar_tags_oldest_unreconciled_intent_age_seconds',
  help: 'Age in seconds of the oldest unreconciled payment intent, by network',
  labelNames: ['network'],
});

/**
 * Records one SLI observation for a flow.
 * @param {object} params
 * @param {string} params.flow - e.g. "registration" | "federation" | "payment"
 * @param {string} params.operation - fixed operation enum
 * @param {string|number} params.status - status class or outcome enum
 * @param {number} [params.durationSeconds] - observed latency, if any
 */
function recordSli({ flow, operation, status, durationSeconds } = {}) {
  const labels = {
    flow: flow || 'unknown',
    operation: operation || 'unknown',
    status: typeof status === 'number' ? statusClass(status) : status || 'unknown',
  };
  sliEventsTotal.inc(labels);
  if (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)) {
    sliLatencySeconds.observe(labels, durationSeconds);
  }
}

/**
 * Records submission-to-finality latency for a payment on a network.
 * @param {object} params
 * @param {string} params.network - network identifier (e.g. "testnet")
 * @param {string} params.outcome - success | failed | timeout | reverted
 * @param {number} params.durationSeconds - submission-to-finality duration
 */
function recordLedgerFinality({ network, outcome, durationSeconds } = {}) {
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds)) {
    return;
  }
  ledgerFinalitySeconds.observe(
    { network: network || 'unknown', outcome: outcome || 'unknown' },
    durationSeconds,
  );
}

/**
 * Updates the oldest-unreconciled-intent-age gauge for a network.
 * @param {object} params
 * @param {string} params.network - network identifier
 * @param {number} params.ageSeconds - age of the oldest unreconciled intent
 */
function setOldestUnreconciledIntentAge({ network, ageSeconds } = {}) {
  if (typeof ageSeconds !== 'number' || !Number.isFinite(ageSeconds)) {
    return;
  }
  oldestUnreconciledIntentAgeSeconds.set({ network: network || 'unknown' }, ageSeconds);
}

// The Prisma and Redis clients are created after this module is imported, so
// they are registered later via setMetricsSources and read at scrape time.
let prismaSource = null;
let redisSource = null;

/**
 * Registers the live clients the connection gauges report on. Passing a null
 * client (e.g. Redis with no REDIS_URL) leaves its gauge reporting zero.
 */
function setMetricsSources({ prisma, redisClient } = {}) {
  if (prisma !== undefined) prismaSource = prisma;
  if (redisClient !== undefined) redisSource = redisClient;
}

const EMPTY_POOL = { active: 0, idle: 0, size: 0, waiters: 0 };

// Every pool gauge needs the same snapshot, and prom-client collects them
// concurrently within one scrape. Sharing the in-flight promise keeps that to a
// single $metrics.json() call per scrape instead of one per gauge.
let inFlightPoolRead = null;

function readPoolMetrics() {
  if (!prismaSource) {
    return Promise.resolve(EMPTY_POOL);
  }

  if (!inFlightPoolRead) {
    inFlightPoolRead = getPoolMetrics(prismaSource)
      .then((metrics) => metrics || EMPTY_POOL)
      .finally(() => {
        inFlightPoolRead = null;
      });
  }

  return inFlightPoolRead;
}

// Gauge: database connections currently open in the Prisma pool
const dbPoolConnectionsOpen = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_open',
  help: 'Database connections currently open in the Prisma pool',
  async collect() {
    this.set((await readPoolMetrics()).size);
  },
});

// Gauge: open connections currently executing a query
const dbPoolConnectionsBusy = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_busy',
  help: 'Database connections currently executing a query',
  async collect() {
    this.set((await readPoolMetrics()).active);
  },
});

// Gauge: open connections not currently in use
const dbPoolConnectionsIdle = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_idle',
  help: 'Database connections open but not currently in use',
  async collect() {
    this.set((await readPoolMetrics()).idle);
  },
});

// Gauge: queries queued because every pooled connection is busy
const dbPoolQueriesWaiting = new client.Gauge({
  name: 'stellar_tags_db_pool_queries_waiting',
  help: 'Queries queued waiting for a free database connection',
  async collect() {
    this.set((await readPoolMetrics()).waiters);
  },
});

// Gauge: the shared Redis client holds a single connection, so this reports 1
// while that connection is ready for commands and 0 otherwise.
const redisConnectionsActive = new client.Gauge({
  name: 'stellar_tags_redis_connections_active',
  help: 'Redis connections ready to accept commands (0 when unconfigured or disconnected)',
  collect() {
    this.set(redisSource?.isReady ? 1 : 0);
  },
});

// --- Webhook queue health -------------------------------------------------
// These metrics back the operational dashboard for the webhook delivery queue.
// They are updated by the webhook worker / admin DLQ route via the helpers
// below rather than collected at scrape time, so a scrape never triggers a
// database query. All label values are bounded (status/outcome enums only).

// Gauge: age in seconds of the oldest webhook event still pending delivery.
// Reported as 0 when the queue is empty so the dashboard shows a flat line
// instead of a gap.
const webhookQueueOldestPendingAge = new client.Gauge({
  name: 'stellar_tags_webhook_queue_oldest_pending_age_seconds',
  help: 'Age in seconds of the oldest webhook event still pending delivery (0 when empty)',
});

// Histogram: number of delivery attempts made for an event before it was
// delivered or moved to the DLQ. Buckets are bounded to a small set of attempt
// counts so the dashboard can render an attempt distribution without
// unbounded cardinality.
const webhookDeliveryAttempts = new client.Histogram({
  name: 'stellar_tags_webhook_delivery_attempts',
  help: 'Number of delivery attempts per webhook event',
  buckets: [1, 2, 3, 5, 8, 13, 21],
});

// Histogram: end-to-end delivery latency in seconds, from event enqueue to
// successful delivery. Buckets mirror the HTTP latency SLOs plus a longer tail
// for retried deliveries.
const webhookDeliveryLatency = new client.Histogram({
  name: 'stellar_tags_webhook_delivery_latency_seconds',
  help: 'Webhook delivery latency in seconds from enqueue to successful delivery',
  buckets: [0.1, 0.5, 1, 5, 30, 60, 300],
});

// Gauge: age in seconds of the oldest event sitting in the dead-letter queue.
// Reported as 0 when the DLQ is empty.
const webhookDlqOldestAge = new client.Gauge({
  name: 'stellar_tags_webhook_dlq_oldest_age_seconds',
  help: 'Age in seconds of the oldest webhook event in the dead-letter queue (0 when empty)',
});

// --- Per-destination webhook concurrency & Retry-After ---------------------
// These back the per-destination delivery concurrency limiter and the
// Retry-After honoring logic. `destination` must be a bounded, non-sensitive
// identifier (e.g. a short hash of the endpoint URL or the endpoint id) and
// never the full URL, which may embed credentials or query tokens.

// Gauge: number of webhook deliveries currently in flight per destination.
const webhookDestinationInFlight = new client.Gauge({
  name: 'stellar_tags_webhook_destination_in_flight',
  help: 'Webhook deliveries currently in flight per destination',
  labelNames: ['destination'],
});

// Counter: deliveries deferred or requeued because the destination was at its
// concurrency limit. `reason` is a fixed enum: concurrency_limit | retry_after.
const webhookDeliveryDeferredTotal = new client.Counter({
  name: 'stellar_tags_webhook_delivery_deferred_total',
  help: 'Webhook deliveries deferred or requeued before an attempt',
  labelNames: ['destination', 'reason'],
});

// Counter: retries whose delay was taken from the receiver's Retry-After
// header rather than the default exponential backoff.
const webhookRetryAfterHonoredTotal = new client.Counter({
  name: 'stellar_tags_webhook_retry_after_honored_total',
  help: 'Webhook retries scheduled using the receiver Retry-After header',
  labelNames: ['destination'],
});

const WEBHOOK_DEFER_REASONS = Object.freeze(['concurrency_limit', 'retry_after']);

/**
 * Normalizes a destination identifier for use as a metric label. Callers are
 * expected to pass an already-hashed or opaque id; this only guards against
 * empty values and trims overly long strings so cardinality stays bounded.
 */
function normalizeWebhookDestination(destination) {
  if (typeof destination !== 'string') return 'unknown';
  const trimmed = destination.trim();
  if (!trimmed) return 'unknown';
  return trimmed.length > 64 ? trimmed.slice(0, 64) : trimmed;
}

/**
 * Sets the in-flight delivery gauge for a destination. Negative or non-finite
 * values are clamped to 0.
 */
function setWebhookDestinationInFlight({ destination, inFlight } = {}) {
  const value = Number(inFlight);
  webhookDestinationInFlight.set(
    { destination: normalizeWebhookDestination(destination) },
    Number.isFinite(value) && value > 0 ? value : 0,
  );
}

/**
 * Increments the deferred-delivery counter for a destination. Unknown reasons
 * are ignored so a typo cannot create unbounded label values.
 */
function recordWebhookDeliveryDeferred({ destination, reason } = {}) {
  if (!WEBHOOK_DEFER_REASONS.includes(reason)) return;
  webhookDeliveryDeferredTotal.inc({
    destination: normalizeWebhookDestination(destination),
    reason,
  });
}

/**
 * Increments the Retry-After-honored counter for a destination.
 */
function recordWebhookRetryAfterHonored({ destination } = {}) {
  webhookRetryAfterHonoredTotal.inc({
    destination: normalizeWebhookDestination(destination),
  });
}

// --- Outbox retry metrics -------------------------------------------------
// These back the operational dashboard and alerts for the transactional
// outbox. Retries are bounded per event by the outbox worker; once an event
// exhausts its retry budget it is parked as dead-lettered so an operator can
// inspect and replay it. All label values are bounded enums (event type and
// outcome) — event ids, payloads and recipient data must never be labels.

// Counter: outbox delivery attempts by event type and outcome. `outcome` is a
// fixed enum: success | retry | dead_letter | skipped.
const outboxDeliveryAttemptsTotal = new client.Counter({
  name: 'stellar_tags_outbox_delivery_attempts_total',
  help: 'Outbox delivery attempts by event type and outcome',
  labelNames: ['event_type', 'outcome'],
});

// Counter: outbox events that exhausted their retry budget and were parked as
// dead-lettered, by event type. Kept separate from the attempts counter so
// alerting can fire on terminal failures without summing outcomes.
const outboxDeadLetteredTotal = new client.Counter({
  name: 'stellar_tags_outbox_dead_lettered_total',
  help: 'Outbox events that exhausted their retry budget and were dead-lettered, by event type',
  labelNames: ['event_type'],
});

// Gauge: number of outbox events currently parked in the dead-letter state.
// Updated by the outbox worker after each sweep; reported as 0 when empty.
const outboxDeadLetteredEvents = new client.Gauge({
  name: 'stellar_tags_outbox_dead_lettered_events',
  help: 'Outbox events currently parked as dead-lettered (0 when empty)',
});

// Gauge: age in seconds of the oldest dead-lettered outbox event, clamped to 0
// when the dead-letter set is empty so dashboards show a flat line.
const outboxDeadLetteredOldestAge = new client.Gauge({
  name: 'stellar_tags_outbox_dead_lettered_oldest_age_seconds',
  help: 'Age in seconds of the oldest dead-lettered outbox event (0 when empty)',
});

const OUTBOX_OUTCOMES = Object.freeze({
  success: 'success',
  retry: 'retry',
  dead_letter: 'dead_letter',
  skipped: 'skipped',
});

/**
 * Records one outbox delivery attempt. Unknown outcomes are collapsed to
 * 'unknown' and a missing event type to 'unknown' so a bad caller cannot
 * create unbounded label cardinality.
 * @param {object} params
 * @param {string} params.eventType - bounded outbox event type enum
 * @param {string} params.outcome - success | retry | dead_letter | skipped
 */
function recordOutboxDeliveryAttempt({ eventType, outcome } = {}) {
  const outcomeLabel = Object.prototype.hasOwnProperty.call(OUTBOX_OUTCOMES, outcome)
    ? OUTBOX_OUTCOMES[outcome]
    : 'unknown';
  outboxDeliveryAttemptsTotal.inc({
    event_type: eventType || 'unknown',
    outcome: outcomeLabel,
  });
}

/**
 * Records that an outbox event exhausted its retry budget and was parked as
 * dead-lettered.
 * @param {object} params
 * @param {string} params.eventType - bounded outbox event type enum
 */
function recordOutboxDeadLettered({ eventType } = {}) {
  outboxDeadLetteredTotal.inc({ event_type: eventType || 'unknown' });
}

/**
 * Publishes the current dead-letter backlog size and the age of the oldest
 * dead-lettered event. Negative or non-finite inputs are clamped to 0.
 * @param {object} params
 * @param {number} params.count - number of dead-lettered events
 * @param {number} [params.oldestAgeSeconds] - age of the oldest dead-lettered event
 */
function setOutboxDeadLetterBacklog({ count, oldestAgeSeconds } = {}) {
  const countValue = Number(count);
  outboxDeadLetteredEvents.set(Number.isFinite(countValue) && countValue > 0 ? countValue : 0);

  if (oldestAgeSeconds !== undefined && oldestAgeSeconds !== null) {
    const ageValue = Number(oldestAgeSeconds);
    outboxDeadLetteredOldestAge.set(Number.isFinite(ageValue) && ageValue > 0 ? ageValue : 0);
  }
}

// --- Canary rollout metrics ----------------------------------------------
// These back the automated canary promotion/rollback gate. Every series is
// labelled by the release version (a bounded, operator-supplied identifier
// such as "v1.4.2" or a git SHA) so the gate can compare the canary cohort
// against the stable cohort over the evaluation window. User identifiers must
// never be used as label values here.

// Counter: requests handled by a release version, split by status class.
const canaryRequestsTotal = new client.Counter({
  name: 'stellar_tags_canary_requests_total',
  help: 'HTTP requests handled per release version, by status class',
  labelNames: ['version', 'status'],
});

// Histogram: request latency per release version, bucketed for p95/p99.
const canaryRequestDuration = new client.Histogram({
  name: 'stellar_tags_canary_request_duration_seconds',
  help: 'HTTP request duration in seconds per release version',
  labelNames: ['version'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

// Gauge: current error rate (0..1) observed for a release version over the
// most recent evaluation window. Set by the canary gate evaluator.
const canaryErrorRate = new client.Gauge({
  name: 'stellar_tags_canary_error_rate',
  help: 'Observed error rate (0..1) for a release version over the evaluation window',
  labelNames: ['version'],
});

// Gauge: current p95 latency in seconds for a release version over the most
// recent evaluation window. Set by the canary gate evaluator.
const canaryP95LatencySeconds = new client.Gauge({
  name: 'stellar_tags_canary_p95_latency_seconds',
  help: 'Observed p95 latency in seconds for a release version over the evaluation window',
  labelNames: ['version'],
});

// Gauge: traffic share (0..1) currently routed to a release version.
const canaryTrafficShare = new client.Gauge({
  name: 'stellar_tags_canary_traffic_share',
  help: 'Fraction of traffic (0..1) currently routed to a release version',
  labelNames: ['version'],
});

// Gauge: gate state for a release version, encoded as an enum:
// 0 = pending, 1 = promoting, 2 = promoted, 3 = rolled_back, 4 = halted.
const canaryGateState = new client.Gauge({
  name: 'stellar_tags_canary_gate_state',
  help: 'Canary gate state per release version (0=pending,1=promoting,2=promoted,3=rolled_back,4=halted)',
  labelNames: ['version'],
});

const CANARY_GATE_STATES = Object.freeze({
  pending: 0,
  promoting: 1,
  promoted: 2,
  rolled_back: 3,
  halted: 4,
});

/**
 * Records one canary request observation for a release version.
 * @param {object} params
 * @param {string} params.version - release version identifier
 * @param {string|number} params.status - HTTP status code or status class
 * @param {number} [params.durationSeconds] - observed latency, if any
 */
function recordCanaryRequest({ version, status, durationSeconds } = {}) {
  const versionLabel = version || 'unknown';
  const statusLabel =
    typeof status === 'number' ? statusClass(status) : status || 'unknown';
  canaryRequestsTotal.inc({ version: versionLabel, status: statusLabel });
  if (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)) {
    canaryRequestDuration.observe({ version: versionLabel }, durationSeconds);
  }
}

/**
 * Publishes the evaluated indicators for a release version. Values are
 * clamped to sane ranges so a bad evaluator input never produces a
 * misleading gauge.
 * @param {object} params
 * @param {string} params.version - release version identifier
 * @param {number} [params.errorRate] - observed error rate (0..1)
 * @param {number} [params.p95LatencySeconds] - observed p95 latency
 * @param {number} [params.trafficShare] - traffic share (0..1)
 */
function setCanaryIndicators({ version, errorRate, p95LatencySeconds, trafficShare } = {}) {
  const versionLabel = version || 'unknown';

  if (typeof errorRate === 'number' && Number.isFinite(errorRate)) {
    canaryErrorRate.set({ version: versionLabel }, Math.min(Math.max(errorRate, 0), 1));
  }
  if (typeof p95LatencySeconds === 'number' && Number.isFinite(p95LatencySeconds)) {
    canaryP95LatencySeconds.set(
      { version: versionLabel },
      Math.max(p95LatencySeconds, 0),
    );
  }
  if (typeof trafficShare === 'number' && Number.isFinite(trafficShare)) {
    canaryTrafficShare.set(
      { version: versionLabel },
      Math.min(Math.max(trafficShare, 0), 1),
    );
  }
}

/**
 * Publishes the gate state for a release version. Unknown states are ignored
 * so a typo cannot silently reset a gate to "pending".
 * @param {object} params
 * @param {string} params.version - release version identifier
 * @param {string} params.state - pending | promoting | promoted | rolled_back | halted
 */
function setCanaryGateState({ version, state } = {}) {
  if (!Object.prototype.hasOwnProperty.call(CANARY_GATE_STATES, state)) {
    return;
  }
  canaryGateState.set({ version: version || 'unknown' }, CANARY_GATE_STATES[state]);
}

/**
 * Records the age of the oldest pending webhook event. Negative or non-finite
 * inputs are clamped to 0 so a clock skew never produces a misleading spike.
 */
function observeWebhookOldestPendingAge(seconds) {
  const value = Number(seconds);
  webhookQueueOldestPendingAge.set(Number.isFinite(value) && value > 0 ? value : 0);
}

/**
 * Records the age of the oldest dead-lettered webhook event, clamped like the
 * pending-age gauge.
 */
function observeWebhookDlqOldestAge(seconds) {
  const value = Number(seconds);
  webhookDlqOldestAge.set(Number.isFinite(value) && value > 0 ? value : 0);
}

/**
 * Records the attempt count and (on success) the delivery latency for a single
 * webhook event. Attempts below 1 are clamped to 1 so the histogram always
 * observes a valid bucket. Latency is only observed when provided and finite.
 */
function observeWebhookDelivery({ attempts, latencySeconds } = {}) {
  const attemptValue = Number(attempts);
  webhookDeliveryAttempts.observe(
    Number.isFinite(attemptValue) && attemptValue >= 1 ? attemptValue : 1
  );

  if (latencySeconds !== undefined && latencySeconds !== null) {
    const latencyValue = Number(latencySeconds);
    if (Number.isFinite(latencyValue) && latencyValue >= 0) {
      webhookDeliveryLatency.observe(latencyValue);
    }
  }
}

/**
 * Express middleware that tracks request count and latency.
 * Attach to app BEFORE route handlers.
 */
function metricsMiddleware(req, res, next) {
  const start = Date.now();

  res.on('finish', () => {
    const duration = (Date.now() - start) / 1000;
    // Normalize the route label: use the matched route template from
    // req.route.path (e.g. "/users/:username/activity") so concrete parameter
    // values never become label values, include the router mount prefix
    // (e.g. "/api/v1"), and collapse unmatched/404 paths to "unknown" so label
    // cardinality stays bounded even under arbitrary-path probing.
    const route = req.route?.path
      ? `${req.baseUrl || ''}${req.route.path}`
      : 'unknown';
    const labels = {
      method: req.method,
      route,
      status_code: res.statusCode.toString(),
    };

    httpRequestCounter.inc(labels);
    httpRequestDuration.observe(labels, duration);
  });

  next();
}

/**
 * Returns Prometheus-format metrics as a string.
 */
async function getMetrics() {
  return client.register.metrics();
}

/**
 * Returns the content type for Prometheus scraping.
 */
function getContentType() {
  return client.register.contentType;
}

module.exports = {
  metricsMiddleware,
  getMetrics,
  getContentType,
  setMetricsSources,
  dbPoolConnectionsOpen,
  dbPoolConnectionsBusy,
  dbPoolConnectionsIdle,
  dbPoolQueriesWaiting,
  redisConnectionsActive,
  // SLI / SLO metrics
  STATUS_CLASSES,
  statusClass,
  recordSli,
  recordLedgerFinality,
  setOldestUnreconciledIntentAge,
  sliEventsTotal,
  sliLatencySeconds,
  ledgerFinalitySeconds,
  oldestUnreconciledIntentAgeSeconds,
  // Outbox retry metrics
  OUTBOX_OUTCOMES,
  outboxDeliveryAttemptsTotal,
  outboxDeadLetteredTotal,
  outboxDeadLetteredEvents,
  outboxDeadLetteredOldestAge,
  recordOutboxDeliveryAttempt,
  recordOutboxDeadLettered,
  setOutboxDeadLetterBacklog,
  // Webhook concurrency / Retry-After metrics
  WEBHOOK_DEFER_REASONS,
  webhookDestinationInFlight,
  webhookDeliveryDeferredTotal,
  webhookRetryAfterHonoredTotal,
  setWebhookDestinationInFlight,
  recordWebhookDeliveryDeferred,
  recordWebhookRetryAfterHonored,
  // Canary rollout metrics
  CANARY_GATE_STATES,
  canaryRequestsTotal,
  canaryRequestDuration,
  canaryErrorRate,
  canaryP95LatencySeconds,
  canaryTrafficShare,
  canaryGateState,
  recordCanaryRequest,
  setCanaryIndicators,
  setCanaryGateState,
};
