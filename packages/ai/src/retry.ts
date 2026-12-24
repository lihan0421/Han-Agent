import { ProviderError } from "./types.js";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, err: ProviderError, delayMs: number) => void;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError("Aborted", "aborted", { retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError("Aborted", "aborted", { retryable: false }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof DOMException && err.name === "AbortError") {
    return new ProviderError("Request aborted", "aborted", { retryable: false, cause: err });
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new ProviderError("Request aborted", "aborted", { retryable: false, cause: err });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new ProviderError(msg, "network", { retryable: true, cause: err });
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 300;
  const maxDelayMs = opts.maxDelayMs ?? 15_000;
  const sleep = opts.sleep ?? defaultSleep;

  let attempt = 0;
  while (true) {
    if (opts.signal?.aborted) {
      throw new ProviderError("Request aborted", "aborted", { retryable: false });
    }
    try {
      return await fn(attempt);
    } catch (rawErr) {
      const err = normalizeError(rawErr);
      if (!err.retryable || err.code === "aborted" || err.code === "context_overflow" || attempt >= maxRetries) {
        throw err;
      }
      attempt++;
      const exp = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
      const jitter = Math.floor(exp * 0.2 * Math.random());
      const delayMs = err.retryAfterMs !== undefined ? Math.max(err.retryAfterMs, 0) : Math.min(exp + jitter, maxDelayMs);
      opts.onRetry?.(attempt, err, delayMs);
      await sleep(delayMs, opts.signal);
    }
  }
}
