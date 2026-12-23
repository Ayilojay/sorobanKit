'use strict';

/**
 * src/services/webhookQueueHealth.js
 *
 * Helpers for recording and refreshing webhook queue health metrics.
 *
 * These are thin wrappers over the metrics module so that the webhook worker
 * can record per-attempt outcomes and latency without importing the metrics
 * module directly (allowing the metrics module to be swapped in tests).
 */

let metrics;
function getMetrics() {
  if (!metrics) {
    try {
      metrics = require('../metrics');
    } catch (_err) {
      metrics = {};
    }
  }
  return metrics;
}

/**
 * Record a single delivery attempt outcome.
 *
 * @param {{ webhookId: string, attempt: number, status: 'success'|'failure'|'retry', latencyMs?: number }} opts
 */
function recordWebhookAttempt(opts) {
  // best-effort only — metrics must never break delivery
  try {
    const m = getMetrics();
    if (m.webhookDeliveryAttempts && typeof m.webhookDeliveryAttempts.observe === 'function') {
      m.webhookDeliveryAttempts.observe(
        { status: opts.status || 'unknown' },
        Math.max(1, Number.isFinite(opts.attempt) ? opts.attempt : 1),
      );
    }
  } catch (_err) {
    // intentionally swallowed
  }
}

/**
 * Record the delivery latency for a completed delivery.
 *
 * @param {{ latencyMs: number, status: 'success'|'failure' }} opts
 */
function observeWebhookDeliveryLatency(opts) {
  try {
    const m = getMetrics();
    if (m.webhookDeliveryLatency && typeof m.webhookDeliveryLatency.observe === 'function') {
      const seconds = Number.isFinite(opts.latencyMs) ? opts.latencyMs / 1000 : 0;
      m.webhookDeliveryLatency.observe({ status: opts.status || 'unknown' }, seconds);
    }
  } catch (_err) {
    // intentionally swallowed
  }
}

/**
 * Refresh the queue health gauges (oldest pending age and DLQ oldest age).
 * Called after each delivery attempt.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 */
async function refreshWebhookQueueHealth(prisma) {
  try {
    const m = getMetrics();
    const now = Date.now();

    // Oldest pending webhook event.
    if (m.webhookQueueOldestPendingAge && typeof m.webhookQueueOldestPendingAge.set === 'function') {
      try {
        const oldest = await prisma.webhook.findFirst({
          where: { failingSince: { not: null } },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        });
        const ageSeconds = oldest
          ? Math.max(0, (now - new Date(oldest.createdAt).getTime()) / 1000)
          : 0;
        m.webhookQueueOldestPendingAge.set(ageSeconds);
      } catch (_err) {
        // DB unavailable — skip gauge update
      }
    }

    // Oldest DLQ entry.
    if (m.webhookDlqOldestAge && typeof m.webhookDlqOldestAge.set === 'function') {
      try {
        const oldestDlq = await prisma.webhookDLQ.findFirst({
          where: { replayed: false },
          orderBy: { movedAt: 'asc' },
          select: { movedAt: true },
        });
        const dlqAgeSeconds = oldestDlq
          ? Math.max(0, (now - new Date(oldestDlq.movedAt).getTime()) / 1000)
          : 0;
        m.webhookDlqOldestAge.set(dlqAgeSeconds);
      } catch (_err) {
        // DB unavailable — skip gauge update
      }
    }
  } catch (_err) {
    // best-effort — metrics must never break delivery
  }
}

module.exports = {
  recordWebhookAttempt,
  observeWebhookDeliveryLatency,
  refreshWebhookQueueHealth,
};
