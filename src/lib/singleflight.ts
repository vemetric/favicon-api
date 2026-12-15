/**
 * In-flight request deduplication (singleflight) with safe per-waiter abort/timeout handling.
 * Shares a single in-flight operation across concurrent callers for the same key, while ensuring
 * one caller aborting does not cancel the shared work as long as other callers are still waiting.
 */

export interface SingleflightOptions {
  /** Per-caller AbortSignal. Aborting only leaves the shared call unless this was the last waiter. */
  signal?: AbortSignal | null;
  /** Shared timeout (ms) applied when a new in-flight operation is started. */
  timeoutMs?: number;
}

interface InFlightEntry<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiters: number;
  settled: boolean;
  timeoutId?: ReturnType<typeof setTimeout>;
}

function getAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

export class Singleflight<T> {
  private readonly inFlight = new Map<string, InFlightEntry<T>>();

  /**
   * Number of currently active in-flight keys.
   */
  get size(): number {
    return this.inFlight.size;
  }

  /**
   * Deduplicate an async operation by `key`.
   * If an operation for `key` is already in flight, joins it; otherwise starts a new one.
   */
  do(
    key: string,
    fn: (signal: AbortSignal) => Promise<T> | T,
    options: SingleflightOptions = {}
  ): Promise<T> {
    const { signal, timeoutMs } = options;

    if (signal?.aborted) {
      return Promise.reject(getAbortError(signal));
    }

    let entry = this.inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timeoutId = setTimeout(
          () => {
            controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
          },
          Math.max(0, timeoutMs)
        );
      }

      let rawPromise: Promise<T>;
      try {
        rawPromise = Promise.resolve(fn(controller.signal));
      } catch (error) {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }

      const newEntry: InFlightEntry<T> = {
        controller,
        promise: rawPromise,
        waiters: 1,
        settled: false,
        timeoutId,
      };

      const sharedPromise = rawPromise.finally(() => {
        newEntry.settled = true;
        if (newEntry.timeoutId !== undefined) {
          clearTimeout(newEntry.timeoutId);
          newEntry.timeoutId = undefined;
        }
        if (this.inFlight.get(key) === newEntry) {
          this.inFlight.delete(key);
        }
      });

      // Prevent unhandledRejection if all callers abort before the shared operation settles
      sharedPromise.catch(() => {});

      newEntry.promise = sharedPromise;
      this.inFlight.set(key, newEntry);
      entry = newEntry;
    } else {
      entry.waiters += 1;
    }

    return this.waitForEntry(key, entry, signal);
  }

  private waitForEntry(
    key: string,
    entry: InFlightEntry<T>,
    signal?: AbortSignal | null
  ): Promise<T> {
    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters = Math.max(0, entry.waiters - 1);
      });
    }

    if (signal.aborted) {
      this.releaseWaiter(key, entry, signal);
      return Promise.reject(getAbortError(signal));
    }

    return new Promise<T>((resolve, reject) => {
      let done = false;

      const onAbort = () => {
        if (done) return;
        done = true;
        this.releaseWaiter(key, entry, signal);
        reject(getAbortError(signal));
      };

      signal.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        (value) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          resolve(value);
        },
        (error) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          reject(error);
        }
      );
    });
  }

  private releaseWaiter(key: string, entry: InFlightEntry<T>, signal: AbortSignal): void {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0 && !entry.settled) {
      if (entry.timeoutId !== undefined) {
        clearTimeout(entry.timeoutId);
        entry.timeoutId = undefined;
      }
      if (this.inFlight.get(key) === entry) {
        this.inFlight.delete(key);
      }
      entry.controller.abort(getAbortError(signal));
    }
  }
}

/**
 * Normalize a target URL for singleflight key deduplication.
 * Canonicalizes scheme/host casing, default ports, root trailing slash, and strips URL fragments
 * (which are never sent in HTTP requests) while preserving path and query parameters.
 */
export function normalizeLookupUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

/**
 * Build the singleflight key for a raw favicon lookup.
 * When USE_FALLBACK_API is enabled, `size` affects Google's fallback API URL (`sz`),
 * so the effective fallback size (`size ?? 64`) is included in the key.
 */
export function buildFaviconLookupKey(url: string, useFallbackApi: boolean, size?: number): string {
  const normalizedUrl = normalizeLookupUrl(url);
  if (useFallbackApi) {
    return `${normalizedUrl}|sz=${size ?? 64}`;
  }
  return normalizedUrl;
}

/**
 * Build the singleflight key for concurrent Sharp image processing of identical input bytes
 * and output parameters.
 */
export function buildImageProcessKey(
  lookupKey: string,
  imageData: Buffer,
  size?: number,
  format?: string
): string {
  const contentHash = Bun.hash(imageData).toString(16);
  return `${lookupKey}|${contentHash}|${imageData.byteLength}|size=${size ?? ''}|format=${format ?? ''}`;
}
