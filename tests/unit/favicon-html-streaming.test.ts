/**
 * Unit tests for streaming HTML `<head>` parsing (`html-head-parser.ts`) and
 * `findFavicons` integration with streamed `HTMLRewriter` link extraction.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
  MAX_HTML_HEAD_SIZE,
  decodeHtmlEntities,
  extractIconLinksFromResponse,
} from '../../src/lib/html-head-parser';
import { findFavicons } from '../../src/lib/favicon-finder';
import { createTestConfig } from './test-config';

const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface TrackedStream {
  response: Response;
  getChunksProduced: () => number;
  getBytesProduced: () => number;
  wasCancelled: () => boolean;
}

/**
 * Create a streaming Response from chunk generators while tracking how many
 * chunks/bytes were pulled and whether the stream was cancelled early.
 */
function createTrackedResponse(
  produceChunk: (index: number) => string | Uint8Array | 'hang' | null,
  headers: Record<string, string> = { 'Content-Type': 'text/html' }
): TrackedStream {
  let chunksProduced = 0;
  let bytesProduced = 0;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): Promise<void> | void {
        const next = produceChunk(chunksProduced);
        if (next === null) {
          controller.close();
          return undefined;
        }
        chunksProduced += 1;
        if (next === 'hang') {
          return new Promise<void>(() => {});
        }
        const bytes = typeof next === 'string' ? encoder.encode(next) : next;
        bytesProduced += bytes.byteLength;
        controller.enqueue(bytes);
        return undefined;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );

  return {
    response: new Response(stream, { status: 200, headers }),
    getChunksProduced: () => chunksProduced,
    getBytesProduced: () => bytesProduced,
    wasCancelled: () => cancelled,
  };
}

function stubSinglePageFetch(url: string, response: Response, finalUrl?: string): void {
  if (finalUrl) {
    Object.defineProperty(response, 'url', { value: finalUrl });
  }
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const requested = input instanceof Request ? input.url : input.toString();
    if (requested === url) {
      return Promise.resolve(response);
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  }) as typeof fetch;
}

