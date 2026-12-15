/**
 * Main Hono application
 * Handles API routes and request processing
 */

import type { Context } from 'hono';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppConfig } from './lib/config';
import type { FaviconResult, OutputFormat, ProcessedImage } from './types';
import { findFavicons, fetchBestFavicon } from './lib/favicon-finder';
import { processImage } from './lib/image-processor';
import { Singleflight, buildFaviconLookupKey, buildImageProcessKey } from './lib/singleflight';
import { queryParamsSchema } from './lib/validators';
import {
  generateSuccessHeaders,
  generateFallbackHeaders,
  generateErrorHeaders,
} from './lib/http-headers';
import { getContentTypeFromFormat } from './lib/format-detector';
import { logRequest, logFaviconFetch, logger } from './lib/logger';
import { getClientIp } from './lib/request-ip';
import {
  getCachedFallback,
  fetchCustomDefault,
  isDefaultFallbackDisabled,
} from './lib/fallback-image';
import { resolveDomainMapping } from './lib/domain-mappings';
import { SsrfError } from './lib/ssrf';

interface FetchedFavicon {
  data: Buffer;
  format: string;
  source: string;
  url: string;
}

interface FaviconLookupResult {
  favicon: FetchedFavicon | null;
  htmlTimedOut: boolean;
  timedOut: boolean;
}

