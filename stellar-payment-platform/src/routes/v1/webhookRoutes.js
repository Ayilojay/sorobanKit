const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { prisma } = require('../../../prismaClient');
const { poolRun, poolAll } = require('../../db');
const { logger } = require('../../logger');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { shouldFallbackToLocalRegistry } = require('../../utils');
const { idempotencyMiddleware } = require('../../../middleware/idempotency');
const { authenticateUsernameOwner } = require('../../services/ownershipService');
const { ACTIVITY_ACTIONS, recordActivity } = require('../../services/activityService');
const { ApiError, errorBody } = require('../../errors');

module.exports = (redisClient) => {
  const router = express.Router();

  // ── Idempotency protection for mutating webhook routes (POST /webhooks and
  // DELETE /webhooks/:id). Duplicate requests within 24h return the cached
 2xx response. Read-only GET /webhooks is ignored. ────────────────────────
  router.use(idempotencyMiddleware(redisClient));



const DEFAULT_FEDERATION_DOMAIN = 'localhost';

const authenticateWebhookCall = (req) =>
  authenticateUsernameOwner({
    username: req.body?.username,
    signature: req.body?.signature,
    signerAddress: req.body?.signerAddress,
    operation: typeof req.body?.operation === 'string' ? req.body.operation : 'webhook',
  });

const isValidWebhookUrl = (url) => {
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

const normalizeWebhookEvents = (input) => {
  if (input === undefined || input === null) return ['*'];
  const raw = Array.isArray(input) ? input : [input];
  const events = raw
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim())
    .filter((value, index, arr) => arr.indexOf(value) === index);

  if (events.length === 0) return ['*'];
  if (events.includes('*')) return ['*'];

  return events;
};
const getWebhookSecret = (req) => {
  const headerValue = req.get ? req.get('X-Webhook-Secret') || req.get('X-Stellar-Tags-Secret') : '';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const secret = typeof body.secret === 'string' ? body.secret : (typeof body.webhookSecret === 'string' ? body.webhookSecret : headerValue);
  return typeof secret === 'string' && secret.trim() ? secret.trim() : '';
};

const getPayloadForVerification = (body) => {
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'payload')) {
   return body.payload;
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
   const { secret, webhookSecret, signature, ...rest } = body;
   if (Object.keys(rest).length > 0) {
     return rest;
   }
  }

  return body;
};

const normalizeSignature = (value) => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^sha256=/i, '');
};

const getSigningPayloadBuffer = (payload) => {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  if (payload === undefined || payload === null) {
   throw new Error('Missing required field: payload.');
  }
  return Buffer.from(JSON.stringify(payload), 'utf8');
};

router.post('/webhooks/verify-test', asyncHandler(async (req, res, next) => {
  try {
   const secret = getWebhookSecret(req);
   if (!secret) {
     return res.status(400).json({
       ...errorBody('INVALID_INPUT', 'Missing required webhook secret. Provide it in the request body or X-Webhook-Secret header.', {
         correlationId: req.correlationId,
       }),
     });
   }

   const signatureHeader = normalizeSignature(
     req.get ? (req.get('X-Webhook-Signature') || req.get('X-Stellar-Tags-Signature') || req.body?.signature) : (req.body?.signature || '')
   );
   if (!signatureHeader) {
     return res.status(400).json({
       ...errorBody('INVALID_INPUT', 'Missing required X-Webhook-Signature header.', {
         correlationId: req.correlationId,
       }),
     });
   }

   const payload = getPayloadForVerification(req.body);
   const rawPayload = getSigningPayloadBuffer(payload);
   const expectedSignature = crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');

   const expectedBuffer = Buffer.from(expectedSignature, 'hex');
   const receivedBuffer = Buffer.from(signatureHeader, 'hex');

   if (expectedBuffer.length !== receivedBuffer.length) {
     return res.status(401).json({
       ...errorBody('UNAUTHENTICATED', 'The provided signature is invalid.', {
         correlationId: req.correlationId,
       }),
     });
   }

   const valid = crypto.timingSafeEqual(expectedBuffer, receivedBuffer);

   if (!valid) {
     return res.status(401).json({
       ...errorBody('UNAUTHENTICATED', 'The provided signature is invalid.', {
         correlationId: req.correlationId,
       }),
     });
   }

   return res.status(200).json({
     ok: true,
     valid: true,
     message: 'Webhook signature verification succeeded.',
     expectedSignature,
     receivedSignature: signatureHeader,
   });
  } catch (err) {
   if (err.statusCode) return next(err);
   return next(new ApiError('INVALID_INPUT', 'Failed to verify webhook signature', { cause: err }));
  }
}));

