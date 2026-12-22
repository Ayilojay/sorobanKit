'use strict';

const express = require('express');
const router = express.Router();

const ownershipService = require('../../services/ownershipService');
const activityLogService = require('../../services/activityLogService');
const webhookService = require('../../services/webhookService');
const { requireSignature } = require('../../middleware/requireSignature');
const { validateWebhookDestination } = require('../../services/webhookDestinationGuard');

/**
 * POST /webhooks
 *
 * Registers a new webhook for the authenticated merchant. The destination
 * URL is validated (including DNS resolution) before the webhook is stored,
 * and the initial retry schedule is persisted alongside the webhook so that
 * retry state survives worker restarts.
 */
router.post('/', requireSignature, async (req, res, next) => {
  try {
    const merchantId = req.merchant && req.merchant.id;
    const { url } = req.body || {};

    if (typeof url !== 'string' || url.trim().length === 0) {
      return res.status(400).json({ error: 'INVALID_URL' });
    }

    const destination = await validateWebhookDestination(url);
    if (!destination.ok) {
      return res.status(400).json({ error: destination.error || 'INVALID_DESTINATION' });
    }

    const webhook = await webhookService.create({
      merchantId,
      url,
      retrySchedule: webhookService.buildInitialRetrySchedule(),
    });

    await activityLogService.record({
      type: 'webhook.created',
      merchantId,
      resourceType: 'webhook',
      resourceId: webhook.id,
      metadata: {
        url: webhook.url,
        createdAt: new Date().toISOString(),
      },
    });

    return res.status(201).json({
      id: webhook.id,
      url: webhook.url,
      retrySchedule: webhook.retrySchedule,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /webhooks/:id/replay
 *
 * Replays a previously delivered webhook owned by the authenticated
 * merchant. The destination is re-validated (including DNS resolution) on
 * every replay, and the persisted retry schedule is reset so the replay
 * follows the same durable retry semantics as a fresh delivery.
 */
router.post('/:id/replay', requireSignature, async (req, res, next) => {
  try {
    const { id } = req.params;
    const merchantId = req.merchant && req.merchant.id;

    const webhook = await webhookService.findById(id);
    if (!webhook) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const isOwner = await ownershipService.verifyWebhookOwnership({
      webhookId: id,
      merchantId,
    });

    if (!isOwner) {
      return res.status(403).json({ error: 'FORBIDDEN' });
    }

    const destination = await validateWebhookDestination(webhook.url);
    if (!destination.ok) {
      return res.status(400).json({ error: destination.error || 'INVALID_DESTINATION' });
    }

    const updated = await webhookService.resetRetrySchedule(id, {
      retrySchedule: webhookService.buildInitialRetrySchedule(),
    });

    await activityLogService.record({
      type: 'webhook.replayed',
      merchantId,
      resourceType: 'webhook',
      resourceId: id,
      metadata: {
        url: webhook.url,
        replayedAt: new Date().toISOString(),
      },
    });

    return res.status(202).json({
      id: updated.id,
      retrySchedule: updated.retrySchedule,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * DELETE /webhooks/:id
 *
 * Deregisters (soft-deletes) an individual webhook owned by the
 * authenticated merchant. Requires a valid request signature.
 */
router.delete('/:id', requireSignature, async (req, res, next) => {
  try {
    const { id } = req.params;
    const merchantId = req.merchant && req.merchant.id;

    const webhook = await webhookService.findById(id);
    if (!webhook) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const isOwner = await ownershipService.verifyWebhookOwnership({
      webhookId: id,
      merchantId,
    });

    if (!isOwner) {
      return res.status(403).json({ error: 'FORBIDDEN' });
    }

    await webhookService.softDelete(id);

    await activityLogService.record({
      type: 'webhook.deleted',
      merchantId,
      resourceType: 'webhook',
      resourceId: id,
      metadata: {
        url: webhook.url,
        deletedAt: new Date().toISOString(),
      },
    });

    return res.status(204).send();
  } catch (err) {
    return next(err);
  }
});

module.exports = router;