'use strict';

const { ApiError } = require('../errors');
const {
  hashKey,
  safeCompareHash,
  validateApiKey,
} = require('../services/apiKeyService');

// Single source of truth for API key scope derivation. The published
// administrative permission matrix (docs/api-key-permission-matrix.md) mirrors
// this table; keep both in sync when adding scopes or routes.
//
// - `admin` is path-based and applies to every method under /admin (after the
//   optional /api and /api/vN prefixes are stripped).
// - `read` covers GET/HEAD on all other paths.
// - `write` covers POST/PUT/PATCH/DELETE on all other paths.
// - OPTIONS (CORS preflight) requires no scope.
// - Any other method (e.g. TRACE) resolves to no required scope and is not
//   gated by the scope middleware.
const API_KEY_SCOPE_POLICY = [
  {
    scope: 'admin',
    matches: ({ path }) => /^\/admin(?:\/|$)/.test(path),
  },
  {
    scope: 'read',
    methods: new Set(['GET', 'HEAD']),
    matches: () => true,
  },
  {
    scope: 'write',
    methods: new Set(['POST', 'PUT', 'PATCH', 'DELETE']),
    matches: () => true,
  },
];

const normalizeApiPath = (path) =>
  path
    .replace(/^\/api\/v\d+(?=\/|$)/, '')
    .replace(/^\/api(?=\/|$)/, '') || '/';

const requiredScopeForRequest = ({ method, path }) => {
  const request = { method: method.toUpperCase(), path: normalizeApiPath(path) };
  if (request.method === 'OPTIONS') return null;

  const policy = API_KEY_SCOPE_POLICY.find(
    ({ methods, matches }) =>
      (!methods || methods.has(request.method)) && matches(request),
  );
  return policy?.scope ?? null;
};

const DEFAULT_RATE_LIMIT_POLICY = Object.freeze({
  requestsPerWindow: 60,
  windowSeconds: 60,
  burst: 10,
  enabled: true,
});

const toPositiveInteger = (value, fallback) => {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const normalizeRateLimitPolicy = (policy) => {
  const source = policy && typeof policy === 'object' ? policy : {};
  return {
    requestsPerWindow: toPositiveInteger(
      source.requestsPerWindow,
      DEFAULT_RATE_LIMIT_POLICY.requestsPerWindow,
    ),
    windowSeconds: toPositiveInteger(
      source.windowSeconds,
      DEFAULT_RATE_LIMIT_POLICY.windowSeconds,
    ),
    burst: toPositiveInteger(source.burst, DEFAULT_RATE_LIMIT_POLICY.burst),
    enabled:
      typeof source.enabled === 'boolean'
        ? source.enabled
        : DEFAULT_RATE_LIMIT_POLICY.enabled,
  };
};

// Credential lookup order: X-API-Key header, then ?api_key= query param, then
// an `Authorization: Bearer sk_live_...` header. Only the sk_live_ prefix is
// accepted as a bearer credential; other bearer tokens are ignored so they can
// be handled by other auth mechanisms. Blank/whitespace values are treated as
// absent (no credential) rather than as an invalid key.
const getRequestApiKey = (req) => {
  const headerKey = req.headers['x-api-key'];
  const queryKey = req.query?.api_key;
  const authorization = req.headers.authorization;
  const bearerKey =
    typeof authorization === 'string' && /^Bearer sk_live_/i.test(authorization)
      ? authorization.slice(7)
      : null;
  const apiKey = headerKey || queryKey || bearerKey;
  return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
};

// Missing credentials are not rejected here: req.apiKeyRecord is left null and
// downstream route middleware decides whether the endpoint is public or
// requires authentication. Present-but-invalid credentials (unknown, revoked,
// or past the rotation overlap window) fail with UNAUTHENTICATED. Error
// messages never echo the supplied key material.
const apiKeyAuthentication = async (req, res, next) => {
  const apiKey = getRequestApiKey(req);
  if (!apiKey) {
    req.apiKeyRecord = null;
    return next();
  }

  try {
    if (
      process.env.ADMIN_API_KEY &&
      safeCompareHash(hashKey(apiKey), hashKey(process.env.ADMIN_API_KEY))
    ) {
      // Compatibility fallback: the static ADMIN_API_KEY env var predates the
      // managed key store and cannot participate in rotation. It is marked so
      // downstream auditing can distinguish it from managed key records. It
      // always carries the `admin` scope, which satisfies every scope check.
      req.apiKeyRecord = {
        id: 'legacy-admin-key',
        scopes: ['admin'],
        source: 'legacy-env',
        legacy: true,
        predecessorId: null,
        successorId: null,
        overlapExpiresAt: null,
        rateLimitPolicy: normalizeRateLimitPolicy(null),
      };
      return next();
    }

    const record = await validateApiKey(apiKey);
    if (!record) {
      return next(new ApiError('UNAUTHENTICATED', 'Invalid or expired API key'));
    }

    // validateApiKey already filters revoked keys and keys past their overlap
    // window; re-check here so a stale or custom validator cannot leak them.
    if (record.revokedAt) {
      return next(new ApiError('UNAUTHENTICATED', 'Invalid or expired API key'));
    }
    if (record.overlapExpiresAt && Date.parse(record.overlapExpiresAt) <= Date.now()) {
      return next(new ApiError('UNAUTHENTICATED', 'Invalid or expired API key'));
    }

    // Attach rotation lineage so downstream handlers and audit logs can trace
    // predecessor/successor relationships across an overlapping rotation.
    req.apiKeyRecord = {
      ...record,
      source: record.source || 'managed',
      legacy: false,
      predecessorId: record.predecessorId ?? null,
      successorId: record.successorId ?? null,
      overlapExpiresAt: record.overlapExpiresAt ?? null,
      rateLimitPolicy: normalizeRateLimitPolicy(
        record.rateLimitPolicy ?? record.rateLimit,
      ),
    };
    return next();
  } catch (err) {
    return next(
      new ApiError('SERVICE_UNAVAILABLE', 'API key authentication is unavailable', {
        cause: err,
      }),
    );
  }
};

// Requests without an authenticated key record pass through untouched so
// public routes and other auth schemes keep working. The `admin` scope is a
// superset: it satisfies admin, read, and write requirements.
const apiKeyScopeMiddleware = (req, res, next) => {
  if (!req.apiKeyRecord) return next();

  const requiredScope = requiredScopeForRequest(req);
  if (!requiredScope) return next();

  const scopes = Array.isArray(req.apiKeyRecord.scopes)
    ? req.apiKeyRecord.scopes
    : [];
  if (scopes.includes('admin') || scopes.includes(requiredScope)) return next();

  return next(
    new ApiError('FORBIDDEN', 'Insufficient API key scope', {
      details: [
        {
          field: 'scopes',
          message: `This endpoint requires the ${requiredScope} scope.`,
        },
      ],
    }),
  );
};

module.exports = {
  API_KEY_SCOPE_POLICY,
  DEFAULT_RATE_LIMIT_POLICY,
  normalizeApiPath,
  normalizeRateLimitPolicy,
  requiredScopeForRequest,
  getRequestApiKey,
  apiKeyAuthentication,
  apiKeyScopeMiddleware,
};
