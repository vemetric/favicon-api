/**
 * Favicon discovery logic
 * Finds and ranks favicons from various sources
 */

import type { FaviconSource, WebManifest } from '../types';
import type { AppConfig } from './config';
import { parseDataUrl, validateImage } from './image-processor';
import { isDataUrl } from './validators';
import { withTimeout } from './abort-signal';
import { safeFetch, readResponseBufferWithLimit } from './ssrf';

/**
 * Maximum HTML bytes read when looking for favicon `<link>` tags before
 * cancelling the remaining response stream (e.g., if `</head>` / `<body>` are omitted).
 */
export const MAX_HTML_HEAD_SIZE = 512 * 1024; // 512 KB
const MAX_MANIFEST_SIZE = 1 * 1024 * 1024; // 1 MB

/**
 * Browser-like User-Agent for HTML parsing (sites often block bots for HTML)
 * We use the honest User-Agent from config for actual resource fetching
 */
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Share of REQUEST_TIMEOUT the HTML page may take (both User-Agents together).
 * The rest is left for downloading the icon itself.
 */
const HTML_TIMEOUT_SHARE = 0.7;

/**
 * Share of REQUEST_TIMEOUT after which a still-pending honest-User-Agent HTML request
 * gets a browser-User-Agent request started alongside it
 */
const BROWSER_UA_DELAY_SHARE = 0.2;

/**
 * Thrown by fetchHtml when the HTML stage ran out of time (rather than getting
 * an error response or a network error)
 */
class HtmlTimeoutError extends Error {
  constructor() {
    super('HTML request timed out');
    this.name = 'HtmlTimeoutError';
  }
}

/**
 * Find all possible favicon URLs for a given website.
 * `htmlTimedOut` is true when the page's HTML did not arrive in time, so icons
 * declared only in its link tags may have been missed.
 */
