/**
 * Fallback image management
 * Pre-fetches and caches the default fallback image as a singleton
 */

import type { AppConfig } from './config';
import { logger } from './logger';
import { processImage, validateImageWithMetadata } from './image-processor';
import { detectFormatFromBuffer, isSvg } from './format-detector';
import { safeFetch, readResponseBufferWithLimit } from './ssrf';

interface CachedFallback {
  buffer: Buffer;
  format: string;
  sourceUrl: string;
  width: number;
  height: number;
}

// Singleton instance
let cachedFallback: CachedFallback | null = null;

export function isDefaultFallbackDisabled(config: AppConfig): boolean {
  return config.DEFAULT_IMAGE_URL === 'none';
}

/**
 * Load the local default.svg file from the filesystem
 */
async function loadLocalDefaultSvg(): Promise<CachedFallback> {
  const defaultSvgPath = new URL('../default.svg', import.meta.url).pathname;
  const file = Bun.file(defaultSvgPath);
  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  // Extract dimensions using processImage
  const processed = await processImage(buffer, {});

  return {
    buffer,
    format: 'svg',
    sourceUrl: 'default.svg',
    width: processed.width,
    height: processed.height,
  };
}

/**
 * Initialize and cache the fallback image
 * Should be called once at server boot
 */
export async function initializeFallbackImage(config: AppConfig): Promise<void> {
  const fallbackUrl = config.DEFAULT_IMAGE_URL;

  try {
    if (isDefaultFallbackDisabled(config)) {
      cachedFallback = null;
      logger.info('Default fallback image disabled');
      return;
    }

    // Use local default.svg if no fallback URL is provided
    if (!fallbackUrl) {
      cachedFallback = await loadLocalDefaultSvg();

      logger.info(
        {
          sourceUrl: cachedFallback.sourceUrl,
          format: cachedFallback.format,
          bytes: cachedFallback.buffer.length,
          width: cachedFallback.width,
          height: cachedFallback.height,
        },
        'Fallback image cached successfully'
      );
      return;
    }

    // Fetch default image from URL (admin-configured, still enforce HTTP(S), redirects, and size)
    const { response } = await safeFetch(
      fallbackUrl,
      { BLOCK_PRIVATE_IPS: false, MAX_REDIRECTS: config.MAX_REDIRECTS },
      {
        headers: { 'User-Agent': config.USER_AGENT },
        signal: AbortSignal.timeout(config.REQUEST_TIMEOUT),
      }
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Failed to fetch default image');
    }

    const buffer = await readResponseBufferWithLimit(response, config.MAX_IMAGE_SIZE);
    if (buffer.length === 0) {
      throw new Error('Default image URL did not return a valid image');
    }
    const validation = await validateImageWithMetadata(buffer);
    if (!validation.valid) {
      throw new Error('Default image URL did not return a valid image');
    }

    const format = isSvg(buffer) ? 'svg' : detectFormatFromBuffer(buffer);

    // Extract dimensions using processImage (reusing validation metadata when available)
    const processed = await processImage(buffer, { metadataOnly: true }, validation.metadata);

    cachedFallback = {
      buffer,
      format,
      sourceUrl: fallbackUrl,
      width: processed.width,
      height: processed.height,
    };

    logger.info(
      {
        sourceUrl: cachedFallback.sourceUrl,
        format: cachedFallback.format,
        bytes: buffer.length,
        width: cachedFallback.width,
        height: cachedFallback.height,
      },
      'Fallback image cached successfully'
    );
  } catch (error) {
    logger.error(
      { err: error },
      'Error fetching default image at boot, falling back to local default.svg'
    );

    // Fallback to local default.svg if remote fetch fails
    cachedFallback = await loadLocalDefaultSvg();

    logger.info(
      {
        sourceUrl: cachedFallback.sourceUrl,
        format: cachedFallback.format,
        size: cachedFallback.buffer.length,
        width: cachedFallback.width,
        height: cachedFallback.height,
      },
      'Fallback image cached successfully (local default)'
    );
  }
}

/**
 * Get the cached fallback image
 * Throws an error if not initialized
 */
export function getCachedFallback(): CachedFallback {
  if (!cachedFallback) {
    throw new Error('Fallback image not initialized. Call initializeFallbackImage() first.');
  }
  return cachedFallback;
}

/**
 * Fetch a custom default image URL (for per-request custom defaults)
 */
export async function fetchCustomDefault(
  url: string,
  config: AppConfig
): Promise<{ buffer: Buffer; format: string; sourceUrl: string; width: number; height: number }> {
  const { response } = await safeFetch(url, config, {
    headers: { 'User-Agent': config.USER_AGENT },
    signal: AbortSignal.timeout(config.REQUEST_TIMEOUT),
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Failed to fetch custom default image');
  }

  const buffer = await readResponseBufferWithLimit(response, config.MAX_IMAGE_SIZE);
  if (buffer.length === 0) {
    throw new Error('Custom default URL did not return a valid image');
  }
  const validation = await validateImageWithMetadata(buffer);
  if (!validation.valid) {
    throw new Error('Custom default URL did not return a valid image');
  }

  const format = isSvg(buffer) ? 'svg' : detectFormatFromBuffer(buffer);

  // Extract dimensions using processImage (reusing validation metadata when available)
  const processed = await processImage(buffer, { metadataOnly: true }, validation.metadata);

  return {
    buffer,
    format,
    sourceUrl: url,
    width: processed.width,
    height: processed.height,
  };
}
