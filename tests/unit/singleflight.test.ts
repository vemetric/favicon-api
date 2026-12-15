/**
 * Unit and end-to-end tests for in-flight request deduplication (singleflight).
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createApp } from '../../src/index';
import * as analytics from '../../src/lib/analytics';
import { initializeFallbackImage } from '../../src/lib/fallback-image';
import * as imageProcessor from '../../src/lib/image-processor';
import { logger } from '../../src/lib/logger';
import {
  Singleflight,
  buildFaviconLookupKey,
  normalizeLookupUrl,
} from '../../src/lib/singleflight';
import { createTestConfig } from './test-config';

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="10" fill="red"/></svg>';

const HTML_WITH_SVG =
  '<html><head><link rel="icon" href="/icon.svg" type="image/svg+xml"></head></html>';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Singleflight key normalization', () => {
  test('normalizes host case, default ports, root slash, and strips hash fragments', () => {
    const a = normalizeLookupUrl('https://EXAMPLE.COM');
    const b = normalizeLookupUrl('https://example.com/');
    const c = normalizeLookupUrl('https://example.com:443/#section');
    expect(a).toBe('https://example.com/');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  test('preserves protocol, non-default port, path, and query string', () => {
    expect(normalizeLookupUrl('http://example.com')).toBe('http://example.com/');
    expect(normalizeLookupUrl('https://example.com:8443/app?v=1#top')).toBe(
      'https://example.com:8443/app?v=1'
    );
    expect(normalizeLookupUrl('https://example.com/a')).not.toBe(
      normalizeLookupUrl('https://example.com/b')
    );
  });

  test('includes effective fallback size in key only when USE_FALLBACK_API is enabled', () => {
    expect(buildFaviconLookupKey('https://example.com', false, 32)).toBe(
      buildFaviconLookupKey('https://example.com', false, 128)
    );

    expect(buildFaviconLookupKey('https://example.com', true, undefined)).toBe(
      buildFaviconLookupKey('https://example.com', true, 64)
    );
    expect(buildFaviconLookupKey('https://example.com', true, 32)).not.toBe(
      buildFaviconLookupKey('https://example.com', true, 128)
    );
  });
});

describe('Singleflight helper', () => {
  test('deduplicates concurrent calls for the same key and cleans up after settlement', async () => {
    const sf = new Singleflight<string>();
    const deferred = createDeferred<string>();
    let invocations = 0;

    const p1 = sf.do('key-1', () => {
      invocations += 1;
      return deferred.promise;
    });
    const p2 = sf.do('key-1', () => {
      invocations += 1;
      return Promise.resolve('should-not-run');
    });

    expect(invocations).toBe(1);
    expect(sf.size).toBe(1);

    deferred.resolve('shared-result');
    expect(await Promise.all([p1, p2])).toEqual(['shared-result', 'shared-result']);
    expect(sf.size).toBe(0);

    // Subsequent call runs fresh
    const next = await sf.do('key-1', () => {
      invocations += 1;
      return Promise.resolve('fresh-result');
    });
    expect(next).toBe('fresh-result');
    expect(invocations).toBe(2);
    expect(sf.size).toBe(0);
  });

  test('does not abort shared work when one caller aborts while another is waiting', async () => {
    const sf = new Singleflight<string>();
    const deferred = createDeferred<string>();
    let sharedAborted = false;
    let invocations = 0;

    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = sf.do(
      'shared',
      (sharedSignal) => {
        invocations += 1;
        sharedSignal.addEventListener('abort', () => {
          sharedAborted = true;
        });
        return deferred.promise;
      },
      { signal: caller1.signal }
    );
    const p2 = sf.do('shared', () => Promise.resolve('unused'), { signal: caller2.signal });

    caller1.abort(new DOMException('Caller 1 aborted', 'AbortError'));
    await expect(p1).rejects.toThrow('Caller 1 aborted');

    expect(sharedAborted).toBe(false);
    expect(sf.size).toBe(1);
    expect(invocations).toBe(1);

    deferred.resolve('still-works');
    expect(await p2).toBe('still-works');
    expect(sf.size).toBe(0);
  });

  test('aborts shared work and cleans up immediately when all waiters leave, without unhandled rejections', async () => {
    const sf = new Singleflight<string>();
    const deferred = createDeferred<string>();
    let sharedAborted = false;

    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = sf.do(
      'cancel-all',
      (sharedSignal) => {
        sharedSignal.addEventListener('abort', () => {
          sharedAborted = true;
        });
        return deferred.promise;
      },
      { signal: caller1.signal }
    );
    const p2 = sf.do('cancel-all', () => Promise.resolve('unused'), { signal: caller2.signal });

    caller1.abort();
    await expect(p1).rejects.toThrow();
    expect(sharedAborted).toBe(false);
    expect(sf.size).toBe(1);

    caller2.abort();
    await expect(p2).rejects.toThrow();
    expect(sharedAborted).toBe(true);
    expect(sf.size).toBe(0);

    // Rejecting the abandoned promise later must not produce an unhandled rejection
    // and must not interfere with a newly started operation for the same key.
    const freshDeferred = createDeferred<string>();
    const p3 = sf.do('cancel-all', () => freshDeferred.promise);
    expect(sf.size).toBe(1);

    deferred.reject(new Error('late abandoned rejection'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sf.size).toBe(1);

    freshDeferred.resolve('recovered');
    expect(await p3).toBe('recovered');
    expect(sf.size).toBe(0);
  });

  test('cleans up after async rejection and synchronous throws so subsequent calls retry', async () => {
    const sf = new Singleflight<string>();

    await expect(
      sf.do('async-fail', async () => {
        await Promise.resolve();
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(sf.size).toBe(0);

    await expect(
      sf.do('sync-fail', () => {
        throw new Error('sync boom');
      })
    ).rejects.toThrow('sync boom');
    expect(sf.size).toBe(0);

    expect(await sf.do('async-fail', () => Promise.resolve('ok'))).toBe('ok');
    expect(await sf.do('sync-fail', () => Promise.resolve('ok-2'))).toBe('ok-2');
    expect(sf.size).toBe(0);
  });

  test('rejects immediately if caller signal is already aborted without starting work', async () => {
    const sf = new Singleflight<string>();
    let called = false;
    const caller = new AbortController();
    caller.abort(new DOMException('Already aborted', 'AbortError'));

    await expect(
      sf.do(
        'pre-aborted',
        () => {
          called = true;
          return Promise.resolve('never');
        },
        { signal: caller.signal }
      )
    ).rejects.toThrow('Already aborted');

    expect(called).toBe(false);
    expect(sf.size).toBe(0);
  });

  test('aborts shared signal when shared timeoutMs expires', async () => {
    const sf = new Singleflight<string>();
    let sharedAborted = false;

    const result = await sf.do(
      'timeout-key',
      (sharedSignal) =>
        new Promise<string>((resolve) => {
          sharedSignal.addEventListener(
            'abort',
            () => {
              sharedAborted = true;
              resolve('timed-out');
            },
            { once: true }
          );
        }),
      { timeoutMs: 30 }
    );

    expect(sharedAborted).toBe(true);
    expect(result).toBe('timed-out');
    expect(sf.size).toBe(0);
  });
});

describe('App-scoped singleflight deduplication', () => {
  test('deduplicates concurrent requests for normalized URL variants and serves both image and json callers', async () => {
    const config = createTestConfig({ USE_FALLBACK_API: false });
    await initializeFallbackImage(config);

    const htmlGate = createDeferred<void>();
    let htmlFetches = 0;
    let iconFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://shared.example' || url === 'https://shared.example/') {
        htmlFetches += 1;
        await htmlGate.promise;
        return new Response(HTML_WITH_SVG, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://shared.example/icon.svg') {
        iconFetches += 1;
        return new Response(ICON_SVG, {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = createApp(config);

    const pImage = app.request('http://localhost/shared.example');
    const pJson = app.request('http://localhost/SHARED.EXAMPLE?response=json');
    const pWithScheme = app.request('http://localhost/https://shared.example:443/?response=json');

    // Allow microtasks to kick off the shared lookup
    await new Promise((resolve) => setTimeout(resolve, 10));
    htmlGate.resolve();

    const [resImage, resJson, resWithScheme] = await Promise.all([pImage, pJson, pWithScheme]);

    expect(htmlFetches).toBe(1);
    expect(iconFetches).toBe(1);

    expect(resImage.status).toBe(200);
    expect(resImage.headers.get('content-type')).toBe('image/svg+xml');
    expect(await resImage.text()).toBe(ICON_SVG);

    expect(resJson.status).toBe(200);
    const jsonData = await resJson.json();
    expect(jsonData.url).toBe('http://localhost/SHARED.EXAMPLE');
    expect(jsonData.sourceUrl).toBe('https://shared.example/icon.svg');
    expect(jsonData.format).toBe('svg');
    expect(jsonData.source).toBe('link-tag');
    expect(jsonData.width).toBe(32);
    expect(jsonData.height).toBe(32);
    expect(jsonData.bytes).toBe(Buffer.byteLength(ICON_SVG));
    expect(resJson.headers.get('etag')).toBe(resImage.headers.get('etag'));

    expect(resWithScheme.status).toBe(200);
    const schemeData = await resWithScheme.json();
    expect(schemeData.sourceUrl).toBe('https://shared.example/icon.svg');
  });

  test('shares raw lookup across different format/size requests without cross-request leakage when USE_FALLBACK_API is false', async () => {
    const config = createTestConfig({ USE_FALLBACK_API: false });
    await initializeFallbackImage(config);

    const htmlGate = createDeferred<void>();
    let htmlFetches = 0;
    let iconFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://variants.example') {
        htmlFetches += 1;
        await htmlGate.promise;
        return new Response(HTML_WITH_SVG, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://variants.example/icon.svg') {
        iconFetches += 1;
        return new Response(ICON_SVG, {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = createApp(config);

    const pPng32 = app.request(
      'http://localhost/variants.example?size=32&format=png&response=json'
    );
    const pWebp64 = app.request(
      'http://localhost/variants.example?size=64&format=webp&response=json'
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    htmlGate.resolve();

    const [resPng32, resWebp64] = await Promise.all([pPng32, pWebp64]);

    expect(htmlFetches).toBe(1);
    expect(iconFetches).toBe(1);

    const pngData = await resPng32.json();
    const webpData = await resWebp64.json();

    expect(pngData.format).toBe('png');
    expect(pngData.width).toBe(32);
    expect(pngData.height).toBe(32);

    expect(webpData.format).toBe('webp');
    expect(webpData.width).toBe(64);
    expect(webpData.height).toBe(64);
  });

  test('separates lookup keys by effective fallback size when USE_FALLBACK_API is true', async () => {
    const config = createTestConfig({ USE_FALLBACK_API: true });
    await initializeFallbackImage(config);

    const gate = createDeferred<void>();
    const googleUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.startsWith('https://www.google.com/s2/favicons')) {
        googleUrls.push(url);
        await gate.promise;
        return new Response(ICON_SVG, {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = createApp(config);

    // Default (no size) and size=64 share sz=64; size=128 gets its own sz=128 lookup
    const pDefault = app.request('http://localhost/fallback-api.example?response=json');
    const p64 = app.request('http://localhost/fallback-api.example?size=64&response=json');
    const p128 = app.request('http://localhost/fallback-api.example?size=128&response=json');

    await new Promise((resolve) => setTimeout(resolve, 10));
    gate.resolve();

    const [resDefault, res64, res128] = await Promise.all([pDefault, p64, p128]);
    const [dataDefault, data64, data128] = await Promise.all([
      resDefault.json(),
      res64.json(),
      res128.json(),
    ]);

    expect(googleUrls.filter((u) => u.includes('sz=64'))).toHaveLength(1);
    expect(googleUrls.filter((u) => u.includes('sz=128'))).toHaveLength(1);
    expect(dataDefault.sourceUrl).toContain('sz=64');
    expect(data64.sourceUrl).toContain('sz=64');
    expect(data128.sourceUrl).toContain('sz=128');
  });

  test('one caller aborting does not break another concurrent caller, and aborting all callers cancels upstream', async () => {
    const config = createTestConfig({ USE_FALLBACK_API: false, REQUEST_TIMEOUT: 2000 });
    await initializeFallbackImage(config);

    let htmlFetches = 0;
    let lastHtmlAborted = false;
    let htmlGate = createDeferred<void>();

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://abort-test.example') {
        htmlFetches += 1;
        lastHtmlAborted = false;
        const gate = htmlGate;
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            lastHtmlAborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          gate.promise.then(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve(
              new Response(HTML_WITH_SVG, {
                status: 200,
                headers: { 'Content-Type': 'text/html' },
              })
            );
          });
        });
      }
      if (url === 'https://abort-test.example/icon.svg') {
        return Promise.resolve(
          new Response(ICON_SVG, {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          })
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const app = createApp(config);

    // 1. Caller 1 aborts while Caller 2 stays connected -> Caller 2 still succeeds
    const abortCaller1 = new AbortController();
    const p1 = app.request('http://localhost/abort-test.example?response=json', {
      signal: abortCaller1.signal,
    });
    const p2 = app.request('http://localhost/abort-test.example?response=json');

    await new Promise((resolve) => setTimeout(resolve, 10));
    abortCaller1.abort();

    const res1 = await p1;
    expect(res1.status).toBe(499);
    expect(lastHtmlAborted).toBe(false);

    htmlGate.resolve();
    const res2 = await p2;
    expect(res2.status).toBe(200);
    const data2 = await res2.json();
    expect(data2.sourceUrl).toBe('https://abort-test.example/icon.svg');
    expect(htmlFetches).toBe(1);

    // 2. All callers abort -> upstream fetch is aborted and next request retries cleanly
    htmlGate = createDeferred<void>();
    const abortOnly = new AbortController();
    const pOnly = app.request('http://localhost/abort-test.example?response=json', {
      signal: abortOnly.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    abortOnly.abort();

    const resOnly = await pOnly;
    expect(resOnly.status).toBe(499);
    expect(lastHtmlAborted).toBe(true);

    // Subsequent request starts fresh and succeeds
    htmlGate = createDeferred<void>();
    const pRetry = app.request('http://localhost/abort-test.example?response=json');
    await new Promise((resolve) => setTimeout(resolve, 10));
    htmlGate.resolve();

    const resRetry = await pRetry;
    expect(resRetry.status).toBe(200);
    expect((await resRetry.json()).sourceUrl).toBe('https://abort-test.example/icon.svg');
  });

  test('cleans up after timeout and failures so subsequent requests retry, while preserving per-caller default handling', async () => {
    const config = createTestConfig({
      USE_FALLBACK_API: false,
      REQUEST_TIMEOUT: 200,
      CACHE_CONTROL_FALLBACK: 604800,
      CACHE_CONTROL_TIMEOUT: 300,
    });
    await initializeFallbackImage(config);

    let mode: 'hang' | 'missing' | 'ok' = 'hang';
    let htmlAttempts = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://flaky.example') {
        htmlAttempts += 1;
        if (mode === 'hang') {
          return new Promise<Response>((_, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('The operation was aborted.', 'AbortError')),
              { once: true }
            );
          });
        }
        if (mode === 'missing') {
          return Promise.resolve(new Response('not found', { status: 404 }));
        }
        return Promise.resolve(
          new Response(HTML_WITH_SVG, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          })
        );
      }
      if (url === 'https://flaky.example/icon.svg' && mode === 'ok') {
        return Promise.resolve(
          new Response(ICON_SVG, {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          })
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const app = createApp(config);

    // Concurrent timed-out callers: one with default=none (404), one with default fallback (200 JSON)
    const [resTimedOut404, resTimedOutDefault] = await Promise.all([
      app.request('http://localhost/flaky.example?default=none'),
      app.request('http://localhost/flaky.example?response=json'),
    ]);

    expect(resTimedOut404.status).toBe(404);
    expect(resTimedOut404.headers.get('cache-control')).toBe('public, max-age=300');
    expect(resTimedOutDefault.status).toBe(200);
    expect(resTimedOutDefault.headers.get('cache-control')).toBe('public, max-age=300');
    expect((await resTimedOutDefault.json()).source).toBe('default');

    // Concurrent non-timeout failure (404s)
    mode = 'missing';
    const [resMissing404, resMissingDefault] = await Promise.all([
      app.request('http://localhost/flaky.example?default=none'),
      app.request('http://localhost/flaky.example?response=json'),
    ]);
    expect(resMissing404.status).toBe(404);
    expect(resMissing404.headers.get('cache-control')).toBe('public, max-age=604800');
    expect(resMissingDefault.status).toBe(200);
    expect((await resMissingDefault.json()).source).toBe('default');

    // Subsequent retry succeeds after upstream recovers
    mode = 'ok';
    const attemptsBeforeRecovery = htmlAttempts;
    const resOk = await app.request('http://localhost/flaky.example?response=json');
    expect(resOk.status).toBe(200);
    expect((await resOk.json()).sourceUrl).toBe('https://flaky.example/icon.svg');
    expect(htmlAttempts).toBe(attemptsBeforeRecovery + 1);
  });

  test('logs each concurrent caller independently and isolates in-flight state per createApp instance', async () => {
    const configA = createTestConfig({ USE_FALLBACK_API: false });
    const configB = createTestConfig({ USE_FALLBACK_API: false });
    await initializeFallbackImage(configA);

    const gate = createDeferred<void>();
    let htmlFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://isolated.example') {
        htmlFetches += 1;
        await gate.promise;
        return new Response(HTML_WITH_SVG, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://isolated.example/icon.svg') {
        return new Response(ICON_SVG, {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const infoSpy = spyOn(logger, 'info');
    const trackSpy = spyOn(analytics, 'trackFaviconFetch');
    const processSpy = spyOn(imageProcessor, 'processImage');
    try {
      const appA = createApp(configA);
      const appB = createApp(configB);

      // Two concurrent calls on appA share 1 fetch AND 1 Sharp processing pass;
      // concurrent call on appB runs its own fetch & processing
      const pA1 = appA.request(
        'http://localhost/isolated.example?size=64&format=png&response=image',
        {
          headers: { origin: 'https://caller-1.example' },
        }
      );
      const pA2 = appA.request(
        'http://localhost/isolated.example?size=64&format=png&response=json',
        {
          headers: { referer: 'https://caller-2.example/page' },
        }
      );
      const pB1 = appB.request(
        'http://localhost/isolated.example?size=64&format=png&response=json',
        {
          headers: { 'x-forwarded-for': '203.0.113.10' },
        }
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      gate.resolve();

      const [resA1, resA2, resB1] = await Promise.all([pA1, pA2, pB1]);
      expect(resA1.status).toBe(200);
      expect(resA2.status).toBe(200);
      expect(resB1.status).toBe(200);

      // 1 fetch for appA (shared by pA1 & pA2) + 1 fetch for appB = 2 total
      expect(htmlFetches).toBe(2);
      // 1 processImage for appA (shared by pA1 & pA2) + 1 for appB = 2 total
      expect(processSpy).toHaveBeenCalledTimes(2);

      // Every single caller logged its own favicon_fetch event and analytics payload
      const faviconLogEntries = infoSpy.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((entry) => entry && entry.type === 'favicon_fetch');
      expect(faviconLogEntries).toHaveLength(3);
      expect(faviconLogEntries.map((e) => e.response).sort()).toEqual(['image', 'json', 'json']);

      const trackedCalls = trackSpy.mock.calls.map((call) => call[0]);
      expect(trackedCalls).toHaveLength(3);
      expect(trackedCalls.map((c) => c.headers?.origin).filter(Boolean)).toEqual([
        'https://caller-1.example',
      ]);
      expect(trackedCalls.map((c) => c.headers?.referer).filter(Boolean)).toEqual([
        'https://caller-2.example/page',
      ]);
      expect(trackedCalls.map((c) => c.headers?.ip).filter(Boolean)).toEqual(['203.0.113.10']);
    } finally {
      infoSpy.mockRestore();
      trackSpy.mockRestore();
      processSpy.mockRestore();
    }
  });
});
