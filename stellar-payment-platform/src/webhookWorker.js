const crypto = require('crypto');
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
const WEBHOOK_RETRY_JITTER = 0.1;

// Deprecated alias header; scheduled for removal.
const WEBHOOK_SIGNATURE_ALIAS_HEADER = 'X-Stellar-Tags-Signature';
const WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION = 'v2.0.0';
const WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE = '2025-12-31';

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

// Per-destination in-flight delivery counters. Keyed by normalized destination
// (webhook URL) so a single slow or failing endpoint cannot monopolize the
// worker's global concurrency.
const inFlightByDestination = new Map();

const normalizeDestination = (webhook) => {
  const raw = typeof webhook === 'string' ? webhook : webhook?.url;
  if (typeof raw !== 'string' || raw.trim() === '') return 'unknown';
  try {
    const parsed = new URL(raw.trim());
    // Normalize scheme/host casing and drop default ports; keep the path so
    // distinct endpoints on the same host are bounded independently.
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${parsed.pathname}`;
  } catch {
    return raw.trim();
  }
};

const getDestinationInFlight = (destination) => inFlightByDestination.get(destination) || 0;

const isDestinationAtCapacity = (destination) =>
  getDestinationInFlight(destination) >= WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION;

const acquireDestinationSlot = (destination) => {
  inFlightByDestination.set(destination, getDestinationInFlight(destination) + 1);
};

const releaseDestinationSlot = (destination) => {
  const current = getDestinationInFlight(destination);
  if (current <= 1) {
    inFlightByDestination.delete(destination);
  } else {
    inFlightByDestination.set(destination, current - 1);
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

  return null;
};

const sendWebhook = async (url, payload, secret) => {
  // ── SSRF guard ─────────────────────────────────────────────────────────────
  // Reject non-HTTPS schemes and private/loopback IP targets before opening
  // any connection, so the worker cannot be used as an SSRF proxy.
  const ssrfError = detectSsrfTarget(url);
  if (ssrfError) {
    throw Object.assign(new Error(ssrfError), { code: 'SSRF_BLOCKED' });
  }
  // ── end SSRF guard ─────────────────────────────────────────────────────────

  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = computeSignature(secret, timestamp, rawBody);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Canonical signature header — always sent.
        'X-Webhook-Signature': signature,
        // Deprecated alias kept for backward compatibility.
        // Scheduled for removal in ${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION}
        // (${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE}). See docs/webhook-signature-verification.md.
        [WEBHOOK_SIGNATURE_ALIAS_HEADER]: signature,
        'X-Webhook-Timestamp': timestamp,
        // Deprecation notice surfaced to the receiving server.
        Deprecation: `X-Stellar-Tags-Signature; removal-version=${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION}; removal-date=${WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE}`,
      },
      body: rawBody,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Webhook responded with HTTP ${response.status}`);
    }
    return { ok: true };
  } finally {
    clearTimeout(timeoutId);
  }
};

