export interface RetryOptions {
  /** Maximum number of retry attempts for retryable responses. */
  maxRetries?: number;
  /** Base delay (ms) used when Retry-After is absent or invalid. */
  baseDelayMs?: number;
  /** Upper bound (ms) applied to any computed retry delay. */
  maxDelayMs?: number;
  /** Optional hook invoked before each retry with the resolved delay. */
  onRetry?: (attempt: number, delayMs: number, response: Response) => void;
  /** Optional abort signal to cancel pending retries (e.g. account/network change). */
  signal?: AbortSignal;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly body?: unknown;

  constructor(message: string, status: number, retryAfterMs?: number, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.body = body;
  }
}

/**
 * Parse a Retry-After header value into milliseconds.
 * Supports both delta-seconds ("120") and HTTP-date ("Wed, 21 Oct 2015 07:28:00 GMT").
 * Returns undefined when the header is absent or invalid.
 */
export function parseRetryAfter(headerValue: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed === '') return undefined;

  // delta-seconds form
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return seconds * 1000;
  }

  // HTTP-date form
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  const delta = parsed - now;
  return delta > 0 ? delta : 0;
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

function computeDelayMs(response: Response, attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
  if (retryAfterMs !== undefined) {
    return Math.min(retryAfterMs, maxDelayMs);
  }
  // Bounded exponential backoff fallback when Retry-After is absent/invalid.
  const backoff = baseDelayMs * Math.pow(2, attempt);
  return Math.min(backoff, maxDelayMs);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Retry aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Retry aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Perform a fetch request, honoring Retry-After for retryable responses.
 * Non-retryable errors and successful responses are returned/raised unchanged.
 */
export async function fetchWithRetry(input: RequestInfo | URL, init?: RequestInit, options: RetryOptions = {}): Promise<Response> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const signal = options.signal ?? init?.signal ?? undefined;

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const response = await fetch(input, { ...init, signal });

    if (response.ok || !isRetryableStatus(response.status) || attempt >= maxRetries) {
      return response;
    }

    const delayMs = computeDelayMs(response, attempt, baseDelayMs, maxDelayMs);
    options.onRetry?.(attempt + 1, delayMs, response);

    // Drain body to free the connection before retrying.
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }

    await sleep(delayMs, signal);
    attempt += 1;
  }
}

/**
 * Convenience wrapper that throws ApiError for non-OK responses after retries.
 */
export async function apiRequest<T = unknown>(input: RequestInfo | URL, init?: RequestInit, options: RetryOptions = {}): Promise<T> {
  const response = await fetchWithRetry(input, init, options);
  if (!response.ok) {
    const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw new ApiError(`Request failed with status ${response.status}`, response.status, retryAfterMs, body);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
