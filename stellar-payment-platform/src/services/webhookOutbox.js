'use strict';

/**
 * src/services/webhookOutbox.js
 *
 * Transactional outbox support for webhook delivery.
 *
 * Outbox events are written inside the same database transaction as the
 * domain mutation that triggered them, then dispatched asynchronously.
 * This guarantees at-least-once delivery even when the process crashes
 * between the commit and the first delivery attempt.
 *
 * See docs/webhook-delivery-semantics.md for the full ordering contract.
 */

const OUTBOX_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PROCESSED: 'PROCESSED',
  FAILED: 'FAILED',
  DEAD_LETTERED: 'DEAD_LETTERED',
});

const MAX_OUTBOX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 30_000;
const DEFAULT_MAX_DELAY_MS = 3_600_000;

/**
 * Enqueue a new outbox event inside a Prisma transaction.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ eventType: string, aggregateType?: string, aggregateId?: string, payload: object, webhookId?: string, webhookUrl?: string, webhookSecret?: string, username?: string, maxAttempts?: number }} opts
 */
async function enqueueOutboxEvent(prisma, opts) {
  return prisma.outboxEvent.create({
    data: {
      eventType: opts.eventType,
      aggregateType: opts.aggregateType || null,
      aggregateId: opts.aggregateId || null,
      payload: typeof opts.payload === 'string' ? opts.payload : JSON.stringify(opts.payload),
      webhookId: opts.webhookId || null,
      webhookUrl: opts.webhookUrl || null,
      webhookSecret: opts.webhookSecret || null,
      username: opts.username || null,
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
      maxAttempts: opts.maxAttempts || MAX_OUTBOX_ATTEMPTS,
      nextAttemptAt: new Date(),
    },
  });
}

/**
 * Mark an outbox event as successfully processed.
 *
 * Uses an idempotent guarded update so concurrent workers cannot both
 * mark the same event processed.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} id outbox event id
 */
async function markOutboxProcessed(prisma, id) {
  return prisma.outboxEvent.updateMany({
    where: {
      id,
      status: { in: [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.DEAD_LETTERED] },
    },
    data: {
      status: OUTBOX_STATUS.PROCESSED,
      processedAt: new Date(),
    },
  });
}

/**
 * Record a delivery failure and schedule the next retry.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} id outbox event id
 * @param {string} errorMessage safe (non-sensitive) error description
 */
async function markOutboxFailed(prisma, id, errorMessage) {
  const event = await prisma.outboxEvent.findUnique({ where: { id } });
  if (!event) return null;

  const attempts = (event.attempts || 0) + 1;
  const maxAttempts = event.maxAttempts || MAX_OUTBOX_ATTEMPTS;

  if (attempts >= maxAttempts) {
    return prisma.outboxEvent.update({
      where: { id },
      data: {
        status: OUTBOX_STATUS.FAILED,
        attempts,
        lastError: errorMessage || null,
        nextAttemptAt: null,
      },
    });
  }

  const delayMs = Math.min(
    DEFAULT_BASE_DELAY_MS * Math.pow(2, attempts - 1),
    DEFAULT_MAX_DELAY_MS,
  );

  return prisma.outboxEvent.update({
    where: { id },
    data: {
      status: OUTBOX_STATUS.PENDING,
      attempts,
      lastError: errorMessage || null,
      nextAttemptAt: new Date(Date.now() + delayMs),
    },
  });
}

/**
 * Claim and dispatch a batch of due outbox events.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {Function} dispatchFn async (event) => void  — called for each claimed event
 * @param {{ batchSize?: number, now?: Date }} [opts]
 * @returns {Promise<{ dispatched: number, failed: number }>}
 */
async function dispatchOutboxBatch(prisma, dispatchFn, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const batchSize = Number.isInteger(opts.batchSize) && opts.batchSize > 0 ? opts.batchSize : 50;

  const due = await prisma.outboxEvent.findMany({
    where: {
      status: OUTBOX_STATUS.PENDING,
      nextAttemptAt: { lte: now },
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: batchSize,
  });

  let dispatched = 0;
  let failed = 0;

  for (const event of due) {
    try {
      await dispatchFn(event);
      await markOutboxProcessed(prisma, event.id);
      dispatched += 1;
    } catch (err) {
      const safeMsg = err && err.message ? err.message.slice(0, 500) : 'dispatch failed';
      await markOutboxFailed(prisma, event.id, safeMsg);
      failed += 1;
    }
  }

  return { dispatched, failed };
}

/**
 * Find outbox events that have been stuck in PENDING state for longer than
 * `stuckAfterMs` milliseconds.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ stuckAfterMs?: number, limit?: number }} [opts]
 */
async function findStuckOutboxEvents(prisma, opts = {}) {
  const stuckAfterMs = Number.isFinite(opts.stuckAfterMs) ? opts.stuckAfterMs : 5 * 60 * 1000;
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 100;
  const cutoff = new Date(Date.now() - stuckAfterMs);

  return prisma.outboxEvent.findMany({
    where: {
      status: OUTBOX_STATUS.PENDING,
      nextAttemptAt: { lt: cutoff },
    },
    orderBy: { nextAttemptAt: 'asc' },
    take: limit,
  });
}

module.exports = {
  OUTBOX_STATUS,
  MAX_OUTBOX_ATTEMPTS,
  enqueueOutboxEvent,
  markOutboxProcessed,
  markOutboxFailed,
  dispatchOutboxBatch,
  findStuckOutboxEvents,
};
