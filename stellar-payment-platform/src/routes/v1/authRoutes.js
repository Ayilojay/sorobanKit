const express = require('express');
const xss = require('xss');
const { validateSchema } = require('../../middleware/validateSchema');
const { ApiError } = require('../../errors');
const { requireJson } = require('../../middleware/requireJson');
const { verifyEmailBodySchema, verifyEmailConfirmBodySchema } = require('../../schemas');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { signToken } = require('../../utils/jwt');

module.exports = (redisClient) => {
  const router = express.Router();
  const { logger } = require('../../logger');

  const makeKey = (email) => `email_verification:${email.toLowerCase()}`;

  // Atomically compare-and-delete the stored challenge so a code can be
  // consumed at most once, even under concurrent confirm requests.
  // Returns 1 when the stored value matched and was deleted, 0 otherwise.
  const CONSUME_SCRIPT = `
    local stored = redis.call('GET', KEYS[1])
    if not stored then
      return 0
    end
    if stored ~= ARGV[1] then
      return 0
    end
    redis.call('DEL', KEYS[1])
    return 1
  `;

  const consumeChallenge = async (key, code) => {
    if (typeof redisClient.eval === 'function') {
      const result = await redisClient.eval(CONSUME_SCRIPT, {
        keys: [key],
        arguments: [String(code)],
      });
      return Number(result) === 1;
    }
    // Fallback for clients without EVAL support: GETDEL is atomic and
    // guarantees single-use, though a mismatched code also consumes the
    // challenge (the caller must request a new one).
    if (typeof redisClient.getDel === 'function') {
      const stored = await redisClient.getDel(key);
      return stored !== null && stored !== undefined && stored === String(code);
    }
    if (typeof redisClient.getdel === 'function') {
      const stored = await redisClient.getdel(key);
      return stored !== null && stored !== undefined && stored === String(code);
    }
    throw new ApiError('SERVICE_UNAVAILABLE', 'Redis client does not support atomic verification');
  };

  // Redis holds the OTPs, so an unconfigured client is reported before the
  // payload is inspected.
  const requireRedis = (req, res, next) => {
    if (!redisClient) {
      return next(new ApiError('SERVICE_UNAVAILABLE', 'Redis is not configured'));
    }
    return next();
  };

  // POST /auth/verify-email
  // Body: { email }
  
/**
 * @openapi
 * /verify-email:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /verify-email
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/verify-email', requireRedis, requireJson, validateSchema({ body: verifyEmailBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const safeEmail = xss(req.body.email);

      // Generate 6-digit OTP
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const key = makeKey(safeEmail);

      // Store in Redis with 10 minute TTL
      await redisClient.set(key, otp, { EX: 600 });

      // In production this should send an email. For now log the OTP so devs can test.
      logger.info(`[Correlation ID: ${req.correlationId}] Sent OTP for ${safeEmail}`);
      logger.debug(`[Correlation ID: ${req.correlationId}] OTP for ${safeEmail}: ${otp}`);

      return res.json({ ok: true, method: 'email', message: 'OTP sent' });
    } catch (err) {
      return next(err);
    }
  }));

  // POST /auth/verify-email/confirm
  // Body: { email, code }
  
/**
 * @openapi
 * /verify-email/confirm:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /verify-email/confirm
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/verify-email/confirm', requireRedis, requireJson, validateSchema({ body: verifyEmailConfirmBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const safeEmail = xss(req.body.email);
      const { code } = req.body;

      const key = makeKey(safeEmail);
      const stored = await redisClient.get(key);

      if (!stored) {
        return next(new ApiError('NOT_FOUND', 'Verification code not found or expired'));
      }

      if (stored !== String(code)) {
        return next(new ApiError('INVALID_INPUT', 'Invalid verification code'));
      }

      // Atomically consume the challenge so it cannot be replayed or used by
      // a concurrent request. A failed consumption means another request won
      // the race or the challenge expired in between.
      const consumed = await consumeChallenge(key, code);
      if (!consumed) {
        return next(new ApiError('CONFLICT', 'Verification code has already been used or expired'));
      }

      // Issue a signed RS256 JWT so the caller can authenticate subsequent requests.
      let token = null;
      try {
        token = signToken({ sub: safeEmail, email: safeEmail });
      } catch {
        // JWT keys not configured — return verification result without a token.
      }

      return res.json({ ok: true, verified: true, ...(token && { token }) });
    } catch (err) {
      return next(err);
    }
  }));

  return router;
};