describe('Streaming HTML head parser (HTMLRewriter)', () => {
  test('exits early and cancels the stream as soon as </head> is reached', async () => {
    const bodyChunk = '<div>' + 'x'.repeat(64 * 1024) + '</div>';
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return '<!doctype html><html><head><link rel="icon" href="/favicon.svg" type="image/svg+xml"></head>';
      }
      if (index === 1) {
        return '<body>' + bodyChunk;
      }
      if (index < 200) {
        return bodyChunk;
      }
      return null;
    });

    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toEqual([
      {
        href: '/favicon.svg',
        rel: 'icon',
        sizes: undefined,
        type: 'image/svg+xml',
      },
    ]);
    expect(tracked.wasCancelled()).toBe(true);
    // Should cancel right after </head> without pulling the ~12 MB body
    expect(tracked.getChunksProduced()).toBeLessThanOrEqual(2);
    expect(tracked.getBytesProduced()).toBeLessThan(128 * 1024);
  });

  test('finishes immediately on </head> even when the remaining body hangs forever', async () => {
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return '<html><head><link rel="icon" href="/fast.png" sizes="64x64"></head>';
      }
      return 'hang';
    });

    const start = Date.now();
    const links = await extractIconLinksFromResponse(tracked.response);

    expect(Date.now() - start).toBeLessThan(500);
    expect(tracked.wasCancelled()).toBe(true);
    expect(links).toEqual([
      {
        href: '/fast.png',
        rel: 'icon',
        sizes: '64x64',
        type: '',
      },
    ]);
  });

  test('handles </head> and <link> tags split across arbitrary chunk boundaries', async () => {
    const html =
      '<html><head><link rel="icon" href="/split-icon.png" sizes="192x192"></head><body>' +
      'y'.repeat(100_000) +
      '</body></html>';

    // Split right through the <link> tag and byte-by-byte across </head>
    const chunks = [
      html.slice(0, 22), // '<html><head><link rel='
      html.slice(22, 48), // '"icon" href="/split-icon.p'
      html.slice(48, 69), // 'ng" sizes="192x192"><'
      '/',
      'h',
      'e',
      'a',
      'd',
      '>',
      '<body>',
      'z'.repeat(65_536),
      'z'.repeat(65_536),
      'z'.repeat(65_536),
    ];

    const tracked = createTrackedResponse((index) => chunks[index] ?? null);
    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toEqual([
      {
        href: '/split-icon.png',
        rel: 'icon',
        sizes: '192x192',
        type: '',
      },
    ]);
    expect(tracked.wasCancelled()).toBe(true);
    // Stopped before reading the large trailing body chunks
    expect(tracked.getChunksProduced()).toBeLessThan(chunks.length);
  });

  test('stops on <body> when </head> is omitted, including split <body tags', async () => {
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return '<html><link rel="icon" href="/no-head-close.ico"><bo';
      }
      if (index === 1) {
        return 'dy class="app"><div>start</div>';
      }
      if (index < 100) {
        return '<div>' + 'a'.repeat(32 * 1024) + '</div>';
      }
      return null;
    });

    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/no-head-close.ico');
    expect(tracked.wasCancelled()).toBe(true);
    expect(tracked.getChunksProduced()).toBeLessThanOrEqual(3);
  });

  test('extracts icons from minimal/malformed HTML without <head> or <body>', async () => {
    const response = new Response(
      '<link rel="icon" href="relative/favicon.webp" sizes="128x128"><p>Hello world</p>',
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    );

    const links = await extractIconLinksFromResponse(response);

    expect(links).toEqual([
      {
        href: 'relative/favicon.webp',
        rel: 'icon',
        sizes: '128x128',
        type: '',
      },
    ]);
  });

  test('ignores </head> and <body> inside <script> tags and HTML comments', async () => {
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return (
          '<html><head>' +
          '<!-- </head><body> -->' +
          '<script>const tpl = "</head><body class=dark>";</script>' +
          '<link rel="icon" href="/after-script.svg" type="image/svg+xml">' +
          '</head>'
        );
      }
      if (index < 50) {
        return '<div>' + 'b'.repeat(32 * 1024) + '</div>';
      }
      return null;
    });

    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/after-script.svg');
    expect(tracked.wasCancelled()).toBe(true);
    expect(tracked.getChunksProduced()).toBeLessThanOrEqual(2);
  });

  test('handles oversized HTML bodies (>10 MB Content-Length) with early exit on </head>', async () => {
    const twentyMb = 20 * 1024 * 1024;
    const chunk64Kb = 'x'.repeat(64 * 1024);

    const tracked = createTrackedResponse(
      (index) => {
        if (index === 0) {
          return '<html><head><link rel="icon" href="/small-head.png"></head><body>';
        }
        if (index < 320) {
          return chunk64Kb;
        }
        return null;
      },
      {
        'Content-Type': 'text/html',
        'Content-Length': String(twentyMb),
      }
    );

    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/small-head.png');
    expect(tracked.wasCancelled()).toBe(true);
    expect(tracked.getBytesProduced()).toBeLessThan(128 * 1024);
  });

  test('enforces the head byte limit on oversized HTML with no </head> or <body>', async () => {
    const chunk16Kb = ' '.repeat(16 * 1024);
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return '<link rel="icon" href="/top-icon.png">' + chunk16Kb;
      }
      if (index < 200) {
        return chunk16Kb;
      }
      return '<link rel="icon" href="/way-too-late.png">';
    });

    const links = await extractIconLinksFromResponse(tracked.response, {
      maxBytes: 64 * 1024,
    });

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/top-icon.png');
    expect(tracked.wasCancelled()).toBe(true);
    // Should not read anywhere near the 200 * 16 KB = 3.2 MB payload
    expect(tracked.getBytesProduced()).toBeLessThanOrEqual(80 * 1024);
  });

  test('default MAX_HTML_HEAD_SIZE caps unbounded HTML streams well below 10 MB', async () => {
    expect(MAX_HTML_HEAD_SIZE).toBeLessThanOrEqual(1024 * 1024);

    const chunk64Kb = '<div>' + 'a'.repeat(64 * 1024) + '</div>';
    const tracked = createTrackedResponse((index) => {
      if (index === 0) {
        return '<link rel="icon" href="/early.svg" type="image/svg+xml">' + chunk64Kb;
      }
      if (index < 200) {
        return chunk64Kb;
      }
      return null;
    });

    const links = await extractIconLinksFromResponse(tracked.response);

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/early.svg');
    expect(tracked.wasCancelled()).toBe(true);
    expect(tracked.getBytesProduced()).toBeLessThanOrEqual(MAX_HTML_HEAD_SIZE + 128 * 1024);
  });

  test('decodes named, decimal, and hex HTML entities safely', () => {
    expect(decodeHtmlEntities('/icon.png?a=1&amp;b=2')).toBe('/icon.png?a=1&b=2');
    expect(decodeHtmlEntities('&lt;svg id=&quot;a&quot; class=&#39;b&#x27;&gt;')).toBe(
      `<svg id="a" class='b'>`
    );
    expect(decodeHtmlEntities('&#999999999;&unknown;')).toBe('&#999999999;&unknown;');
  });

  test('handles empty responses and responses with null body', async () => {
    const empty = await extractIconLinksFromResponse(new Response(null));
    expect(empty).toEqual([]);
  });
});

