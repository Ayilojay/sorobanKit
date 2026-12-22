import { useCallback, useEffect, useRef, useState } from 'react';

export interface ApiError {
  status: number;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export interface UseApiOptions<T> {
  /** Account identifier; changing it cancels in-flight retries and resets state. */
  accountId?: string | null;
  /** Maximum number of automatic retries for retryable responses. Defaults to 3. */
  maxRetries?: number;
  /** Fallback delay (ms) when Retry-After is absent or invalid. Defaults to 1000. */
  fallbackDelayMs?: number;
  /** Upper bound (ms) applied to any Retry-After value. Defaults to 30000. */
  maxDelayMs?: number;
}

export interface UseApiResult<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  retryAfterMs: number | null;
  refetch: () => void;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_FALLBACK_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30000;

/**
 * Parse a Retry-After header value into milliseconds.
 * Supports both delta-seconds (e.g. "120") and HTTP-date (e.g. "Wed, 21 Oct 2015 07:28:00 GMT").
 * Returns null when the value is absent or invalid.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;

  // delta-seconds form
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return seconds * 1000;
  }

  // HTTP-date form
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  const delta = parsed - now;
  return delta > 0 ? delta : 0;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

function clampDelay(delayMs: number, maxDelayMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs < 0) return 0;
  return Math.min(delayMs, maxDelayMs);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetch JSON from an API endpoint, honoring Retry-After for retryable responses.
 * Retry state is cancelled and reset when the account changes or the network goes offline.
 */
export function useApi<T>(url: string, options: UseApiOptions<T> = {}): UseApiResult<T> {
  const {
    accountId = null,
    maxRetries = DEFAULT_MAX_RETRIES,
    fallbackDelayMs = DEFAULT_FALLBACK_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
  } = options;

  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [retryAfterMs, setRetryAfterMs] = useState<number | null>(null);
  const [refetchToken, setRefetchToken] = useState(0);

  const controllerRef = useRef<AbortController | null>(null);

  const refetch = useCallback(() => {
    setRefetchToken((n) => n + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;

    let cancelled = false;

    const run = async () => {
      setLoading(true);
      setError(null);
      setRetryAfterMs(null);

      let attempt = 0;
      while (true) {
        try {
          const response = await fetch(url, { signal });

          if (response.ok) {
            const json = (await response.json()) as T;
            if (!cancelled) {
              setData(json);
              setError(null);
              setRetryAfterMs(null);
              setLoading(false);
            }
            return;
          }

          const retryable = isRetryableStatus(response.status);
          const headerDelay = parseRetryAfter(response.headers.get('Retry-After'));
          const delayMs = clampDelay(
            headerDelay != null ? headerDelay : fallbackDelayMs,
            maxDelayMs,
          );

          if (retryable && attempt < maxRetries) {
            attempt += 1;
            if (!cancelled) setRetryAfterMs(delayMs);
            await sleep(delayMs, signal);
            continue;
          }

          if (!cancelled) {
            setError({
              status: response.status,
              message: `Request failed with status ${response.status}`,
              retryable,
              retryAfterMs: retryable ? delayMs : undefined,
            });
            setRetryAfterMs(retryable ? delayMs : null);
            setLoading(false);
          }
          return;
        } catch (err) {
          if (signal.aborted || cancelled) return;
          const message = err instanceof Error ? err.message : 'Request failed';
          if (!cancelled) {
            setError({ status: 0, message, retryable: false });
            setRetryAfterMs(null);
            setLoading(false);
          }
          return;
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [url, accountId, maxRetries, fallbackDelayMs, maxDelayMs, refetchToken]);

  // Cancel retries and reset state when the network goes offline.
  useEffect(() => {
    const onOffline = () => {
      controllerRef.current?.abort();
      setLoading(false);
      setRetryAfterMs(null);
    };
    window.addEventListener('offline', onOffline);
    return () => window.removeEventListener('offline', onOffline);
  }, []);

  return { data, error, loading, retryAfterMs, refetch };
}