/**
 * @openapi
 * /webhooks:
 *   post:
 *     tags:
 *       - v1
 *     description: |
 *       Register a webhook destination for the authenticated user.
 *
 *       Delivery concurrency is bounded per destination: the webhook worker
 *       processes at most `WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION` in-flight
 *       deliveries for any single destination URL at a time (default: 5).
 *       When a destination is already at its concurrency limit, additional
 *       deliveries are **deferred** (queued for later processing) rather than
 *       dropped or failed. Deferred deliveries retain their original event
 *       payload and are retried according to the standard retry/backoff policy
 *       once a slot becomes available.
 *
 *       Operators can tune the bound via the
 *       `WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION` environment variable; values
 *       must be positive integers. Invalid or unset values fall back to the
 *       default of 5.
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/webhooks', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json')) {
      return next(new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Please send application/json'));
    }

    const user = await authenticateWebhookCall(req);
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const events = normalizeWebhookEvents(req.body?.events);

    if (!isValidWebhookUrl(rawUrl)) {
      return next(new ApiError('INVALID_INPUT', 'Invalid webhook URL. Must be http or https.'));
    }

    const secret = crypto.randomBytes(32).toString('hex');
    const id = uuidv4();
    const now = new Date();

    let webhook;
    try {
      webhook = await prisma.webhook.create({
        data: {
          id,
          username: user.username,
          url: rawUrl,
          secret,
          events,
          createdAt: now,
        },
      });
    } catch (error) {
      if (
        error?.code === 'P2002' &&
        Array.isArray(error.meta?.target) &&
        error.meta.target.includes('username') &&
        error.meta.target.includes('url')
      ) {
        const conflictError = new Error('A webhook with this URL is already registered for the user.');
        conflictError.statusCode = 409;
        return next(conflictError);
      }
      if (!shouldFallbackToLocalRegistry(error)) throw error;

      await poolRun(
        `INSERT INTO webhooks (id, username, url, secret, events, created_at, last_sent_at, failing_since)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL)`,
        [id, user.username, rawUrl, secret, JSON.stringify(events), now.toISOString()],
      );
      webhook = { id, username: user.username, url: rawUrl, events, createdAt: now.toISOString() };
    }

    await recordActivity(prisma, {
      username: user.username,
      action: ACTIVITY_ACTIONS.WEBHOOK_CREATED,
      metadata: { webhook_id: webhook.id, url: rawUrl, events },
      req,
    });

    return res.status(201).json({
      ok: true,
      webhook: {
        id: webhook.id,
        username: webhook.username,
        url: webhook.url,
        events: Array.isArray(webhook.events) ? webhook.events : normalizeWebhookEvents(webhook.events),
        secret,
        created_at: (webhook.createdAt instanceof Date
          ? webhook.createdAt
          : new Date(webhook.createdAt)
        ).toISOString(),
      },
      note: 'Save the secret securely — it will only be returned once. Signatures for webhook payloads are computed with HMAC-SHA256 using this secret.',
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] POST /webhooks failed:', err.message);
    const generic = new Error('Failed to register webhook');
    generic.statusCode = 500;
    return next(generic);
  }
}));


/**
 * @openapi
 * /webhooks:
 *   get:
 *     tags:
 *       - v1
 *     description: |
 *       List the authenticated user's registered webhooks.
 *
 *       Delivery concurrency is bounded per destination: the webhook worker
 *       processes at most `WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION` in-flight
 *       deliveries for any single destination URL at a time (default: 5).
 *       Deliveries that exceed the bound are deferred (queued) rather than
 *       dropped, and are processed once a slot frees up. See the webhook
 *       worker documentation for retry/backoff and deferral semantics.
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/webhooks', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return next(new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Please send application/json'));
    }

    const user = await authenticateWebhookCall(req);

    let webhooks;
    try {
      webhooks = await prisma.webhook.findMany({
        where: { username: user.username },
        orderBy: { createdAt: 'desc' },
      });
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const rows = await poolAll(
        `SELECT id, username, url, events, created_at, last_sent_at, failing_since
         FROM webhooks WHERE username = $1 ORDER BY created_at DESC`,
        [user.username],
      );
      webhooks = rows.map((r) => ({
        id: r.id,
        username: r.username,
        url: r.url,
        events: Array.isArray(r.events) ? r.events : (typeof r.events === 'string' ? JSON.parse(r.events || '[]') : ['*']),
        createdAt: r.created_at,
        lastSentAt: r.last_sent_at,
        failingSince: r.failing_since,
      }));
    }

    return res.status(200).json({
      ok: true,
      webhooks: webhooks.map((w) => ({
        id: w.id,
        url: w.url,
        events: Array.isArray(w.events) ? w.events : normalizeWebhookEvents(w.events),
        created_at: (w.createdAt instanceof Date ? w.createdAt : new Date(w.createdAt)).toISOString(),
        last_sent_at: w.lastSentAt
          ? (w.lastSentAt instanceof Date ? w.lastSentAt : new Date(w.lastSentAt)).toISOString()
          : null,
        failing_since: w.failingSince
          ? (w.failingSince instanceof Date ? w.failingSince : new Date(w.failingSince)).toISOString()
          : null,
      })),
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] GET /webhooks failed:', err.message);
    const generic = new Error('Failed to list webhooks');
    generic.statusCode = 500;
    return next(generic);
  }
}));


/**
 * @openapi
 * /webhooks/:id:
 *   delete:
 *     tags:
 *       - v1
 *     description: |
 *       Delete a registered webhook destination owned by the authenticated user.
 *
 *       Deleting a destination removes it from future delivery fan-out. Any
 *       deliveries already deferred due to the per-destination concurrency
 *       bound (`WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION`, default: 5) are
 *       discarded once the destination no longer exists; in-flight deliveries
 *       are allowed to finish.
 *     responses:
 *       200:
 *         description: Success
 */