const markWebhookSuccess = async (prisma, poolRunFn, webhookId, now) => {
  try {
    await prisma.webhook.update({
      where: { id: webhookId },
      data: { lastSentAt: now, failingSince: null },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    await poolRunFn(
      'UPDATE webhooks SET last_sent_at = $1, failing_since = NULL WHERE id = $2',
      [now.toISOString(), webhookId],
    );
  }
};

const markWebhookFailure = async (prisma, poolRunFn, webhookId, now) => {
  try {
    const current = await prisma.webhook.findUnique({
      where: { id: webhookId },
      select: { failingSince: true },
    });
    await prisma.webhook.update({
      where: { id: webhookId },
      data: {
        lastSentAt: now,
        failingSince: current?.failingSince || now,
      },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    await poolRunFn(
      `UPDATE webhooks
       SET last_sent_at = $1, failing_since = COALESCE(failing_since, $2)
       WHERE id = $3`,
      [now.toISOString(), now.toISOString(), webhookId],
    );
  }
};

/**
 * Apply a payment intent status transition driven by a webhook event.
 *
 * All writes go through the guarded helper so illegal state machine jumps
 * (e.g. COMPLETED -> PROCESSING) are rejected with ApiError('CONFLICT')
 * instead of silently corrupting the payment record.
 *
 * @param {object} params
 * @param {object} params.prisma
 * @param {string} params.paymentIntentId
 * @param {string} params.nextStatus
 * @param {object} [params.data] extra fields to persist alongside the status
 * @returns {Promise<object>} the updated payment intent
 */
const applyWebhookPaymentIntentStatus = async ({
  prisma,
  paymentIntentId,
  nextStatus,
  data = {},
}) => {
  if (!paymentIntentId) {
    throw new Error('paymentIntentId is required to update payment intent status');
  }
  if (!Object.prototype.hasOwnProperty.call(VALID_TRANSITIONS, nextStatus)) {
    throw new Error(`Unknown payment intent status: ${nextStatus}`);
  }

  return updatePaymentIntentStatus(prisma, paymentIntentId, nextStatus, data);
};

const processWebhookJob = async (job, { prisma, poolRunFn }) => {
  const { webhook, payload } = job.data;
  const now = new Date();
  const attemptNumber = (job.attemptsMade || 0) + 1;
  const startedAt = Date.now();

  // Metric updates are best-effort: a Redis/DB outage must never break delivery.
  const safeRecordAttempt = async (outcome) => {
    try {
      await recordWebhookAttempt({ attempt: attemptNumber, outcome });
    } catch (metricError) {
      logger.warn(`[webhook-worker] Failed to record attempt metric: ${metricError.message}`);
    }
  };

  try {
    await sendWebhook(webhook.url, payload, webhook.secret);
  } catch (error) {
    try {
      await markWebhookFailure(prisma, poolRunFn, webhook.id, now);
    } catch (databaseError) {
      logger.error(
        `[webhook-worker] Failed to mark failure for webhook ${webhook.id}: ${databaseError.message}`,
      );
    }
    await safeRecordAttempt('failure');
    throw error;
  }

  try {
    await observeWebhookDeliveryLatency(Date.now() - startedAt);
  } catch (metricError) {
    logger.warn(`[webhook-worker] Failed to record latency metric: ${metricError.message}`);
  }
  await safeRecordAttempt('success');

  try {
    await markWebhookSuccess(prisma, poolRunFn, webhook.id, now);
  } catch (databaseError) {
    logger.error(
      `[webhook-worker] Failed to mark success for webhook ${webhook.id}: ${databaseError.message}`,
    );
  }

  logger.info(
    `[webhook-worker] Delivered event=${payload.event_id} webhook=${webhook.id} attempt=${job.attemptsMade + 1}`,
  );

  // If the event carries a payment intent status transition, apply it through
  // the guarded helper so illegal jumps are rejected with a CONFLICT error.
  const intentUpdate = payload?.data?.payment_intent;
  if (intentUpdate && intentUpdate.id && intentUpdate.status) {
    try {
      await applyWebhookPaymentIntentStatus({
        prisma,
        paymentIntentId: intentUpdate.id,
        nextStatus: intentUpdate.status,
        data: intentUpdate.data || {},
      });
      logger.info(
        `[webhook-worker] Payment intent ${intentUpdate.id} transitioned to ${intentUpdate.status}`,
      );
    } catch (error) {
      logger.error(
        `[webhook-worker] Rejected payment intent ${intentUpdate.id} transition to ${intentUpdate.status}: ${error.message}`,
      );
      throw error;
    }
  }
};

const getWebhookQueue = () => {
  if (!webhookQueue) {
    queueConnection = createRedisConnection();
    webhookQueue = new Queue(WEBHOOK_QUEUE_NAME, { connection: queueConnection });
    webhookQueue.on('error', (error) => {
      logger.error(`[webhook-queue] Redis error: ${error.message}`);
    });
  }
  return webhookQueue;
};

const isDraining = () => draining;

const trackInFlightJob = (promise) => {
  inFlightJobs.add(promise);
  const settle = () => {
    inFlightJobs.delete(promise);
    if (inFlightJobs.size === 0 && inFlightDrainResolvers.length > 0) {
      const resolvers = inFlightDrainResolvers;
      inFlightDrainResolvers = [];
      resolvers.forEach((resolve) => resolve());
    }
  };
  promise.then(settle, settle);
  return promise;
};

/**
 * Wait for all currently in-flight webhook jobs to settle, bounded by
 * `timeoutMs`. Resolves with `{ drained: boolean, remaining: number }`.
 */
const awaitInFlightJobs = (timeoutMs) => {
  if (inFlightJobs.size === 0) {
    return Promise.resolve({ drained: true, remaining: 0 });
  }

  return new Promise((resolve) => {
    let timer;
    const onDrained = () => {
      clearTimeout(timer);
      resolve({ drained: true, remaining: 0 });
    };
    inFlightDrainResolvers.push(onDrained);

    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timer = setTimeout(() => {
        inFlightDrainResolvers = inFlightDrainResolvers.filter((r) => r !== onDrained);
        resolve({ drained: false, remaining: inFlightJobs.size });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  });
};

const startWebhookWorker = ({ prisma, poolRunFn }) => {
  if (webhookWorker) return webhookWorker;

  workerConnection = createRedisConnection();
  webhookWorker = new Worker(
    WEBHOOK_QUEUE_NAME,
    async (job) => {
      // Refuse to start new work once draining has begun.
      if (draining) {
        throw new Error('Webhook worker is shutting down; job not processed');
      }

      const destination = normalizeDestination(job?.data?.webhook);

      // Per-destination concurrency cap: if this destination already has the
      // maximum number of in-flight deliveries, defer the job back to the
      // queue with a short delay instead of dropping it. Deferring does not
      // consume an attempt, so retry/backoff and idempotency semantics are
      // preserved.
      if (isDestinationAtCapacity(destination)) {
        logger.info(
          `[webhook-worker] Throttling delivery job=${job?.id || 'unknown'} destination=${destination} ` +
          `inFlight=${getDestinationInFlight(destination)} cap=${WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION}`,
        );
        await job.moveToDelayed(Date.now() + WEBHOOK_DESTINATION_DEFER_MS, job.token);
        return { deferred: true, destination };
      }

      acquireDestinationSlot(destination);
      try {
        return await trackInFlightJob(processWebhookJob(job, { prisma, poolRunFn }));
      } finally {
        releaseDestinationSlot(destination);
      }
    },
    {
      connection: workerConnection,
      concurrency: WEBHOOK_WORKER_CONCURRENCY,
    },
  );

  webhookWorker.on('failed', async (job, error) => {
    const maxAttempts = job?.opts?.attempts || MAX_WEBHOOK_ATTEMPTS;
    const attemptsMade = job?.attemptsMade || 1;

    if (attemptsMade >= maxAttempts && job?.data?.webhook) {
      logger.error(`[webhook-worker] Delivery failed job=${job?.id || 'unknown'}: ${error.message}; retries exhausted (${attemptsMade}/${maxAttempts})`);
      try {
        await moveToDLQ(prisma, poolRunFn, job.data.webhook);
      } catch (dlqErr) {
        logger.error(`[webhook-worker] Failed to move webhook ${job.data.webhook.id} to DLQ: ${dlqErr.message}`);
      }
    } else {
      const nextDelayMs = computeRetryDelay(attemptsMade + 1);
      logger.error(
        `[webhook-worker] Delivery failed job=${job?.id || 'unknown'}: ${error.message}; ` +
        `retry scheduled in ${nextDelayMs}ms (${attemptsMade}/${maxAttempts})`,
      );
    }

    // Refresh queue-health gauges (oldest pending, DLQ age). Best-effort only.
    try {
      await refreshWebhookQueueHealth({ prisma, poolRunFn, queue: webhookQueue });
    } catch (metricError) {
      logger.warn(`[webhook-worker] Failed to refresh queue health metrics: ${metricError.message}`);
    }
  });

  webhookWorker.on('error', (error) => {
    logger.error(`[webhook-worker] Redis error: ${error.message}`);
  });

  webhookWorker.on('completed', async () => {
    // Keep gauges fresh after successful deliveries as well. Best-effort only.
    try {
      await refreshWebhookQueueHealth({ prisma, poolRunFn, queue: webhookQueue });
    } catch (metricError) {
      logger.warn(`[webhook-worker] Failed to refresh queue health metrics: ${metricError.message}`);
    }
  });

  logger.info(
    `[webhook-worker] Started queue=${WEBHOOK_QUEUE_NAME} concurrency=${WEBHOOK_WORKER_CONCURRENCY}`,
  );
  return webhookWorker;
};

const buildJobId = (webhookId, eventId) => {
  return crypto.createHash('sha256').update(`${webhookId}:${eventId}`).digest('hex');
};

const enqueueWebhookDelivery = async (webhook, payload, queue = getWebhookQueue()) => {
  if (draining) {
    logger.warn(
      `[webhook-queue] Refusing to enqueue event=${payload?.event_id} webhook=${webhook?.id}: worker is draining`,
    );
    return null;
  }
  return queue.add(
    'deliver',
    { webhook, payload },
    {
      ...WEBHOOK_JOB_OPTIONS,
      backoff: { ...WEBHOOK_JOB_OPTIONS.backoff },
      jobId: buildJobId(webhook.id, payload.event_id),
    },
  );
};

const formatAsset = (payment) => {
  if (!payment || payment.asset_type === 'native') return 'native';
  return `${payment.asset_code}:${payment.asset_issuer}`;
};

const buildPaymentWebhookPayload = (payment, recipientAddress) => ({
  event: 'payment.received',
  event_id: `${payment.transaction_hash || ''}-${payment.id || crypto.randomBytes(8).toString('hex')}`,
  timestamp: new Date().toISOString(),
  network: process.env.HORIZON_NETWORK || 'testnet',
  data: {
    transaction_hash: payment.transaction_hash || null,
    from: payment.from || null,
    to: recipientAddress,
    amount: payment.amount || null,
    asset: formatAsset(payment),
    asset_type: payment.asset_type || 'native',
    asset_code: payment.asset_code || null,
    asset_issuer: payment.asset_issuer || null,
    created_at: payment.created_at || null,
    paging_token: payment.paging_token || null,
    metadata: payment.metadata ?? null,
  },
});

/**
 * Dispatch payment webhooks.
 *
 * When `prisma` is provided the domain event is first persisted to the
 * transactional outbox (versioned row) so it survives crashes and can be
 * reconciled. The outbox row is then dispatched (bounded retries) and, on
 * success, the legacy BullMQ delivery is enqueued for each subscribed webhook.
 *
 * Passing `{ outboxOnly: true }` skips the BullMQ enqueue entirely, which is
 * useful when the outbox dispatcher itself performs the HTTP delivery.
 */
const dispatchPaymentWebhooks = async ({
  prisma,
  poolGetFn,
  payment,
  queue,
  outboxOnly = false,
  tx,
}) => {
  if (!payment || (payment.type !== 'payment' && payment.type_i !== 1)) return;

  const recipientAddress = payment.to;
  if (!recipientAddress) return;

  const webhooks = await fetchWebhooksForAddress(prisma, poolGetFn, recipientAddress);
  if (!webhooks.length) return;

  const payload = buildPaymentWebhookPayload(payment, recipientAddress);

  const subscribedWebhooks = webhooks.filter((webhook) => {
    if (!webhookEventMatches(webhook, payload.event)) {
      logger.info(`[webhook-worker] Skipping webhook id=${webhook.id} url=${webhook.url} for event=${payload.event} due to subscription filter`);
      return false;
    }
    return true;
  });

  if (!subscribedWebhooks.length) return;

  // ── Transactional outbox ────────────────────────────────────────────────
  // Persist the domain event in the same transaction as the domain change so
  // it is never lost if the process crashes before the queue enqueue.
  let outboxEvent = null;
  if (prisma) {
    try {
      outboxEvent = await enqueueOutboxEvent(prisma, {
        eventType: payload.event,
        aggregateType: 'payment',
        aggregateId: payment.id || payment.transaction_hash || payload.event_id,
        payload: {
          ...payload,
          webhook_ids: subscribedWebhooks.map((w) => w.id),
        },
        tx,
      });
      logger.info(
        `[outbox] Persisted event=${payload.event_id} outbox_id=${outboxEvent?.id} version=${outboxEvent?.version}`,
      );
    } catch (error) {
      logger.error(`[outbox] Failed to persist event=${payload.event_id}: ${error.message}`);
      throw error;
    }
  }

  if (outboxOnly) return outboxEvent;

  const deliveryQueue = queue || getWebhookQueue();
  await Promise.all(subscribedWebhooks.map(async (webhook) => {
    await enqueueWebhookDelivery(webhook, payload, deliveryQueue);
    logger.info(
      `[webhook-queue] Enqueued event=${payload.event_id} webhook=${webhook.id} recipient=${recipientAddress}`,
    );
  }));

  return outboxEvent;
};

/**
 * Process a single outbox row: deliver to every subscribed webhook and mark
 * the row processed. Redeliveries are idempotent because BullMQ job ids are
 * derived from (webhookId, eventId) and the outbox row is only marked
 * processed once all deliveries are enqueued.
 */
const processOutboxEvent = async (prisma, poolRunFn, event, { queue } = {}) => {
  if (!event) return { ok: false, error: 'missing outbox event' };
  if (event.status === OUTBOX_STATUS.PROCESSED) {
    logger.info(`[outbox] Skipping already-processed event=${event.id} version=${event.version}`);
    return { ok: true, skipped: true };
  }

  const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
  const webhookIds = Array.isArray(payload?.webhook_ids) ? payload.webhook_ids : null;

  try {
    const webhooks = await prisma.webhook.findMany({
      where: webhookIds ? { id: { in: webhookIds } } : undefined,
      select: { id: true, username: true, url: true, secret: true, events: true, failingSince: true },
    });

    const deliveryQueue = queue || getWebhookQueue();
    await Promise.all((webhooks || []).map(async (webhook) => {
      if (!webhookEventMatches(webhook, payload.event)) return;
      await enqueueWebhookDelivery(webhook, payload, deliveryQueue);
    }));

    await markOutboxProcessed(prisma, poolRunFn, event.id);
    logger.info(`[outbox] Processed event=${event.id} version=${event.version}`);
    return { ok: true };
  } catch (error) {
    await markOutboxFailed(prisma, poolRunFn, event.id, error.message);
    logger.error(`[outbox] Failed event=${event.id} version=${event.version}: ${error.message}`);
    return { ok: false, error: error.message };
  }
};

/**
 * Drain a batch of pending outbox rows with bounded retries.
 */
const dispatchPendingOutboxEvents = async (prisma, poolRunFn, { limit = 50, queue } = {}) => {
  return dispatchOutboxBatch(prisma, poolRunFn, {
    limit,
    maxAttempts: MAX_OUTBOX_ATTEMPTS,
    handler: (event) => processOutboxEvent(prisma, poolRunFn, event, { queue }),
  });
};

/**
 * Reconciliation query: return outbox rows that are stuck (pending past the
 * threshold or failed after exhausting retries) so operators can replay them.
 */
const getStuckOutboxEvents = async (prisma, poolRunFn, opts = {}) => {
  return findStuckOutboxEvents(prisma, poolRunFn, opts);
};

/**
 * Gracefully drain and close the webhook worker, queue and Redis connections.
 *
 * Order of operations:
 *  1. Flip the draining flag so no new jobs are accepted or scheduled.
 *  2. Wait (bounded by `timeoutMs`) for in-flight jobs to settle.
 *  3. Close the Worker (stops fetching new jobs), then the Queue.
 *  4. Quit the underlying Redis connections.
 *
 * Idempotent: repeated calls return the same in-flight promise.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] max time to wait for in-flight jobs
 * @returns {Promise<{ drained: boolean, remaining: number }>}
 */
const closeWebhookQueue = async ({ timeoutMs = 30_000 } = {}) => {
  if (shutdownPromise) return shutdownPromise;

  draining = true;

  shutdownPromise = (async () => {
    let drainResult = { drained: true, remaining: 0 };
    try {
      drainResult = await awaitInFlightJobs(timeoutMs);
      if (!drainResult.drained) {
        logger.warn(
          `[webhook-worker] Shutdown deadline reached with ${drainResult.remaining} job(s) still in flight`,
        );
      }
    } catch (error) {
      logger.error(`[webhook-worker] Error while draining in-flight jobs: ${error.message}`);
    }

    const resources = [webhookWorker, webhookQueue].filter(Boolean);
    await Promise.all(
      resources.map((resource) => resource.close().catch((error) => {
        logger.error(`[webhook-worker] Error closing resource: ${error.message}`);
      })),
    );

    const connections = [workerConnection, queueConnection].filter(Boolean);
    await Promise.all(
      connections.map((connection) => connection.quit().catch((error) => {
        logger.error(`[webhook-worker] Error quitting Redis connection: ${error.message}`);
      })),
    );

    webhookWorker = undefined;
    webhookQueue = undefined;
    workerConnection = undefined;
    queueConnection = undefined;
    inFlightJobs.clear();
    inFlightDrainResolvers = [];

    return drainResult;
  })();

  return shutdownPromise;
};

/**
 * Reset shutdown state. Intended for tests so a fresh worker can be started
 * after a previous shutdown.
 */
const resetWebhookWorkerState = () => {
  draining = false;
  shutdownPromise = null;
  inFlightJobs.clear();
  inFlightDrainResolvers = [];
  inFlightByDestination.clear();
};

// ── Dead Letter Queue (DLQ) ──────────────────────────────────────────────

/**
 * Move a permanently-failed webhook delivery to the dead-letter queue.
 * The webhook row itself is left intact so the user can re-register if needed;
 * only the delivery record is preserved for manual replay.
 */
const moveToDLQ = async (prisma, poolRunFn, webhook) => {
  const payload = {
    event: 'webhook.delivery_failed',
    event_id: `dlq-${webhook.id}-${crypto.randomBytes(8).toString('hex')}`,
    timestamp: new Date().toISOString(),
    data: {
      webhook_id: webhook.id,
      webhook_url: webhook.url,
      username: webhook.username,
      failing_since: webhook.failingSince ? (webhook.failingSince instanceof Date
        ? webhook.failingSince
        : new Date(webhook.failingSince)
      ).toISOString() : null,
    },
  };

  const now = new Date();
  try {
    await prisma.webhookDLQ.create({
      data: {
        webhookId: webhook.id,
        webhookUrl: webhook.url,
        webhookSecret: webhook.secret,
        username: webhook.username,
        eventType: payload.event,
        eventPayload: JSON.stringify(payload),
        failureReason: `Delivery exhausted after ${MAX_WEBHOOK_ATTEMPTS} attempts`,
        deliveryAttempts: 0,
        movedAt: now,
        replayed: false,
      },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    await poolRunFn(
      `INSERT INTO webhook_dlq
         (id, webhook_id, webhook_url, webhook_secret, username,
          event_type, event_payload, failure_reason, delivery_attempts, moved_at, replayed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, FALSE)`,
      [
        `dlq-${webhook.id}-${crypto.randomBytes(8).toString('hex')}`,
        webhook.id,
        webhook.url,
        webhook.secret,
        webhook.username,
        payload.event,
        JSON.stringify(payload),
        `Delivery exhausted after ${MAX_WEBHOOK_ATTEMPTS} attempts`,
        now.toISOString(),
      ],
    );
  }

  // Clear failingSince on the webhook so it's not repeatedly moved to DLQ.
  // The webhook stays registered; a new payment will retry fresh.
  await markWebhookSuccess(prisma, poolRunFn, webhook.id, now);

  logger.info(
    `[webhook-worker] Moved to DLQ: webhookId=${webhook.id} username=${webhook.username} url=${webhook.url}`,
  );
};

/**
 * List dead-letter-queue entries with optional username filter and pagination.
 */
const listDLQEntries = async (prisma, poolAllFn, opts = {}) => {
  const { username, limit = 50, offset = 0 } = opts;
  try {
    const where = username
      ? { username: { equals: username, mode: 'insensitive' } }
      : {};

    const [entries, total] = await prisma.$transaction([
      prisma.webhookDLQ.findMany({
        where,
        orderBy: { movedAt: 'desc' },
        skip: offset,
        take: limit,
      }),
      prisma.webhookDLQ.count({ where }),
    ]);

    return { entries, total };
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    let rows;
    let countRow;
    if (username) {
      rows = await poolAllFn(
        `SELECT * FROM webhook_dlq WHERE username = $1
         ORDER BY moved_at DESC LIMIT $2 OFFSET $3`,
        [username, limit, offset],
      );
      countRow = await poolAllFn(
        'SELECT COUNT(*) AS total FROM webhook_dlq WHERE username = $1',
        [username],
      );
    } else {
      rows = await poolAllFn(
        `SELECT * FROM webhook_dlq ORDER BY moved_at DESC LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      countRow = await poolAllFn(
        'SELECT COUNT(*) AS total FROM webhook_dlq',
        [],
      );
    }
    return {
      entries: (rows || []).map((r) => ({
        ...r,
        movedAt: r.moved_at ? new Date(r.moved_at) : null,
        replayedAt: r.replayed_at ? new Date(r.replayed_at) : null,
      })),
      total: Number(countRow?.[0]?.total || 0),
    };
  }
};

/**
 * Replay a single DLQ entry.
 */
const replayFromDLQ = async (prisma, poolRunFn, dqlId) => {
  let entry;
  try {
    entry = await prisma.webhookDLQ.findUnique({
      where: { id: dqlId },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    const rows = await poolRunFn(
      'SELECT * FROM webhook_dlq WHERE id = $1 LIMIT 1',
      [dqlId],
    );
    entry = rows?.[0] || null;
  }

  if (!entry) {
    return { ok: false, error: 'DLQ entry not found' };
  }
  if (entry.replayed) {
    return { ok: false, error: 'DLQ entry has already been replayed' };
  }

  const payload = typeof entry.eventPayload === 'string'
    ? JSON.parse(entry.eventPayload)
    : entry.eventPayload;
  const secret = entry.webhookSecret;

  try {
    await sendWebhook(entry.webhookUrl, payload, secret);
    const now = new Date();
    try {
      await prisma.webhookDLQ.update({
        where: { id: dqlId },
        data: { replayed: true, replayedAt: now },
      });
    } catch (err) {
      if (!shouldFallbackToLocalRegistry(err)) throw err;
      await poolRunFn(
        'UPDATE webhook_dlq SET replayed = TRUE, replayed_at = $1 WHERE id = $2',
        [now.toISOString(), dqlId],
      );
    }
    logger.info(`[webhook-worker] DLQ entry ${dqlId} replayed successfully`);
    return { ok: true };
  } catch (err) {
    try {
      await prisma.webhookDLQ.update({
        where: { id: dqlId },
        data: { deliveryAttempts: (entry.deliveryAttempts || 0) + 1 },
      });
    } catch (dbErr) {
      if (!shouldFallbackToLocalRegistry(dbErr)) {
        logger.error(`[webhook-worker] Failed to update DLQ attempt count for ${dqlId}: ${dbErr.message}`);
      } else {
        await poolRunFn(
          'UPDATE webhook_dlq SET delivery_attempts = delivery_attempts + 1 WHERE id = $1',
          [dqlId],
        );
      }
    }
    logger.error(`[webhook-worker] DLQ replay failed for ${dqlId}: ${err.message}`);
    return { ok: false, error: err.message };
  }
};

module.exports = {
  dispatchPaymentWebhooks,
  enqueueWebhookDelivery,
  startWebhookWorker,
  closeWebhookQueue,
  resetWebhookWorkerState,
  isDraining,
  awaitInFlightJobs,
  processWebhookJob,
  applyWebhookPaymentIntentStatus,
  processOutboxEvent,
  dispatchPendingOutboxEvents,
  getStuckOutboxEvents,
  buildPaymentWebhookPayload,
  sendWebhook,
  computeSignature,
  detectSsrfTarget,
  computeRetryDelay,
  WEBHOOK_TIMEOUT_MS,
  WEBHOOK_QUEUE_NAME,
  MAX_WEBHOOK_ATTEMPTS,
  WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION,
  WEBHOOK_DESTINATION_DEFER_MS,
  normalizeDestination,
  WEBHOOK_RETRY_BASE_MS,
  WEBHOOK_RETRY_MAX_MS,
  WEBHOOK_RETRY_FACTOR,
  WEBHOOK_RETRY_JITTER,
  WEBHOOK_SIGNATURE_ALIAS_HEADER,
  WEBHOOK_SIGNATURE_ALIAS_REMOVAL_VERSION,
  WEBHOOK_SIGNATURE_ALIAS_REMOVAL_DATE,
  WEBHOOK_JOB_OPTIONS,
  MAX_RETRY_BACKLOG_DAYS,
  MAX_OUTBOX_ATTEMPTS,
  getWebhooksExhaustedRetries,
  moveToDLQ,
  listDLQEntries,
  replayFromDLQ,
};
