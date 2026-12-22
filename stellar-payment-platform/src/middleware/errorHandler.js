'use strict';

const crypto = require('crypto');
const { logger } = require('../logger');
const {
  ApiError,
  ERROR_CODES,
  codeForStatus,
  errorBody,
  DEFAULT_MESSAGES,
} = require('../errors');

/**
 * Recognises deadline/timeout failures from the deadline utility, Node's
 * AbortSignal, and common driver error shapes (Prisma P2024, pg 57014,
 * generic `code === 'ETIMEDOUT'`).
 */
const isTimeoutError = (err) => {
  if (!err || typeof err !== 'object') {
    return false;
  }

  if (err.code === 'REQUEST_TIMEOUT' || err.code === 'ETIMEDOUT') {
    return true;
  }

  // Prisma: "Timed out fetching a new connection from the connection pool".
  if (err.code === 'P2024') {
    return true;
  }

  // PostgreSQL: query_canceled (statement_timeout).
  if (err.code === '57014') {
    return true;
  }

  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return true;
  }

  if (err.isTimeout === true || err.timeout === true) {
    return true;
  }

  return false;
};

// Bounds for the Retry-After guidance we emit on rate-limit rejections. The
// minimum avoids telling clients to retry "in 0 seconds" (which invites a hot
// loop); the maximum caps how far out we will ever ask a client to wait.
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * Normalises a raw retry hint (seconds, milliseconds, or a Date/epoch reset
 * timestamp) into a whole number of seconds clamped to sane bounds.
 * Returns null when no usable hint is available.
 */
const normaliseRetryAfterSeconds = (raw, now = Date.now()) => {
  if (raw === undefined || raw === null) {
    return null;
  }

  let seconds;
  if (raw instanceof Date) {
    seconds = Math.ceil((raw.getTime() - now) / 1000);
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    // A value this large is an epoch timestamp rather than a duration.
    seconds = raw > 1e12 ? Math.ceil((raw - now) / 1000) : Math.ceil(raw);
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return null;
    }
    seconds = parsed > 1e12 ? Math.ceil((parsed - now) / 1000) : Math.ceil(parsed);
  } else {
    return null;
  }

  if (!Number.isFinite(seconds)) {
    return null;
  }

  return Math.min(
    MAX_RETRY_AFTER_SECONDS,
    Math.max(MIN_RETRY_AFTER_SECONDS, seconds),
  );
};

/**
 * Extracts a retry hint from an error or its details without exposing any
 * internal limiter state. Accepts `retryAfter`, `retryAfterSeconds`,
 * `retryAfterMs`, or `resetAt`/`reset` timestamps.
 */
const extractRetryHint = (err, details) => {
  const sources = [err, details].filter(
    (s) => s && typeof s === 'object',
  );
  for (const source of sources) {
    if (source.retryAfter !== undefined && source.retryAfter !== null) {
      return source.retryAfter;
    }
    if (
      source.retryAfterSeconds !== undefined &&
      source.retryAfterSeconds !== null
    ) {
      return source.retryAfterSeconds;
    }
    if (source.retryAfterMs !== undefined && source.retryAfterMs !== null) {
      const ms = Number(source.retryAfterMs);
      return Number.isFinite(ms) ? ms / 1000 : null;
    }
    if (source.resetAt !== undefined && source.resetAt !== null) {
      return source.resetAt;
    }
    if (source.reset !== undefined && source.reset !== null) {
      return source.reset;
    }
  }
  return null;
};

/**
 * Maps errors thrown by libraries, which carry their own conventions rather
 * than a code, onto the platform's codes.
 */
