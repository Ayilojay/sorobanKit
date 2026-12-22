'use strict';

/**
 * Request deadline utility.
 *
 * Races an asynchronous operation against a timer and rejects with a typed
 * timeout error when the deadline is exceeded. Timers are always cleared on
 * completion (success, failure, or timeout) so no handles leak.
 *
 * Default timeout resolution order:
 *   1. Explicit `timeoutMs` argument (must be a positive finite number).
 *   2. `process.env.STATS_QUERY_DEADLINE_MS` (parsed as a positive integer).
 *   3. `DEFAULT_TIMEOUT_MS` fallback.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const ENV_VAR_NAME = 'STATS_QUERY_DEADLINE_MS';

/**
 * Typed error thrown when an operation exceeds its deadline.
 */
class DeadlineExceededError extends Error {
  /**
   * @param {number} timeoutMs - The deadline that was exceeded, in milliseconds.
   * @param {string} [label] - Optional operation label for diagnostics.
   */
  constructor(timeoutMs, label) {
    const suffix = label ? ` (${label})` : '';
    super(`Operation exceeded deadline of ${timeoutMs}ms${suffix}`);
    this.name = 'DeadlineExceededError';
    this.code = 'DEADLINE_EXCEEDED';
    this.timeoutMs = timeoutMs;
    if (label) {
      this.label = label;
    }
  }
}

/**
 * Parse a positive finite number from an env value.
 * @param {string|undefined} raw
 * @returns {number|null}
 */
function parsePositiveMs(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.floor(parsed);
}

/**
 * Resolve the effective timeout in milliseconds.
 * @param {number} [timeoutMs]
 * @returns {number}
 */
function resolveTimeoutMs(timeoutMs) {
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('timeoutMs must be a positive finite number');
    }
    return Math.floor(timeoutMs);
  }
  const fromEnv = parsePositiveMs(process.env[ENV_VAR_NAME]);
  if (fromEnv !== null) {
    return fromEnv;
  }
  return DEFAULT_TIMEOUT_MS;
}

/**
 * Race a promise or function against a deadline.
 *
 * @param {Promise<any>|Function} promiseOrFn - A promise, or a function that
 *   returns a promise (or value). If a function is provided it is invoked
 *   synchronously; if it throws synchronously the error is propagated.
 * @param {number} [timeoutMs] - Deadline in milliseconds. Defaults to
 *   `STATS_QUERY_DEADLINE_MS` env var, then `DEFAULT_TIMEOUT_MS`.
 * @param {object} [options]
 * @param {Function} [options.onTimeout] - Optional callback invoked when the
 *   deadline is exceeded, before the returned promise rejects. Receives the
 *   `DeadlineExceededError`. Errors thrown by this callback are swallowed so
 *   they cannot mask the timeout rejection.
 * @param {string} [options.label] - Optional label included in the timeout
 *   error message for diagnostics.
 * @returns {Promise<any>} Resolves with the operation's result, or rejects
 *   with the operation's error or a `DeadlineExceededError`.
 */
function withDeadline(promiseOrFn, timeoutMs, options = {}) {
  const effectiveTimeoutMs = resolveTimeoutMs(timeoutMs);
  const { onTimeout, label } = options || {};

  let operation;
  if (typeof promiseOrFn === 'function') {
    try {
      operation = Promise.resolve(promiseOrFn());
    } catch (err) {
      return Promise.reject(err);
    }
  } else {
    operation = Promise.resolve(promiseOrFn);
  }

  let timer = null;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new DeadlineExceededError(effectiveTimeoutMs, label);
      if (typeof onTimeout === 'function') {
        try {
          onTimeout(error);
        } catch (_) {
          // Swallow callback errors so the timeout rejection is preserved.
        }
      }
      reject(error);
    }, effectiveTimeoutMs);
    // Do not keep the event loop alive solely for the deadline timer.
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  return Promise.race([operation, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

module.exports = {
  withDeadline,
  DeadlineExceededError,
  resolveTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  ENV_VAR_NAME,
};