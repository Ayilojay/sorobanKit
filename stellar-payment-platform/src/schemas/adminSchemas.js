'use strict';

const { z } = require('zod');
const { sanitized } = require('./common');

/**
 * Zod issue formatter that keeps validation errors actionable without echoing
 * the rejected input value back to the caller. Zod's default issue objects
 * include the raw `received` value, which for admin payloads can contain
 * addresses, hashes, or free-form reasons; we strip it so error responses
 * never reflect sensitive request data.
 */
function formatIssues(error) {
  return error.issues.map((issue) => {
    const { received, ...rest } = issue;
    return rest;
  });
}

/**
 * Attach the redacting formatter to a schema so `safeParse` failures can be
 * surfaced with `formatIssues(result.error)`.
 */
function withRedactedErrors(schema) {
  return schema;
}
=======

/** GET /transactions/export query. */
const exportQuerySchema = z
  .object({
    address: z.string({ error: 'address is required' }).trim().min(1, 'address is required'),
    order: z.enum(['asc', 'desc']).default('desc'),
  })
  .loose();

/** POST /admin/block */
const adminBlockBodySchema = z
  .object({
    address: z.string({ error: 'Missing or invalid address' }).trim().min(1, 'Missing or invalid address'),
  })
  .loose();

/**
 * GET /admin/export query.
 *
 * - `format`    csv (default) | json
 * - `startDate` optional ISO date string (YYYY-MM-DD), inclusive lower bound
 * - `endDate`   optional ISO date string (YYYY-MM-DD), inclusive upper bound
 */
const adminExportQuerySchema = z
  .object({
    format: z.enum(['csv', 'json']).catch('csv'),
    limit: z.string().regex(/^[0-9]+$/, 'limit must be a positive integer')
      .transform(Number).pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional(),
    startDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .optional(),
    endDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .optional(),
  })
  .loose()
  .refine(
    (value) => {
      if (value.startDate && value.endDate) {
        return new Date(value.startDate) <= new Date(value.endDate);
      }
      return true;
    },
    { error: 'startDate must be on or before endDate', path: ['startDate'] },
  );

/**
 * GET /admin/stats/routing query.
 *
 * - `startDate` optional ISO date string (YYYY-MM-DD), inclusive lower bound
 * - `endDate`   optional ISO date string (YYYY-MM-DD), inclusive upper bound
 * - `groupBy`   optional grouping interval ('day' | 'week' | 'month'), defaults to 'day'
 * - `interval`  optional alias for groupBy ('day' | 'week' | 'month')
 * - `assetCode` optional Stellar asset code filter
 */
const adminRoutingStatsQuerySchema = z
  .object({
    startDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .optional(),
    endDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .optional(),
    groupBy: z.enum(['day', 'week', 'month']).optional().default('day'),
    interval: z.enum(['day', 'week', 'month']).optional(),
    assetCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{1,12}$/, 'assetCode must be 1-12 uppercase letters or digits')
      .optional(),
  })
  .loose()
  .refine(
    (value) => {
      if (value.startDate && value.endDate) {
        return new Date(value.startDate) <= new Date(value.endDate);
      }
      return true;
    },
    { error: 'startDate must be on or before endDate', path: ['startDate'] },
  );
/** POST /auth/api-keys - generate a new API key */
const createApiKeyBodySchema = z
  .object({
    name: sanitized(
      z
        .string({ error: 'name is required' })
        .trim()
        .min(1, 'name cannot be empty')
        .max(100, 'name must be 100 characters or less'),
    ),
    owner_id: sanitized(
      z
        .string({ error: 'owner_id is required' })
        .trim()
        .min(1, 'owner_id cannot be empty')
        .max(256, 'owner_id must be 256 characters or less'),
    ),
    scopes: z
      .string()
      .trim()
      .optional()
      .default('read,write')
      .refine(
        (val) => val.split(',').every((s) => ['read', 'write', 'admin'].includes(s.trim())),
        { error: 'scopes must be a comma-separated list of: read, write, admin' },
      ),
    expires_in_hours: z
      .number({ error: 'expires_in_hours must be a number' })
      .int()
      .min(1, 'expires_in_hours must be at least 1')
      .max(8760, 'expires_in_hours must be at most 8760 (1 year)')
      .optional(),
  })
  .loose();

/** POST /auth/api-keys/:id/revoke - revoke an API key */
const revokeApiKeyBodySchema = z
  .object({
    revoked_by: sanitized(
      z
        .string({ error: 'revoked_by is required' })
        .trim()
        .min(1, 'revoked_by cannot be empty')
        .max(256, 'revoked_by must be 256 characters or less'),
    ),
  })
  .loose();