const classify = (err, req, isPrismaConnectionError) => {
  if (err instanceof ApiError) {
    return {
      code: err.code,
      statusCode: err.statusCode,
      message: err.message,
      details: err.details,
      retryable: err.retryable,
      expected: true,
      retryHint: extractRetryHint(err, err.details),
    };
  }

  if (
    typeof isPrismaConnectionError === 'function' &&
    isPrismaConnectionError(err)
  ) {
    return {
      code: 'SERVICE_UNAVAILABLE',
      statusCode: 503,
      message: DEFAULT_MESSAGES.SERVICE_UNAVAILABLE,
      retryable: true,
      expected: true,
    };
  }

  // body-parser rejects oversized payloads with its own type tag.
  if (err.type === 'entity.too.large') {
    const bytes = req && req.bodySizeLimit;
    const maxKb = bytes ? Math.round(bytes / 1024) : 10;
    return {
      code: 'PAYLOAD_TOO_LARGE',
      statusCode: 413,
      message: `Payload too large. Maximum allowed size for this endpoint is ${maxKb}kb.`,
    };
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return { code: 'INVALID_INPUT', statusCode: 400, message: 'Malformed JSON payload' };
  }

  // Request deadline / timeout errors (e.g. from the deadline utility or a
  // driver-level query timeout). These are expected, retryable failures and
  // must never surface query text or driver internals to the client.
  if (isTimeoutError(err)) {
    return {
      code: 'REQUEST_TIMEOUT',
      statusCode: 504,
      message: DEFAULT_MESSAGES.REQUEST_TIMEOUT,
      retryable: true,
      expected: true,
    };
  }

  const statusCode = err.statusCode || err.status || 500;
  return {
    code: err.code && Object.hasOwn(ERROR_CODES, err.code)
      ? err.code
      : codeForStatus(statusCode),
    statusCode,
    message: err.message || DEFAULT_MESSAGES.INTERNAL_ERROR,
    details: err.details,
    retryable: err.retryable,
    retryHint: extractRetryHint(err, err.details),
  };
};

/**
 * Terminal error handler: the single place an error becomes a response.
 *
 * Every failure leaves as
 * `{ success: false, error: { code, message, details? } }`, plus the
 * correlation id and, for 5xx, a reference id that ties the response to the
 * logged stack.
 *
 * A 5xx raised by an unexpected throw reports the generic message so internals
 * are never leaked, with the detail kept in the log under the reference id. A
 * message an author chose deliberately via ApiError is sent as written.
 */
const buildErrorHandler = (isPrismaConnectionError) =>
  // eslint-disable-next-line no-unused-vars
  (err, req, res, _next) => {
    const { code, statusCode, message, details, retryable, expected, retryHint } =
      classify(err, req, isPrismaConnectionError);
    if (res.headersSent) {
      return;
    }

    // Rate-limit rejections carry structured Retry-After guidance so clients
    // can back off deterministically. The status code and RATE_LIMITED code
    // stay stable; only the retry metadata is added.
    let rateLimitDetails = details;
    if (statusCode === 429 || code === 'RATE_LIMITED') {
      const now = Date.now();
      const retryAfterSeconds =
        normaliseRetryAfterSeconds(retryHint, now) ?? MIN_RETRY_AFTER_SECONDS;
      const resetAt = new Date(now + retryAfterSeconds * 1000).toISOString();
      res.set('Retry-After', String(retryAfterSeconds));
      rateLimitDetails = {
        ...(details && typeof details === 'object' ? details : {}),
        retryAfter: retryAfterSeconds,
        resetAt,
      };
    }

    if (statusCode >= 500) {
      // Always mint a safe reference id so the response can be tied to the
      // logged stack without exposing server internals to the client.
      const referenceId = crypto.randomUUID();
      if (process.env.NODE_ENV !== 'test') {
        console.warn(`[Correlation ID: ${req.correlationId}] [Error ID: ${referenceId}]`, err);
      }
      logger.error(`[Correlation ID: ${req.correlationId}] [Error ID: ${referenceId}]`, err);

      return res.status(statusCode).json(
        errorBody(code, expected ? message : DEFAULT_MESSAGES.INTERNAL_ERROR, {
          details: expected ? details : undefined,
          correlationId: req.correlationId,
          referenceId,
          retryable: Boolean(retryable),
        }),
      );
    }

    return res.status(statusCode).json(
      errorBody(code, message, {
        details: rateLimitDetails,
        correlationId: req.correlationId,
        retryable: Boolean(retryable),
      }),
    );
  };

/** Terminal 404 for unmatched routes, so misses use the same envelope. */
const notFoundHandler = (req, res) =>
  res.status(404).json(
    errorBody('NOT_FOUND', `Cannot ${req.method} ${req.path}`, {
      correlationId: req.correlationId,
      retryable: false,
    }),
  );

module.exports = {
  buildErrorHandler,
  notFoundHandler,
  classify,
  isTimeoutError,
  normaliseRetryAfterSeconds,
  MIN_RETRY_AFTER_SECONDS,
  MAX_RETRY_AFTER_SECONDS,
};