describe('findFavicons with streaming HTMLRewriter extraction', () => {
  test('matches rel attributes case-insensitively and preserves scoring', async () => {
    const html = `
      <!doctype html>
      <html>
        <HEAD>
          <link rel="stylesheet" href="/app.css">
          <link rel="canonical" href="https://example.com/">
          <link rel="ICON" href="/upper-icon.png" sizes="32x32">
          <LINK REL="Shortcut Icon" HREF="//cdn.example.com/shortcut.ico">
          <link rel="APPLE-TOUCH-ICON" href="/apple.png" sizes="180x180" type="IMAGE/PNG">
          <link rel="MASK-ICON" href="/safari.svg" type="image/svg+xml">
          <link rel="icon" href="">
          <link rel="icon">
        </HEAD>
        <body></body>
      </html>
    `;

    stubSinglePageFetch(
      'https://example.com',
      new Response(html, { headers: { 'Content-Type': 'text/html' } }),
      'https://example.com/'
    );

    const { favicons } = await findFavicons('https://example.com', createTestConfig());
    const linkTagFavicons = favicons.filter((f) => f.source === 'link-tag');

    expect(linkTagFavicons).toEqual([
      {
        url: 'https://example.com/apple.png',
        size: 180,
        format: 'IMAGE/PNG',
        source: 'link-tag',
        score: 140, // 50 + 60 (128..191) + 20 (png) + 10 (apple-touch-icon)
      },
      {
        url: 'https://example.com/safari.svg',
        size: undefined,
        format: 'image/svg+xml',
        source: 'link-tag',
        score: 140, // 50 + 100 (svg) - 10 (mask-icon)
      },
      {
        url: 'https://example.com/upper-icon.png',
        size: 32,
        format: 'png',
        source: 'link-tag',
        score: 110, // 50 + 40 (32px) + 20 (png)
      },
      {
        url: 'https://cdn.example.com/shortcut.ico',
        size: undefined,
        format: 'ico',
        source: 'link-tag',
        score: 55, // 50 + 5 (ico)
      },
    ]);
  });

  test('extracts data-URL icons and decodes HTML entities in href attributes', async () => {
    const urlEncodedSvg =
      'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3C/svg%3E';
    const base64Png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const html = `
      <html><head>
        <link rel="icon" href="${urlEncodedSvg}">
        <link rel="icon" href="data:image/svg+xml,&lt;svg xmlns=&quot;http://www.w3.org/2000/svg&quot;&gt;&lt;/svg&gt;">
        <link rel="icon" href="${base64Png}" sizes="64x64">
        <link rel="icon" href="/favicon.png?v=1&amp;size=32&amp;theme=&#x64;ark">
      </head></html>
    `;

    stubSinglePageFetch(
      'https://example.com',
      new Response(html, { headers: { 'Content-Type': 'text/html' } }),
      'https://example.com/'
    );

    const { favicons } = await findFavicons('https://example.com', createTestConfig());
    const linkTagFavicons = favicons.filter((f) => f.source === 'link-tag');

    expect(linkTagFavicons).toHaveLength(4);
    expect(linkTagFavicons[0]).toMatchObject({
      url: urlEncodedSvg,
      format: 'image/svg+xml',
      score: 150,
    });
    expect(linkTagFavicons[1]).toMatchObject({
      url: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      format: 'image/svg+xml',
      score: 150,
    });
    expect(linkTagFavicons[2]).toMatchObject({
      url: base64Png,
      size: 64,
      format: 'image/png',
      score: 120, // 50 + 50 (64px) + 20 (png)
    });
    expect(linkTagFavicons[3]).toMatchObject({
      url: 'https://example.com/favicon.png?v=1&size=32&theme=dark',
      source: 'link-tag',
    });
  });

  test('resolves streamed link tags against finalUrl and preserves htmlTimedOut', async () => {
    const config = createTestConfig({ REQUEST_TIMEOUT: 500 });

    // Case 1: Redirected streaming HTML with hanging body after </head> succeeds without timeout
    const trackedOk = createTrackedResponse((index) => {
      if (index === 0) {
        return '<html><head><link rel="icon" href="/brand.svg" type="image/svg+xml"></head>';
      }
      return 'hang';
    });
    stubSinglePageFetch('https://example.com', trackedOk.response, 'https://www.example.com/home');

    const okResult = await findFavicons('https://example.com', config);
    expect(okResult.htmlTimedOut).toBe(false);
    expect(okResult.favicons[0]?.url).toBe('https://www.example.com/brand.svg');
    expect(trackedOk.wasCancelled()).toBe(true);

    // Case 2: Stream that stalls mid-<head> reports htmlTimedOut: true
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const requested = input instanceof Request ? input.url : input.toString();
      if (requested === 'https://stalled.example') {
        const stalled = createTrackedResponse((index) => {
          if (index === 0) {
            return '<html><head><meta charset="utf-8">';
          }
          return 'hang';
        });
        return Promise.resolve(stalled.response);
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const timedOutResult = await findFavicons('https://stalled.example', config);
    expect(timedOutResult.htmlTimedOut).toBe(true);
  });
});