router.delete('/webhooks/:id', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return next(new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Please send application/json'));
    }

    const user = await authenticateWebhookCall(req);
    const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';

    if (!id) {
      return next(new ApiError('INVALID_INPUT', 'Webhook id is required in URL path.'));
    }

    let deletedCount = 0;
    try {
      const deleted = await prisma.webhook.deleteMany({
        where: { id, username: user.username },
      });
      deletedCount = deleted.count;
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const result = await poolRun(
        'DELETE FROM webhooks WHERE id = $1 AND username = $2',
        [id, user.username],
      );
      deletedCount = result?.changes || 0;
    }

    if (deletedCount === 0) {
      return next(new ApiError('NOT_FOUND', 'Webhook not found.'));
    }

    await recordActivity(prisma, {
      username: user.username,
      action: ACTIVITY_ACTIONS.WEBHOOK_DELETED,
      metadata: { webhook_id: id },
      req,
    });

    return res.status(200).json({ ok: true, deleted: true });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] DELETE /webhooks/:id failed:', err.message);
    const generic = new Error('Failed to delete webhook');
    generic.statusCode = 500;
    return next(generic);
  }
}));

  router.all('/webhooks', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json(errorBody('METHOD_NOT_ALLOWED', 'Method Not Allowed', {
        correlationId: req.correlationId,
      }));
    }
    return res.status(404).json(errorBody('NOT_FOUND', 'Webhook route not found', {
      correlationId: req.correlationId,
    }));
  });

  return router;
};