export async function findFavicons(
  url: string,
  config: AppConfig,
  size?: number,
  signal?: AbortSignal
): Promise<{ favicons: FaviconSource[]; htmlTimedOut: boolean }> {
  const favicons: FaviconSource[] = [];

  // Ensure URL has protocol
  const targetUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;

  // Parse the requested site - we'll use it for fallbacks even if HTML fetch fails.
  // Use host (not hostname) so a non-default port is kept
  let requestedHost: string;
  let requestedBaseUrl: string;
  try {
    const parsedUrl = new URL(targetUrl);
    requestedHost = parsedUrl.host;
    requestedBaseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
  } catch {
    // URL parsing failed - construct best-effort base URL from host
    requestedHost = url.replace(/^https?:\/\//, '').split('/')[0] ?? '';
    requestedBaseUrl = `https://${requestedHost}`;
  }

  // Fetch HTML and manifest in parallel so a hanging manifest
  // doesn't block the overall pipeline. The HTML stage gets less than the whole
  // request budget so there is still time to download a fallback icon if it stalls
  const htmlTimeout = Math.round(config.REQUEST_TIMEOUT * HTML_TIMEOUT_SHARE);
  const browserUaDelay = Math.round(config.REQUEST_TIMEOUT * BROWSER_UA_DELAY_SHARE);
  const manifestTimeout = Math.round(config.REQUEST_TIMEOUT * 0.4);

  const htmlPromise = fetchHtml(targetUrl, config, htmlTimeout, browserUaDelay, signal)
    .then(({ favicons: linkTagFavicons, finalHost, finalBaseUrl }) => ({
      linkTagFavicons,
      finalHost,
      finalBaseUrl,
      htmlTimedOut: false,
    }))
    .catch((error: unknown) => ({
      linkTagFavicons: [] as FaviconSource[],
      finalHost: null,
      finalBaseUrl: null,
      htmlTimedOut: error instanceof HtmlTimeoutError,
    }));

  const manifestPromise = extractFromManifest(requestedBaseUrl, config, manifestTimeout, signal);

  const [{ linkTagFavicons, finalHost, finalBaseUrl, htmlTimedOut }, manifestFavicons] =
    await Promise.all([htmlPromise, manifestPromise]);

  if (signal?.aborted) {
    return { favicons: [], htmlTimedOut };
  }

  favicons.push(...linkTagFavicons);
  favicons.push(...manifestFavicons);

  // Always add common fallback locations (even if HTML fetch failed)
  if (finalHost !== null && finalBaseUrl !== null && !isSameSite(requestedHost, finalHost)) {
    // Redirected to another site (e.g. a sign-in host): the requested site's
    // own locations come first, the redirect target's locations after them.
    // Link tags from the redirect target still rank above both: a moved domain
    // (vemetrics.com -> vemetric.com) often only redirects its root and lets
    // /favicon.ico hang, which would use up the whole request budget
    pushFallbacks(favicons, requestedBaseUrl, { appleTouchIcon: 20, favicon: 10 });
    pushFallbacks(favicons, finalBaseUrl, { appleTouchIcon: 8, favicon: 5 });
  } else {
    // Prefer the final base URL so e.g. an http -> https or www redirect is followed
    pushFallbacks(favicons, finalBaseUrl ?? requestedBaseUrl, { appleTouchIcon: 20, favicon: 10 });
  }

  // Sort by score (highest first); the fallback API is added after this, so it stays last
  favicons.sort((a, b) => b.score - a.score);

  // Add Google's favicon API as last-resort fallback (if enabled)
  if (config.USE_FALLBACK_API) {
    const trimmedDomain = url.trim();
    const parsedUrl = new URL(
      /^https?:\/\//i.test(trimmedDomain) ? trimmedDomain : `https://${trimmedDomain}`
    );
    const formattedDomain = `https://${parsedUrl.hostname}`;

    favicons.push({
      url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(formattedDomain)}&sz=${size || 64}`,
      source: 'fallback-api',
      score: 1, // Lowest priority - try this last
    });
  }

  return { favicons, htmlTimedOut };
}

/**
 * Whether two hosts belong to the same site, ignoring a leading "www."
 * (example.com and www.example.com usually serve the same icons)
 */
function isSameSite(hostA: string, hostB: string): boolean {
  const normalize = (host: string) => host.toLowerCase().replace(/^www\./, '');
  return normalize(hostA) === normalize(hostB);
}

/**
 * Add the common fallback locations (/apple-touch-icon.png, /favicon.ico) for a base URL
 */
function pushFallbacks(
  favicons: FaviconSource[],
  baseUrl: string,
  scores: { appleTouchIcon: number; favicon: number }
): void {
  favicons.push({
    url: `${baseUrl}/favicon.ico`,
    source: 'fallback',
    score: scores.favicon,
  });

  favicons.push({
    url: `${baseUrl}/apple-touch-icon.png`,
    source: 'fallback',
    score: scores.appleTouchIcon,
  });
}

interface HtmlDiscoveryResult {
  favicons: FaviconSource[];
  finalHost: string;
  finalBaseUrl: string;
}

/**
 * Fetch HTML from URL, stream its `<head>` to extract favicon `<link>` tags,
 * and return the resolved host/base URL after redirects.
 * Tries the honest USER_AGENT first. A request with BROWSER_USER_AGENT starts as soon as
 * that one fails, or alongside it once it has been pending for `browserUaDelay` ms
 * (some sites stall non-browser clients instead of rejecting them). Both share one
 * `timeout`, so the HTML stage can never use more than that, and the first OK response wins.
 */
async function fetchHtml(
  url: string,
  config: AppConfig,
  timeout: number,
  browserUaDelay: number,
  signal?: AbortSignal
): Promise<HtmlDiscoveryResult> {
  const deadline = withTimeout(timeout, signal);
  // Aborts whichever request is still running once one has succeeded
  const settled = new AbortController();
  const attemptSignal = AbortSignal.any([deadline, settled.signal]);

  const honest = requestHtml(url, config, config.USER_AGENT, attemptSignal);

  const browser = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), browserUaDelay);
    honest
      .then(
        () => resolve(false),
        () => resolve(true)
      )
      .finally(() => clearTimeout(timer));
  }).then((start) =>
    start
      ? requestHtml(url, config, BROWSER_USER_AGENT, attemptSignal)
      : Promise.reject(new Error('Browser User-Agent not needed'))
  );

  try {
    return await Promise.any([honest, browser]);
  } catch (error) {
    // Checked on the deadline itself: with both requests failed, error.errors[0] is the
    // honest one's, which may be an HTTP error while the browser one timed out
    if (deadline.aborted) {
      throw new HtmlTimeoutError();
    }
    throw error instanceof AggregateError ? error.errors[0] : error;
  } finally {
    settled.abort();
  }
}

async function requestHtml(
  url: string,
  config: AppConfig,
  userAgent: string,
  signal: AbortSignal
): Promise<HtmlDiscoveryResult> {
  const { response, finalUrl } = await safeFetch(url, config, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }

  // Resolve link tags against the final URL after redirects
  const finalParsedUrl = new URL(finalUrl);
  const finalBaseUrl = `${finalParsedUrl.protocol}//${finalParsedUrl.host}`;
  const favicons = await extractLinkTagsFromResponse(response, finalBaseUrl, { signal });

  return {
    favicons,
    finalHost: finalParsedUrl.host,
    finalBaseUrl,
  };
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function isValidCodePoint(codePoint: number): boolean {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff;
}

/**
 * Decode common HTML entities in attribute values (HTMLRewriter preserves raw
 * entity encoding inside `element.getAttribute()`).
 */
function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) {
    return value;
  }

  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function buildFaviconFromLinkElement(
  element: HTMLRewriterTypes.Element,
  baseUrl: string
): FaviconSource | null {
  const rawHref = element.getAttribute('href');
  if (!rawHref) return null;

  const href = decodeHtmlEntities(rawHref);
  if (!href) return null;

  const sizes = element.getAttribute('sizes') ?? undefined;
  let type = element.getAttribute('type') || '';
  const rel = element.getAttribute('rel') || '';

  if (!type) {
    if (isDataUrl(href)) {
      const mimeMatch = href.match(/^data:([^;,]+)/i);
      if (mimeMatch && mimeMatch[1]) {
        type = mimeMatch[1];
      }
    } else {
      type = href.split('.').pop() || '';
    }
  }

  const size = parseSizes(sizes);
  const score = calculateScore(size, type, rel);

  return {
    url: resolveUrl(href, baseUrl),
    size,
    format: type,
    source: 'link-tag',
    score,
  };
}

/**
 * Stream an HTML response through Bun's HTMLRewriter (lol-html) to extract
 * favicon `<link>` tags without buffering the full page or building a DOM tree.
 * Stops and cancels the remaining response stream as soon as `</head>` or
 * `<body>` is encountered, or once `maxBytes` have been read.
 */
export async function extractLinkTagsFromResponse(
  response: Response,
  baseUrl: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {}
): Promise<FaviconSource[]> {
  const maxBytes = options.maxBytes ?? MAX_HTML_HEAD_SIZE;
  const signal = options.signal;
  const favicons: FaviconSource[] = [];
  let headEnded = false;

  const rewriter = new HTMLRewriter()
    .on('link[rel*="icon" i]', {
      element(element) {
        if (headEnded) return;
        const favicon = buildFaviconFromLinkElement(element, baseUrl);
        if (favicon) {
          favicons.push(favicon);
        }
      },
    })
    .on('head', {
      element(element) {
        element.onEndTag(() => {
          headEnded = true;
        });
      },
    })
    .on('body', {
      element() {
        headEnded = true;
      },
    });

  if (!response.body) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
      return favicons;
    }
    const bytes =
      arrayBuffer.byteLength > maxBytes
        ? new Uint8Array(arrayBuffer, 0, maxBytes)
        : new Uint8Array(arrayBuffer);
    rewriter.transform(bytes);
    return favicons;
  }

  const upstream = response.body.getReader();
  let totalBytes = 0;
  let upstreamClosed = false;
  let streamClosed = false;

  const cancelUpstream = async (reason?: unknown): Promise<void> => {
    if (upstreamClosed) return;
    upstreamClosed = true;
    await upstream.cancel(reason).catch(() => {});
  };

  const onAbort = (): void => {
    void cancelUpstream(signal?.reason);
  };

  if (signal) {
    if (signal.aborted) {
      await cancelUpstream(signal.reason);
      upstream.releaseLock();
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const boundedStream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (true) {
            if (streamClosed) {
              return;
            }

            if (signal?.aborted) {
              await cancelUpstream(signal.reason);
              if (!streamClosed) {
                streamClosed = true;
                controller.error(
                  signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
                );
              }
              return;
            }

            if (headEnded || totalBytes >= maxBytes) {
              await cancelUpstream();
              if (!streamClosed) {
                streamClosed = true;
                controller.close();
              }
              return;
            }

            const { done, value } = await upstream.read();

            if (streamClosed) {
              return;
            }

            if (signal?.aborted) {
              await cancelUpstream(signal.reason);
              if (!streamClosed) {
                streamClosed = true;
                controller.error(
                  signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
                );
              }
              return;
            }

            if (done) {
              upstreamClosed = true;
              streamClosed = true;
              controller.close();
              return;
            }

            if (!value || value.byteLength === 0) {
              continue;
            }

            const remaining = maxBytes - totalBytes;
            if (value.byteLength >= remaining) {
              totalBytes += remaining;
              controller.enqueue(value.subarray(0, remaining));
              await cancelUpstream();
              if (!streamClosed) {
                streamClosed = true;
                controller.close();
              }
              return;
            }

            totalBytes += value.byteLength;
            controller.enqueue(value);
            return;
          }
        } catch (error) {
          await cancelUpstream(error);
          if (!streamClosed) {
            streamClosed = true;
            controller.error(error);
          }
        }
      },
      async cancel(reason) {
        streamClosed = true;
        await cancelUpstream(reason);
      },
    },
    { highWaterMark: 0 }
  );

  const transformed = rewriter.transform(new Response(boundedStream));
  const outReader = transformed.body?.getReader();

  try {
    if (outReader) {
      while (true) {
        const { done } = await outReader.read();
        if (done || headEnded) {
          if (!done) {
            await outReader.cancel().catch(() => {});
          }
          break;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    outReader?.releaseLock();
    await cancelUpstream();
    upstream.releaseLock();
  }

  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  return favicons;
}

/**
 * Extract favicons from web manifest
 */
async function extractFromManifest(
  baseUrl: string,
  config: AppConfig,
  timeout: number,
  signal?: AbortSignal
): Promise<FaviconSource[]> {
  const favicons: FaviconSource[] = [];

  try {
    const manifestUrl = `${baseUrl}/manifest.json`;
    const { response } = await safeFetch(manifestUrl, config, {
      headers: {
        'User-Agent': config.USER_AGENT,
      },
      signal: withTimeout(timeout, signal),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return favicons;
    }

    const buffer = await readResponseBufferWithLimit(response, MAX_MANIFEST_SIZE);
    const manifest = JSON.parse(buffer.toString('utf8')) as WebManifest;
    if (manifest.icons && Array.isArray(manifest.icons)) {
      for (const icon of manifest.icons) {
        if (icon.src) {
          favicons.push({
            url: resolveUrl(icon.src, baseUrl),
            size: parseSizes(icon.sizes),
            format: icon.type,
            source: 'manifest',
            score: 40,
          });
        }
      }
    }
  } catch {
    // Manifest not found or invalid, continue without it
  }

  return favicons;
}

/**
 * Parse size string (e.g., "32x32") to number
 */
function parseSizes(sizes: string | undefined): number | undefined {
  if (!sizes) return undefined;

  const match = sizes.match(/(\d+)x\d+/i);
  return match && match[1] ? parseInt(match[1], 10) : undefined;
}

/**
 * Calculate quality score for a favicon
 */
function calculateScore(size: number | undefined, type: string | undefined, rel: string): number {
  let score = 50;
  const normalizedType = type?.toLowerCase();
  const normalizedRel = rel.toLowerCase();

  // Prefer SVG (vector, scales perfectly)
  if (normalizedType?.includes('svg')) {
    score += 100;
  }

  // Size preference (larger is better)
  if (size) {
    if (size >= 512) score += 90;
    else if (size >= 256) score += 80;
    else if (size >= 192) score += 70;
    else if (size >= 128) score += 60;
    else if (size >= 64) score += 50;
    else if (size >= 32) score += 40;
  }

  // Format preference
  if (normalizedType?.includes('png')) score += 20;
  else if (normalizedType?.includes('webp')) score += 15;
  else if (normalizedType?.includes('gif')) score += 10;
  else if (normalizedType?.includes('ico')) score += 5;

  // Rel attribute preference
  if (normalizedRel.includes('apple-touch-icon')) score += 10;
  if (normalizedRel.includes('mask-icon')) score -= 10; // Usually monochrome

  return score;
}

/**
 * Resolve relative URL to absolute
 */
function resolveUrl(url: string, baseUrl: string): string {
  // Handle data URLs (inline images)
  if (isDataUrl(url)) {
    return url;
  }

  if (/^https?:\/\//i.test(url)) {
    return url;
  }

  if (url.startsWith('//')) {
    return `https:${url}`;
  }

  if (url.startsWith('/')) {
    return `${baseUrl}${url}`;
  }

  return `${baseUrl}/${url}`;
}

/**
 * Fetch the best favicon from the list
 */
export async function fetchBestFavicon(
  favicons: FaviconSource[],
  config: AppConfig,
  signal?: AbortSignal
): Promise<{ data: Buffer; format: string; source: string; url: string } | null> {
  for (const favicon of favicons) {
    if (signal?.aborted) {
      return null;
    }

    try {
      let buffer: Buffer;
      let mimeType: string | undefined;

      // Check if this is a data URL
      if (isDataUrl(favicon.url)) {
        const parsed = parseDataUrl(favicon.url);
        if (!parsed) continue;
        buffer = parsed.buffer;
        mimeType = parsed.mimeType;
      } else {
        // Regular HTTP(S) URL - fetch it with SSRF protection
        const { response } = await safeFetch(favicon.url, config, {
          headers: {
            'User-Agent': config.USER_AGENT,
          },
          signal: withTimeout(config.REQUEST_TIMEOUT, signal),
        });

        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          continue;
        }

        buffer = await readResponseBufferWithLimit(response, config.MAX_IMAGE_SIZE);
      }

      // Validate buffer size and that it contains valid image data
      if (buffer.length > 0 && buffer.length <= config.MAX_IMAGE_SIZE) {
        // Check if buffer contains valid image data before returning
        const isValid = await validateImage(buffer);
        if (isValid) {
          const format = detectFormat(buffer, mimeType || favicon.format);
          return { data: buffer, format, source: favicon.source, url: favicon.url };
        }
      }
    } catch {
      if (signal?.aborted) {
        return null;
      }
      // Try next favicon
      continue;
    }
  }

  return null;
}

/**
 * Detect image format from buffer
 */
function detectFormat(buffer: Buffer, hint?: string): string {
  // Check magic numbers
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpg';
  if (buffer[0] === 0x00 && buffer[1] === 0x00) return 'ico';
  if (buffer[0] === 0x52 && buffer[1] === 0x49) return 'webp';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'gif';
  if (buffer.toString('utf8', 0, 5).includes('<svg')) return 'svg';

  // Fallback to hint
  const hintStr = hint || '';
  if (hintStr.includes('png')) return 'png';
  if (hintStr.includes('jpeg') || hintStr.includes('jpg')) return 'jpg';
  if (hintStr.includes('webp')) return 'webp';
  if (hintStr.includes('svg')) return 'svg';
  if (hintStr.includes('gif')) return 'gif';
  if (hintStr.includes('ico')) return 'ico';

  return 'png'; // Default
}
