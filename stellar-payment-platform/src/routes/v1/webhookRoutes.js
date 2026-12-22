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
const { validateWebhookDestination } = require('../../services/webhookDestinationGuard');
=======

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

// ── Provider event ID extraction (idempotent ingestion, #634) ───────────────
// Accepted sources, in priority order: explicit headers, then common fields in
// the verified payload. Values are trimmed and bounded to 255 chars.
const PROVIDER_EVENT_ID_MAX_LENGTH = 255;
const PROVIDER_EVENT_ID_PATTERN = /^[A-Za-z0-9._:\-]{1,255}$/;

const extractProviderEventId = (req, payload) => {
  const headerCandidates = [
    req.get ? req.get('X-Webhook-Event-Id') : undefined,
    req.get ? req.get('X-Provider-Event-Id') : undefined,
    req.get ? req.get('X-Event-Id') : undefined,
  ];
  const bodyCandidates = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? [payload.eventId, payload.event_id, payload.id]
    : [];

  for (const candidate of [...headerCandidates, ...bodyCandidates]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
};

const isValidProviderEventId = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= PROVIDER_EVENT_ID_MAX_LENGTH &&
  PROVIDER_EVENT_ID_PATTERN.test(value);

// ── Per-destination delivery concurrency override (#635) ────────────────────
const MAX_DESTINATION_CONCURRENCY = 100;

const parseConcurrencyOverride = (input) => {
  if (input === undefined || input === null || input === '') return { provided: false, value: null };
  const raw = typeof input === 'string' ? input.trim() : input;
  if (typeof raw === 'string' && !/^\d+$/.test(raw)) {
    return { provided: true, value: null, invalid: true };
  }
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_DESTINATION_CONCURRENCY) {
    return { provided: true, value: null, invalid: true };
  }
  return { provided: true, value: parsed };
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
 *       default of 5. A per-destination override may also be supplied at
 *       registration time via `maxConcurrency` (integer 1-100); it takes
 *       precedence over the environment default for that destination.
 *
 *       Delivery ordering: deliveries for a single destination are attempted
 *       in the order they were enqueued, but ordering is **not** guaranteed
 *       end-to-end. Concurrent in-flight deliveries (up to the bound above),
 *       retries, and deferred deliveries can cause later events to be
 *       delivered before earlier ones. Consumers must treat deliveries as
 *       at-least-once and de-duplicate using the event ID.
 *
 *       Retry/backoff: a delivery is considered successful on any 2xx
 *       response. Non-2xx responses, timeouts, and network errors are retried
 *       with exponential backoff up to the configured maximum attempts. Once
 *       attempts are exhausted the delivery is moved to the dead-letter queue
 *       (DLQ) and is no longer retried automatically; operators can inspect
 *       and replay DLQ entries. A destination that keeps failing is marked
 *       with `failing_since` (visible on GET /webhooks) until a delivery
 *       succeeds again.
 *
 *       The response returns the signing secret exactly once. It is never
 *       included in subsequent reads, logs, or error responses.
 *     responses:
 *       201:
 *         description: Webhook registered. The signing secret is returned once.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                   example: true
 *                 webhook:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       format: uuid
 *                     username:
 *                       type: string
 *                     url:
 *                       type: string
 *                       format: uri
 *                     events:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["payment.completed"]
 *                     secret:
 *                       type: string
 *                       description: HMAC-SHA256 signing secret. Returned only in this response.
 *                     max_concurrency:
 *                       type: integer
 *                       nullable: true
 *                       description: Per-destination override, or null when the environment default applies.
 *                     created_at:
 *                       type: string
 *                       format: date-time
 *                 note:
 *                   type: string
 *       400:
 *         description: Invalid input (URL, events, or maxConcurrency).
 *       409:
 *         description: A webhook with this URL is already registered for the user.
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

    const concurrency = parseConcurrencyOverride(
      req.body?.maxConcurrency ?? req.body?.max_concurrency ?? req.body?.concurrency,
    );
    if (concurrency.invalid) {
      return next(new ApiError(
        'INVALID_INPUT',
        `Invalid maxConcurrency. Must be an integer between 1 and ${MAX_DESTINATION_CONCURRENCY}.`,
      ));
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
          ...(concurrency.provided ? { maxConcurrency: concurrency.value } : {}),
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
        max_concurrency: concurrency.provided ? concurrency.value : null,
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
 *
 *       Ordering is not guaranteed: concurrent in-flight deliveries, retries,
 *       and deferred deliveries may arrive out of enqueue order. Consumers
 *       should de-duplicate by event ID and treat delivery as at-least-once.
 *
 *       `last_sent_at` is the timestamp of the most recent delivery attempt
 *       for the destination. `failing_since` is set when a delivery fails and
 *       cleared once a delivery succeeds; it is null for healthy destinations.
 *       Signing secrets are never returned by this endpoint.
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                   example: true
 *                 webhooks:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       url:
 *                         type: string
 *                         format: uri
 *                       events:
 *                         type: array
 *                         items:
 *                           type: string
 *                       created_at:
 *                         type: string
 *                         format: date-time
 *                       last_sent_at:
 *                         type: string
 *                         format: date-time
 *                         nullable: true
 *                       failing_since:
 *                         type: string
 *                         format: date-time
 *                         nullable: true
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
 *       are allowed to finish. Pending retries for the destination are not
 *       attempted after deletion, and DLQ entries for the destination are
 *       retained for operator inspection but are not replayed to a deleted
 *       destination.
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                   example: true
 *                 deleted:
 *                   type: boolean
 *                   example: true
 *       404:
 *         description: Webhook not found for the authenticated user.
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

  /**
   * @openapi
   * /webhooks/ingest:
   *   post:
   *     tags:
   *       - v1
   *     description: >-
   *       Ingest a signed provider webhook event. Ingestion is idempotent by
   *       provider event ID (X-Webhook-Event-Id header or payload eventId /
   *       event_id / id). Duplicate deliveries return the existing event
   *       reference with 200 and do not re-enqueue deliveries.
   *
   *       The signature is verified with HMAC-SHA256 over the payload using
   *       the destination's secret before any persistence occurs; invalid or
   *       missing signatures are rejected with 401/400 and never echoed back.
   *       Provider event IDs must be 1-255 characters of [A-Za-z0-9._:-].
   *
   *       Accepted events are enqueued for fan-out to the user's registered
   *       destinations. Fan-out inherits the per-destination concurrency
   *       bound, deferral, retry/backoff, and DLQ semantics described on
   *       POST /webhooks; ordering across destinations and across events is
   *       not guaranteed.
   *     responses:
   *       200:
   *         description: Duplicate delivery (idempotent replay)
   *       201:
   *         description: Event accepted
   *       400:
   *         description: Missing/invalid secret, signature, or provider event ID.
   *       401:
   *         description: Signature verification failed.
   *       409:
   *         description: Duplicate event could not be resolved; retry the delivery.
   */
  router.post('/webhooks/ingest', asyncHandler(async (req, res, next) => {
    try {
      if (!req.is('application/json')) {
        return next(new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Please send application/json'));
      }

      // Authorization + ownership check must run before any persistence.
      const user = await authenticateWebhookCall(req);

      const secret = getWebhookSecret(req);
      if (!secret) {
        return next(new ApiError('INVALID_INPUT', 'Missing required webhook secret. Provide it in the request body or X-Webhook-Secret header.'));
      }

      const signatureHeader = normalizeSignature(
        req.get ? (req.get('X-Webhook-Signature') || req.get('X-Stellar-Tags-Signature') || req.body?.signature) : (req.body?.signature || ''),
      );
      if (!signatureHeader) {
        return next(new ApiError('INVALID_INPUT', 'Missing required X-Webhook-Signature header.'));
      }

      const payload = getPayloadForVerification(req.body);
      const rawPayload = getSigningPayloadBuffer(payload);
      const expectedSignature = crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');

      const expectedBuffer = Buffer.from(expectedSignature, 'hex');
      const receivedBuffer = Buffer.from(signatureHeader, 'hex');
      if (expectedBuffer.length !== receivedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
        return next(new ApiError('UNAUTHENTICATED', 'The provided signature is invalid.'));
      }

      // Only trust the provider event ID after signature verification.
      const providerEventId = extractProviderEventId(req, payload);
      if (!providerEventId) {
        return next(new ApiError('INVALID_INPUT', 'Missing required provider event ID. Provide X-Webhook-Event-Id header or payload.eventId.'));
      }
      if (!isValidProviderEventId(providerEventId)) {
        return next(new ApiError('INVALID_INPUT', 'Invalid provider event ID. Must be 1-255 characters of [A-Za-z0-9._:-].'));
      }

      const eventType = typeof payload?.type === 'string' && payload.type.trim()
        ? payload.type.trim()
        : (typeof req.body?.event === 'string' && req.body.event.trim() ? req.body.event.trim() : 'unknown');

      const now = new Date();
      const eventId = uuidv4();

      let record;
      let duplicate = false;
      try {
        record = await prisma.webhookEvent.create({
          data: {
            id: eventId,
            username: user.username,
            providerEventId,
            eventType,
            status: 'pending',
            createdAt: now,
          },
        });
      } catch (error) {
        if (error?.code === 'P2002') {
          // Concurrent or repeated delivery: resolve deterministically to the
          // existing record and treat as an idempotent success.
          duplicate = true;
          record = await prisma.webhookEvent.findUnique({
            where: { username_providerEventId: { username: user.username, providerEventId } },
          });
          if (!record) {
            return next(new ApiError('CONFLICT', 'Duplicate webhook event could not be resolved. Retry the delivery.'));
          }
        } else if (shouldFallbackToLocalRegistry(error)) {
          const inserted = await poolRun(
            `INSERT INTO webhook_events (id, username, provider_event_id, event_type, status, created_at)
             VALUES ($1, $2, $3, $4, 'pending', $5)
             ON CONFLICT (username, provider_event_id) DO NOTHING`,
            [eventId, user.username, providerEventId, eventType, now.toISOString()],
          );
          if (!inserted?.changes) {
            duplicate = true;
            const rows = await poolAll(
              `SELECT id, username, provider_event_id, event_type, status, created_at
               FROM webhook_events WHERE username = $1 AND provider_event_id = $2`,
              [user.username, providerEventId],
            );
            record = rows[0]
              ? {
                id: rows[0].id,
                username: rows[0].username,
                providerEventId: rows[0].provider_event_id,
                eventType: rows[0].event_type,
                status: rows[0].status,
                createdAt: rows[0].created_at,
              }
              : null;
          } else {
            record = { id: eventId, username: user.username, providerEventId, eventType, status: 'pending', createdAt: now.toISOString() };
          }
          if (!record) {
            return next(new ApiError('CONFLICT', 'Duplicate webhook event could not be resolved. Retry the delivery.'));
          }
        } else {
          throw error;
        }
      }

      if (!duplicate) {
        await recordActivity(prisma, {
          username: user.username,
          action: ACTIVITY_ACTIONS.WEBHOOK_EVENT_INGESTED,
          metadata: { webhook_event_id: record.id, provider_event_id: providerEventId, event_type: eventType },
          req,
        });
      }

      return res.status(duplicate ? 200 : 201).json({
        ok: true,
        duplicate,
        event: {
          id: record.id,
          provider_event_id: record.providerEventId,
          event_type: record.eventType,
          status: record.status,
          created_at: (record.createdAt instanceof Date ? record.createdAt : new Date(record.createdAt)).toISOString(),
        },
      });
    } catch (err) {
      if (err.statusCode) return next(err);
      logger.error('[webhooks] POST /webhooks/ingest failed:', err.message);
      const generic = new Error('Failed to ingest webhook event');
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