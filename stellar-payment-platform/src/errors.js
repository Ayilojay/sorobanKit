'use strict';

/**
 * Machine-readable error codes and the HTTP status each maps to.
 *
 * The code is the stable part of the contract: clients branch on it rather
 * than on status alone or on message text, which is free to be reworded.
 */
const ERROR_CODES = {
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  GONE: 410,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  VALIDATION_FAILED: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  UPSTREAM_ERROR: 502,
  SERVICE_UNAVAILABLE: 503,
  REQUEST_TIMEOUT: 504,
};

/**
 * Fallback message per code, so `new ApiError(CODE)` never sends the raw code
 * as a human-facing message.
 */
const DEFAULT_MESSAGES = {
  INVALID_INPUT: 'Invalid request',
  UNAUTHENTICATED: 'Authentication required',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not Found',
  METHOD_NOT_ALLOWED: 'Method Not Allowed',
  GONE: 'Gone',
  CONFLICT: 'Conflict',
  PAYLOAD_TOO_LARGE: 'Payload Too Large',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported Media Type',
  VALIDATION_FAILED: 'Request validation failed',
  RATE_LIMITED: 'Too many requests, please try again later.',
  INTERNAL_ERROR: 'Internal Server Error',
  UPSTREAM_ERROR: 'Upstream request failed',
  SERVICE_UNAVAILABLE: 'Service Unavailable',
  REQUEST_TIMEOUT: 'The request took too long to complete. Please try again.',
};

/**
 * An error carrying everything the response envelope needs.
 *
 * Throw or pass to `next()` from anywhere; the error handler is the only place
 * that turns one into a response.
 */
class ApiError extends Error {
  /**
   * @param {keyof typeof ERROR_CODES} code
   * @param {string} [message] defaults to the code's generic message
   * @param {{ details?: unknown[], statusCode?: number, retryable?: boolean, retryAfter?: number, reset?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    const resolvedCode = Object.hasOwn(ERROR_CODES, code) ? code : 'INTERNAL_ERROR';
    super(message || DEFAULT_MESSAGES[resolvedCode] || resolvedCode, { cause: options.cause });

    this.name = 'ApiError';
    this.code = resolvedCode;
    this.statusCode = options.statusCode || ERROR_CODES[resolvedCode];
    if (typeof options.retryable === 'boolean') {
      this.retryable = options.retryable;
    }
    if (options.details) {
      this.details = options.details;
    }
    const retryAfter = normalizeRetryAfter(options.retryAfter);
    if (retryAfter !== undefined) {
      this.retryAfter = retryAfter;
    }
    const reset = normalizeReset(options.reset);
    if (reset !== undefined) {
      this.reset = reset;
    }
  }
}

/** Reverse lookup for errors that carry only a status (thrown by libraries). */
const RETRYABLE_ERROR_CODES = new Set([
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'UPSTREAM_ERROR',
  'SERVICE_UNAVAILABLE',
  'REQUEST_TIMEOUT',
]);

const codeForStatus = (statusCode) =>
  Object.keys(ERROR_CODES).find((code) => ERROR_CODES[code] === statusCode) ||
  (statusCode >= 500 ? 'INTERNAL_ERROR' : 'INVALID_INPUT');

/**
 * Normalizes a Retry-After hint to a non-negative whole number of seconds.
 * Anything else (negative, NaN, Infinity, non-numeric) is dropped so the
 * response never advertises an unusable wait time.
 */
const normalizeRetryAfter = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const seconds = Math.ceil(value);
  return seconds >= 0 ? seconds : undefined;
};

/**
 * Normalizes a rate-limit reset hint to a non-negative epoch timestamp in
 * seconds. Non-finite or negative values are dropped.
 */
const normalizeReset = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const seconds = Math.floor(value);
  return seconds >= 0 ? seconds : undefined;
};

/**
 * Maps a thrown error to a stable API error code without leaking internals.
 *
 * Timeouts (our own deadline or a driver/upstream timeout) are reported as
 * REQUEST_TIMEOUT so clients can retry; the original message is never
 * forwarded because it may contain query text or connection details.
 */
const classifyError = (error) => {
  if (error instanceof ApiError) return error;
  const name = error && typeof error.name === 'string' ? error.name : '';
  const code = error && typeof error.code === 'string' ? error.code : '';
  const isTimeout =
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ETIMEDOUT' ||
    code === 'REQUEST_TIMEOUT' ||
    code === '57014';
  if (isTimeout) {
    return new ApiError('REQUEST_TIMEOUT', undefined, { cause: error });
  }
  return new ApiError('INTERNAL_ERROR', undefined, { cause: error });
};

const safeDetails = (details) => {
  if (!Array.isArray(details)) return undefined;
  const fields = details
    .filter((detail) =>
      detail &&
      typeof detail.field === 'string' &&
      typeof detail.message === 'string',
    )
    .slice(0, 20)
    .map(({ field, message }) => ({
      field: field.slice(0, 128),
      message: message.slice(0, 256),
    }));
  return fields.length ? fields : undefined;
};

/**
 * Builds the response body. Kept separate from the handler so the shape has a
 * single definition that non-handler responders (rate limiter, 404) reuse.
 *
 * `retryAfter` (seconds to wait) and `reset` (epoch seconds when the limit
 * window resets) are additive, optional fields used by rate-limited responses
 * (issue #627). They are only emitted when they normalize to a usable value,
 * so existing clients that ignore them are unaffected.
 *
 * @returns {{ success: false, error: { code: string, message: string, retryable: boolean, details?: { field: string, message: string }[], retry_after?: number, reset?: number } }}
 */
const errorBody = (
  code,
  message,
  { details, correlationId, referenceId, retryable, retryAfter, reset } = {},
) => {
  const sanitizedDetails = safeDetails(details);
  const normalizedRetryAfter = normalizeRetryAfter(retryAfter);
  const normalizedReset = normalizeReset(reset);
  return {
    success: false,
    error: {
      code,
      message,
      retryable: retryable ?? RETRYABLE_ERROR_CODES.has(code),
      ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
      ...(normalizedRetryAfter !== undefined ? { retry_after: normalizedRetryAfter } : {}),
      ...(normalizedReset !== undefined ? { reset: normalizedReset } : {}),
    },
    ...(correlationId ? { correlation_id: correlationId } : {}),
    ...(referenceId ? { reference_id: referenceId } : {}),
  };
};

module.exports = {
  ApiError,
  ERROR_CODES,
  DEFAULT_MESSAGES,
  RETRYABLE_ERROR_CODES,
  codeForStatus,
  classifyError,
  errorBody,
  normalizeRetryAfter,
  normalizeReset,
};
