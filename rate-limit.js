'use strict';

const crypto = require('crypto');

const WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000;
const RATE_LIMIT_AUTHENTICATED =
  parseInt(process.env.RATE_LIMIT_AUTHENTICATED, 10) || 1000;
const RATE_LIMIT_ANONYMOUS =
  parseInt(process.env.RATE_LIMIT_ANONYMOUS, 10) || 100;

const buckets = new Map();

function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

function getClientKey(req) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey && typeof apiKey === 'string' && apiKey.trim() !== '') {
    return { key: `auth:${hashApiKey(apiKey.trim())}`, limit: RATE_LIMIT_AUTHENTICATED };
  }
  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  return { key: `anon:${ip}`, limit: RATE_LIMIT_ANONYMOUS };
}

function computeDecision(bucket, limit, now) {
  const resetAt = bucket.start + WINDOW_MS;
  const resetMs = Math.max(0, resetAt - now);
  const remaining = Math.max(0, limit - bucket.count);
  const allowed = bucket.count <= limit;
  const reason = allowed ? 'allowed' : 'rate_limited';

  return {
    allowed,
    limit,
    remaining,
    resetAt,
    resetMs,
    reason,
  };
}

function applyDecisionHeaders(res, decision) {
  const resetSeconds = Math.ceil(decision.resetAt / 1000);
  const retryAfterSeconds = Math.max(1, Math.ceil(decision.resetMs / 1000));

  res.setHeader('RateLimit-Limit', String(decision.limit));
  res.setHeader('RateLimit-Remaining', String(decision.remaining));
  res.setHeader('RateLimit-Reset', String(retryAfterSeconds));

  res.setHeader('X-RateLimit-Limit', String(decision.limit));
  res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
  res.setHeader('X-RateLimit-Reset', String(resetSeconds));

  if (!decision.allowed) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const { key, limit } = getClientKey(req);

  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= WINDOW_MS) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }

  bucket.count += 1;

  const decision = computeDecision(bucket, limit, now);
  applyDecisionHeaders(res, decision);

  if (!decision.allowed) {
    return res.status(429).json({
      error: 'Too Many Requests',
      reason: decision.reason,
      limit: decision.limit,
      remaining: decision.remaining,
      resetAt: new Date(decision.resetAt).toISOString(),
    });
  }

  return next();
}

module.exports = rateLimit;
module.exports.rateLimit = rateLimit;
module.exports.getClientKey = getClientKey;
module.exports.hashApiKey = hashApiKey;
module.exports.computeDecision = computeDecision;
module.exports.applyDecisionHeaders = applyDecisionHeaders;
module.exports.RATE_LIMIT_AUTHENTICATED = RATE_LIMIT_AUTHENTICATED;
module.exports.RATE_LIMIT_ANONYMOUS = RATE_LIMIT_ANONYMOUS;
module.exports.WINDOW_MS = WINDOW_MS;