/**
 * POST /auth/api-keys/:id/rotate - rotate an API key with a bounded overlap window.
 *
 * The predecessor key remains valid until `overlap_hours` elapse (or until it is
 * explicitly revoked). `grace_period_hours` is retained as a backwards-compatible
 * alias for `overlap_hours`; when both are supplied they must agree.
 */
const rotateApiKeyBodySchema = z
  .object({
    name: sanitized(
      z
        .string()
        .trim()
        .min(1, 'name cannot be empty')
        .max(100, 'name must be 100 characters or less'),
    ).optional(),
    overlap_hours: z
      .number({ error: 'overlap_hours must be a number' })
      .int('overlap_hours must be an integer')
      .min(0, 'overlap_hours must be at least 0')
      .max(24, 'overlap_hours must be at most 24')
      .optional(),
    grace_period_hours: z
      .number({ error: 'grace_period_hours must be a number' })
      .int('grace_period_hours must be an integer')
      .min(0, 'grace_period_hours must be at least 0')
      .max(24, 'grace_period_hours must be at most 24')
      .optional(),
    revoked_by: sanitized(
      z
        .string()
        .trim()
        .min(1, 'revoked_by cannot be empty')
        .max(256, 'revoked_by must be 256 characters or less'),
    ).optional(),
    rotated_by: sanitized(
      z
        .string()
        .trim()
        .min(1, 'rotated_by cannot be empty')
        .max(256, 'rotated_by must be 256 characters or less'),
    ).optional(),
  })
  .loose()
  .refine(
    (value) =>
      value.overlap_hours === undefined ||
      value.grace_period_hours === undefined ||
      value.overlap_hours === value.grace_period_hours,
    { error: 'overlap_hours and grace_period_hours must agree when both are provided', path: ['overlap_hours'] },
  )
  .transform((value) => ({
    ...value,
    overlap_hours: value.overlap_hours ?? value.grace_period_hours ?? 1,
  }));

/**
 * Per-API-key rate-limit policy (issue #643).
 *
 * Bounds are intentionally conservative so a misconfigured policy cannot
 * exhaust process memory or lock a key out of the platform:
 *
 * - `requests_per_window` 1..100000 (requests allowed per window)
 * - `window_seconds`      1..86400  (window duration, 1 second .. 1 day)
 * - `burst`               0..100000 (extra tokens allowed above the steady rate)
 * - `enabled`             boolean, defaults to true
 *
 * All fields are optional on input; omitted fields fall back to the safe
 * defaults applied by the rate-limit policy service.
 */
const RATE_LIMIT_POLICY_LIMITS = Object.freeze({
  requestsPerWindow: { min: 1, max: 100000 },
  windowSeconds: { min: 1, max: 86400 },
  burst: { min: 0, max: 100000 },
});

const rateLimitPolicyFields = {
  requests_per_window: z
    .number({ error: 'requests_per_window must be a number' })
    .int('requests_per_window must be an integer')
    .min(
      RATE_LIMIT_POLICY_LIMITS.requestsPerWindow.min,
      `requests_per_window must be at least ${RATE_LIMIT_POLICY_LIMITS.requestsPerWindow.min}`,
    )
    .max(
      RATE_LIMIT_POLICY_LIMITS.requestsPerWindow.max,
      `requests_per_window must be at most ${RATE_LIMIT_POLICY_LIMITS.requestsPerWindow.max}`,
    )
    .optional(),
  window_seconds: z
    .number({ error: 'window_seconds must be a number' })
    .int('window_seconds must be an integer')
    .min(
      RATE_LIMIT_POLICY_LIMITS.windowSeconds.min,
      `window_seconds must be at least ${RATE_LIMIT_POLICY_LIMITS.windowSeconds.min}`,
    )
    .max(
      RATE_LIMIT_POLICY_LIMITS.windowSeconds.max,
      `window_seconds must be at most ${RATE_LIMIT_POLICY_LIMITS.windowSeconds.max}`,
    )
    .optional(),
  burst: z
    .number({ error: 'burst must be a number' })
    .int('burst must be an integer')
    .min(RATE_LIMIT_POLICY_LIMITS.burst.min, `burst must be at least ${RATE_LIMIT_POLICY_LIMITS.burst.min}`)
    .max(RATE_LIMIT_POLICY_LIMITS.burst.max, `burst must be at most ${RATE_LIMIT_POLICY_LIMITS.burst.max}`)
    .optional(),
  enabled: z.boolean({ error: 'enabled must be a boolean' }).optional(),
};

