'use strict';

const crypto = require('crypto');
const { getTrustedClientIp } = require('./trusted-proxy');

const WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000;
const RATE_LIMIT_AUTHENTICATED =
  parseInt(process.env.RATE_LIMIT_AUTHENTICATED, 10) || 1000;
const RATE_LIMIT_ANONYMOUS =
  parseInt(process.env.RATE_LIMIT_ANONYMOUS, 10) || 100;

const buckets = new Map();

// Conservative per-API-key policy defaults. Policies are keyed by API key ID
// (never by the raw key material) so limits can be tuned per key without
// storing or logging secrets.
const DEFAULT_API_KEY_POLICY = Object.freeze({
  limit: RATE_LIMIT_AUTHENTICATED,
  windowMs: WINDOW_MS,
});

function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

function resolveApiKeyPolicy(apiKeyId) {
  if (!apiKeyId || typeof apiKeyId !== 'string') {
    return DEFAULT_API_KEY_POLICY;
  }
  const policies = rateLimit.apiKeyPolicies;
  const policy = policies && Object.prototype.hasOwnProperty.call(policies, apiKeyId)
    ? policies[apiKeyId]
    : null;
  if (!policy) {
    return DEFAULT_API_KEY_POLICY;
  }
  const limit = Number.isFinite(policy.limit) && policy.limit > 0
    ? Math.floor(policy.limit)
    : DEFAULT_API_KEY_POLICY.limit;
  const windowMs = Number.isFinite(policy.windowMs) && policy.windowMs > 0
    ? Math.floor(policy.windowMs)
    : DEFAULT_API_KEY_POLICY.windowMs;
  return { limit, windowMs };
}

function getClientKey(req) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey && typeof apiKey === 'string' && apiKey.trim() !== '') {
    const apiKeyId = req.apiKeyId || hashApiKey(apiKey.trim());
    const policy = resolveApiKeyPolicy(apiKeyId);
    return {
      key: `auth:${apiKeyId}`,
      limit: policy.limit,
      windowMs: policy.windowMs,
    };
  }
  // Only trust X-Forwarded-For when the request came through a configured
  // trusted proxy; otherwise fall back to the socket address.
  const ip = getTrustedClientIp(req) || 'unknown';
  return { key: `anon:${ip}`, limit: RATE_LIMIT_ANONYMOUS, windowMs: WINDOW_MS };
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
  const { key, limit, windowMs } = getClientKey(req);
  const effectiveWindowMs = windowMs || WINDOW_MS;

  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= effectiveWindowMs) {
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