export function createApp(config: AppConfig) {
  const app = new Hono();
  const inFlightLookups = new Singleflight<FaviconLookupResult>();
  const inFlightProcessing = new Singleflight<ProcessedImage>();

  // CORS middleware
  app.use(
    '*',
    cors({
      origin: config.ALLOWED_ORIGINS === '*' ? '*' : config.ALLOWED_ORIGINS.split(','),
    })
  );

  // Request logging middleware
  app.use('*', async (c, next) => {
    const start = Date.now();
    await next();
    const duration = Date.now() - start;

    // Log request
    logRequest({
      method: c.req.method,
      path: c.req.path,
      query: Object.fromEntries(new URL(c.req.url).searchParams),
      statusCode: c.res.status,
      responseTime: duration,
      userAgent: c.req.header('user-agent'),
      ip: getClientIp(c) || undefined,
    });
  });

  // Health check endpoint
  app.get('/health', (c) => {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // Root endpoint - redirect to documentation when no path param or query params
  app.get('/', async (c) => {
    const url = new URL(c.req.url);
    // Check if there are no query parameters
    if (url.search === '' || url.searchParams.toString() === '') {
      // If REDIRECT_URL is configured, redirect to it
      if (config.REDIRECT_URL) {
        return c.redirect(config.REDIRECT_URL, 302);
      }
      // Otherwise, return 400 error for self-hosters
      const headers = generateErrorHeaders(config);
      return c.json({ error: 'Domain parameter is required' }, 400, headers);
    }

    // If there are query params but no URL, return fallback image
    try {
      const schema = queryParamsSchema(config.BLOCK_PRIVATE_IPS);
      const parseResult = schema.safeParse({
        url: undefined, // No URL provided
        response: c.req.query('response'),
        size: c.req.query('size'),
        format: c.req.query('format'),
        default: c.req.query('default'),
      });

      // If validation fails, just use defaults
      const response = (parseResult.success ? parseResult.data.response : 'image') as OutputFormat;
      const defaultImage = parseResult.success ? parseResult.data.default : undefined;
      const size = parseResult.success ? parseResult.data.size : undefined;
      const format = parseResult.success ? parseResult.data.format : undefined;

      return await handleFallback(c, config, response, defaultImage, size, format);
    } catch (error) {
      logger.error({ err: error }, 'Error processing root request with query params');
      const headers = generateErrorHeaders(config);
      return c.json({ error: 'Internal server error' }, 500, headers);
    }
  });

  // Main favicon endpoint - uses path parameter for URL
  app.get('/:url{.+}', async (c) => {
    try {
      // Extract request headers for analytics
      const requestHeaders = {
        origin: c.req.header('origin'),
        referer: c.req.header('referer'),
        ip: getClientIp(c) || undefined,
      };

      // Get URL from path parameter
      const rawUrlParam = c.req.param('url');

      // Apply domain mappings (e.g., Android package names to domains)
      const urlParam = resolveDomainMapping(rawUrlParam);

      // Validate query parameters with Zod
      const schema = queryParamsSchema(config.BLOCK_PRIVATE_IPS);
      const parseResult = schema.safeParse({
        url: urlParam,
        response: c.req.query('response'),
        size: c.req.query('size'),
        format: c.req.query('format'),
        default: c.req.query('default'),
      });

      // Handle validation errors
      if (!parseResult.success) {
        const headers = generateErrorHeaders(config);
        const firstError = parseResult.error.issues[0];
        const errorMessage = firstError ? firstError.message : 'Invalid request parameters';
        return c.json({ error: errorMessage }, 400, headers);
      }

      const { url, response, size, format, default: defaultImage } = parseResult.data;

      // Deduplicate concurrent lookups for the same normalized target URL (+ effective
      // fallback size when Google's fallback API is enabled) while keeping per-request
      // abort/timeout handling isolated so one caller leaving cannot abort shared work.
      const faviconStart = Date.now();
      const requestSignal = c.req.raw.signal;
      const requestTimeoutController = new AbortController();
      const requestTimeoutId = setTimeout(
        () =>
          requestTimeoutController.abort(
            new DOMException('Favicon lookup timed out', 'TimeoutError')
          ),
        config.REQUEST_TIMEOUT
      );
      const callerSignal = requestSignal
        ? AbortSignal.any([requestSignal, requestTimeoutController.signal])
        : requestTimeoutController.signal;

      const lookupKey = buildFaviconLookupKey(url, config.USE_FALLBACK_API, size);
      let lookupResult: FaviconLookupResult;
      try {
        lookupResult = await inFlightLookups.do(
          lookupKey,
          async (sharedSignal) => {
            const found = await findFavicons(url, config, size, sharedSignal);
            let fetched: FetchedFavicon | null = null;
            if (found.favicons.length > 0) {
              fetched = await fetchBestFavicon(found.favicons, config, sharedSignal);
            }
            // Also counts the HTML page not arriving in time: icons declared only in its
            // link tags were never seen, so a later retry may still find one
            return {
              favicon: fetched,
              htmlTimedOut: found.htmlTimedOut,
              timedOut: sharedSignal.aborted || found.htmlTimedOut,
            };
          },
          {
            signal: callerSignal,
            timeoutMs: config.REQUEST_TIMEOUT,
          }
        );
      } catch (error) {
        if (requestSignal?.aborted) {
          logFaviconFetch({
            url,
            response,
            format,
            size,
            success: false,
            duration: Date.now() - faviconStart,
            error: 'Request aborted',
            headers: requestHeaders,
          });
          return new Response(null, { status: 499 });
        }
        if (requestTimeoutController.signal.aborted) {
          lookupResult = {
            favicon: null,
            htmlTimedOut: false,
            timedOut: true,
          };
        } else {
          throw error;
        }
      } finally {
        clearTimeout(requestTimeoutId);
      }

      const { favicon, timedOut } = lookupResult;

      if (!favicon || !favicon.data) {
        logFaviconFetch({
          url,
          faviconUrl: favicon?.url,
          source: favicon?.source,
          response,
          format: favicon?.format || format,
          size,
          success: false,
          duration: Date.now() - faviconStart,
          error: timedOut ? 'Favicon lookup timed out' : 'Failed to fetch favicon',
          headers: requestHeaders,
        });
        return handleFallback(c, config, response, defaultImage, size, format, timedOut);
      }

      // Log successful favicon fetch
      logFaviconFetch({
        url,
        faviconUrl: favicon.url,
        response,
        size,
        source: favicon.source,
        format: favicon.format,
        success: true,
        duration: Date.now() - faviconStart,
        headers: requestHeaders,
      });

      // Process image if needed (deduplicated across concurrent callers with identical output params)
      const processKey = buildImageProcessKey(lookupKey, favicon.data, size, format);
      const processed = await inFlightProcessing.do(
        processKey,
        () =>
          processImage(favicon.data, {
            size,
            format,
          }),
        { signal: requestSignal }
      );

      // Return response based on response type
      if (response === 'json') {
        // Build API URL for the processed image
        const requestUrl = new URL(c.req.url);
        // Use the original path parameter to preserve user input format
        const apiUrl = new URL(requestUrl.origin + '/' + (c.req.param('url') || url));
        if (size) {
          apiUrl.searchParams.set('size', size.toString());
        }
        if (format) {
          apiUrl.searchParams.set('format', format);
        }
        // Don't include response=json since we want the image URL

        const result: FaviconResult = {
          url: apiUrl.toString(),
          sourceUrl: favicon?.url || 'unknown',
          width: processed.width,
          height: processed.height,
          format: processed.format,
          bytes: processed.bytes,
          source: favicon.source,
        };

        const headers = generateSuccessHeaders(config, processed.data);
        return c.json(result, 200, headers);
      }

      // Return image
      const headers = generateSuccessHeaders(config, processed.data);
      const contentType = getContentTypeFromFormat(processed.format);

      return c.body(new Uint8Array(processed.data), 200, {
        ...headers,
        'Content-Type': contentType,
      });
    } catch (error) {
      if (c.req.raw.signal?.aborted) {
        return new Response(null, { status: 499 });
      }
      logger.error({ err: error }, 'Error processing request');
      const headers = generateErrorHeaders(config);
      return c.json({ error: 'Internal server error' }, 500, headers);
    }
  });

  return app;
}

/**
 * Handle fallback when no favicon is found
 */
async function handleFallback(
  c: Context,
  config: AppConfig,
  response: OutputFormat,
  defaultImage?: string,
  size?: number,
  format?: 'png' | 'jpg' | 'jpeg' | 'ico' | 'webp' | 'svg',
  timedOut = false
) {
  try {
    if (defaultImage === 'none' || (!defaultImage && isDefaultFallbackDisabled(config))) {
      const headers = generateFallbackHeaders(config, timedOut);
      return c.json({ error: 'Favicon not found' }, 404, headers);
    }

    let buffer: Buffer;
    let imageFormat: string;
    let sourceUrl: string;
    let width: number;
    let height: number;

    // If a custom default image URL is provided, fetch it
    if (defaultImage) {
      const customDefault = await fetchCustomDefault(defaultImage, config);
      buffer = customDefault.buffer;
      imageFormat = customDefault.format;
      sourceUrl = customDefault.sourceUrl;
      width = customDefault.width;
      height = customDefault.height;
    } else {
      // Use the cached fallback image
      const cachedFallback = getCachedFallback();
      buffer = cachedFallback.buffer;
      imageFormat = cachedFallback.format;
      sourceUrl = cachedFallback.sourceUrl;
      width = cachedFallback.width;
      height = cachedFallback.height;
    }

    // Process image if size or format is specified
    if (size || format) {
      const processed = await processImage(buffer, { size, format });
      buffer = processed.data;
      imageFormat = processed.format;
      width = processed.width;
      height = processed.height;
    }

    if (response === 'json') {
      // Build API URL for the default image
      const requestUrl = new URL(c.req.url);
      // Use original path parameter to preserve user input format
      const originalUrl = c.req.param('url');
      const apiUrl = new URL(requestUrl.origin + '/' + (originalUrl || ''));
      if (defaultImage) {
        apiUrl.searchParams.set('default', defaultImage);
      }

      const result: FaviconResult = {
        url: apiUrl.toString(),
        sourceUrl,
        width,
        height,
        format: imageFormat,
        bytes: buffer.length,
        source: 'default',
      };

      const headers = generateFallbackHeaders(config, timedOut);
      return c.json(result, 200, headers);
    }

    const headers = generateFallbackHeaders(config, timedOut);
    const contentType = getContentTypeFromFormat(imageFormat);
    return c.body(new Uint8Array(buffer), 200, {
      ...headers,
      'Content-Type': contentType,
    });
  } catch (error) {
    if (error instanceof SsrfError) {
      logger.warn({ err: error }, 'Blocked unsafe default image URL');
      const headers = generateErrorHeaders(config);
      return c.json(
        { error: 'Default image URL must use HTTP(S) and cannot target private IPs' },
        400,
        headers
      );
    }

    logger.error({ err: error }, 'Error fetching default image');
    const headers = generateErrorHeaders(config);
    return c.json({ error: 'Failed to fetch default image' }, 500, headers);
  }
}