/** POST /auth/api-keys - optional inline rate-limit policy for the new key. */
const createApiKeyRateLimitPolicySchema = z.object(rateLimitPolicyFields).loose();

/** PUT /auth/api-keys/:id/rate-limit - set or replace a key's rate-limit policy. */
const updateApiKeyRateLimitPolicyBodySchema = z
  .object(rateLimitPolicyFields)
  .loose()
  .refine(
    (value) =>
      value.requests_per_window !== undefined ||
      value.window_seconds !== undefined ||
      value.burst !== undefined ||
      value.enabled !== undefined,
    { error: 'at least one rate-limit policy field is required' },
  );

/** Step-up protected administrative actions. */
const STEP_UP_ACTIONS = ['contract_upgrade', 'treasury_change', 'bulk_export'];

/** Payload hash: lowercase hex SHA-256 digest. */
const payloadHashSchema = z
  .string({ error: 'payload_hash is required' })
  .trim()
  .regex(/^[a-f0-9]{64}$/, 'payload_hash must be a 64-character lowercase hex SHA-256 digest');

/**
 * POST /admin/step-up/challenges - issue a short-lived, single-use step-up challenge.
 *
 * Either `payload_hash` (precomputed digest) or `payload` (raw JSON body that the
 * server hashes) must be supplied so the challenge is bound to the exact action.
 */
const stepUpChallengeBodySchema = z
  .object({
    action: z.enum(STEP_UP_ACTIONS, { error: `action must be one of: ${STEP_UP_ACTIONS.join(', ')}` }),
    payload_hash: payloadHashSchema.optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    reason: sanitized(
      z
        .string()
        .trim()
        .min(1, 'reason cannot be empty')
        .max(500, 'reason must be 500 characters or less'),
    ).optional(),
  })
  .loose()
  .refine((value) => value.payload_hash !== undefined || value.payload !== undefined, {
    error: 'either payload_hash or payload is required',
    path: ['payload_hash'],
  });

/** POST /admin/step-up/confirm - confirm a step-up challenge. */
const stepUpConfirmBodySchema = z
  .object({
    challenge_id: sanitized(
      z
        .string({ error: 'challenge_id is required' })
        .trim()
        .min(1, 'challenge_id cannot be empty')
        .max(128, 'challenge_id must be 128 characters or less'),
    ),
    payload_hash: payloadHashSchema,
    action: z.enum(STEP_UP_ACTIONS, { error: `action must be one of: ${STEP_UP_ACTIONS.join(', ')}` }).optional(),
  })
  .loose();

/** POST /admin/contracts/upgrade - contract upgrade (step-up protected). */
const contractUpgradeBodySchema = z
  .object({
    contract_id: sanitized(
      z
        .string({ error: 'contract_id is required' })
        .trim()
        .min(1, 'contract_id cannot be empty')
        .max(128, 'contract_id must be 128 characters or less'),
    ),
    wasm_hash: z
      .string({ error: 'wasm_hash is required' })
      .trim()
      .regex(/^[a-f0-9]{64}$/, 'wasm_hash must be a 64-character lowercase hex SHA-256 digest'),
    step_up_challenge_id: sanitized(
      z
        .string({ error: 'step_up_challenge_id is required' })
        .trim()
        .min(1, 'step_up_challenge_id cannot be empty')
        .max(128, 'step_up_challenge_id must be 128 characters or less'),
    ),
    payload_hash: payloadHashSchema,
    reason: sanitized(
      z
        .string()
        .trim()
        .min(1, 'reason cannot be empty')
        .max(500, 'reason must be 500 characters or less'),
    ).optional(),
  })
  .loose();

module.exports = {
  exportQuerySchema,
  adminBlockBodySchema,
  adminExportQuerySchema,
  adminRoutingStatsQuerySchema,
  createApiKeyBodySchema,
  revokeApiKeyBodySchema,
  rotateApiKeyBodySchema,
  RATE_LIMIT_POLICY_LIMITS,
  createApiKeyRateLimitPolicySchema,
  updateApiKeyRateLimitPolicyBodySchema,
  STEP_UP_ACTIONS,
  payloadHashSchema,
  stepUpChallengeBodySchema,
  stepUpConfirmBodySchema,
  contractUpgradeBodySchema,
  formatIssues,
};
