/**
 * Image processing with Sharp
 * Handles resizing, format conversion, and optimization
 */

import sharp from 'sharp';
import { decode as decodeIco } from 'sharp-ico';
import type { ImageProcessOptions, ProcessedImage } from '../types';
import { detectFormatFromBuffer, isIco, isSvg, isGif } from './format-detector';

// Stateless CDN-backed service mostly sees unique domains: disable libvips op cache
// and keep per-image libvips processing single-threaded to avoid native allocator bloat.
sharp.cache(false);
sharp.concurrency(1);

// Cap decoded pixel count (~64 MB RGBA max) to prevent huge decompression-bomb RSS spikes.
const SHARP_OPTIONS: sharp.SharpOptions = {
  limitInputPixels: 4096 * 4096,
};

export interface ImageMetadata {
  format?: string;
  width?: number;
  height?: number;
}

export interface ImageValidationResult {
  valid: boolean;
  metadata?: ImageMetadata;
}

/**
 * Process image: resize, convert format, optimize
 */
export async function processImage(
  imageData: Buffer,
  options: ImageProcessOptions,
  precomputedMetadata?: ImageMetadata
): Promise<ProcessedImage> {
  try {
    // Handle SVG pass-through
    // SVGs are vector graphics and scale perfectly, so keep them as SVG
    // unless the user explicitly requests a raster format (png, jpg, etc.)
    if (isSvg(imageData)) {
      if (!options.format || options.format === 'svg') {
        // Pass through SVG without rasterization
        const dimensions = extractSvgDimensions(imageData);

        // If size is specified, report that size (SVGs scale perfectly)
        // Otherwise, report the original SVG dimensions
        const width = options.size || dimensions.width;
        const height = options.size || dimensions.height;

        return {
          data: imageData,
          format: 'svg',
          width,
          height,
          bytes: imageData.length,
        };
      }
      // If format conversion to raster is requested, rasterize the SVG
    }

    // Handle ICO files specially since Sharp doesn't support them natively
    if (isIco(imageData)) {
      try {
        // Decode ICO entries in JS and pick the largest frame before constructing
        // a single Sharp pipeline (avoids allocating throwaway Sharp instances).
        const icons = decodeIco(imageData);
        let largestIcon: (typeof icons)[number] | null = null;
        let largestSize = 0;

        for (const icon of icons) {
          const size = (icon.width || 0) * (icon.height || 0);
          if (size > largestSize && icon.data.byteLength > 0) {
            largestSize = size;
            largestIcon = icon;
          }
        }

        if (largestIcon) {
          let pipeline =
            largestIcon.type === 'png'
              ? sharp(largestIcon.data, SHARP_OPTIONS)
              : sharp(largestIcon.data, {
                  ...SHARP_OPTIONS,
                  raw: {
                    width: largestIcon.width,
                    height: largestIcon.height,
                    channels: 4,
                  },
                });

          if (options.size) {
            pipeline = pipeline.resize(options.size, options.size, {
              fit: 'contain',
              background: { r: 0, g: 0, b: 0, alpha: 0 },
            });
          }

          if (options.format) {
            pipeline = applyFormat(pipeline, options.format, options.quality);
          } else {
            // Raw RGBA icons from decodeIco need an explicit encoded output format
            pipeline = pipeline.png();
          }

          const { data: outputBuffer, info } = await pipeline.toBuffer({
            resolveWithObject: true,
          });

          return {
            data: outputBuffer,
            format: info.format || options.format || 'png',
            width: info.width || largestIcon.width || 0,
            height: info.height || largestIcon.height || 0,
            bytes: outputBuffer.length,
          };
        }
      } catch {
        // If ICO parsing fails, fall back to original ICO buffer
      }

      return {
        data: imageData,
        format: 'ico',
        width: 0,
        height: 0,
        bytes: imageData.length,
      };
    }

    // Non-ICO raster pass-through (also preserves animated GIF/WebP/APNG):
    // when neither size nor format is requested, return the original buffer directly.
    if (!options.size && !options.format) {
      if (precomputedMetadata) {
        return {
          data: imageData,
          format: precomputedMetadata.format || detectFormatFromBuffer(imageData),
          width: precomputedMetadata.width || 0,
          height: precomputedMetadata.height || 0,
          bytes: imageData.length,
        };
      }

      try {
        const originalMetadata = await sharp(imageData, SHARP_OPTIONS).metadata();
        return {
          data: imageData,
          format: originalMetadata.format || detectFormatFromBuffer(imageData),
          width: originalMetadata.width || 0,
          height: originalMetadata.height || 0,
          bytes: imageData.length,
        };
      } catch {
        const detectedFormat = detectFormatFromBuffer(imageData);
        return {
          data: imageData,
          format: detectedFormat,
          width: 0,
          height: 0,
          bytes: imageData.length,
        };
      }
    }

    let pipeline = sharp(imageData, SHARP_OPTIONS);

    // Resize if size is specified
    if (options.size) {
      pipeline = pipeline.resize(options.size, options.size, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      });
    }

    // Convert format if specified
    if (options.format) {
      pipeline = applyFormat(pipeline, options.format, options.quality);
    }

    // Process the image and read output info in a single pass
    const { data: outputBuffer, info } = await pipeline.toBuffer({ resolveWithObject: true });

    return {
      data: outputBuffer,
      format: info.format || options.format || detectFormatFromBuffer(imageData),
      width: info.width || 0,
      height: info.height || 0,
      bytes: outputBuffer.length,
    };
  } catch {
    // Try to detect format from buffer for better error recovery
    const detectedFormat = detectFormatFromBuffer(imageData);

    // Return original image on error with detected format
    return {
      data: imageData,
      format: detectedFormat,
      width: 0,
      height: 0,
      bytes: imageData.length,
    };
  }
}

/**
 * Apply format conversion to Sharp pipeline
 */
function applyFormat(pipeline: sharp.Sharp, format: string, quality?: number): sharp.Sharp {
  switch (format.toLowerCase()) {
    case 'png':
      return pipeline.png({
        quality: quality || 90,
        compressionLevel: 9,
      });

    case 'jpg':
    case 'jpeg':
      return pipeline.jpeg({
        quality: quality || 85,
        mozjpeg: true,
      });

    case 'webp':
      return pipeline.webp({
        quality: quality || 90,
      });

    case 'ico':
      // Sharp doesn't natively support ICO output, convert to PNG
      // ICO files are typically handled by browsers as PNG anyway
      return pipeline.png({
        quality: quality || 90,
      });

    default:
      return pipeline.png({
        quality: quality || 90,
      });
  }
}

/**
 * Validate that buffer contains valid image data and return Sharp metadata when parsed.
 * Callers can forward `metadata` to `processImage` to avoid a second metadata read.
 */
export async function validateImageWithMetadata(buffer: Buffer): Promise<ImageValidationResult> {
  try {
    if (isSvg(buffer) || isIco(buffer) || isGif(buffer)) {
      return { valid: true };
    }

    const metadata = await sharp(buffer, SHARP_OPTIONS).metadata();
    return { valid: true, metadata };
  } catch {
    return { valid: false };
  }
}

/**
 * Validate that buffer contains valid image data
 */
export async function validateImage(buffer: Buffer): Promise<boolean> {
  const { valid } = await validateImageWithMetadata(buffer);
  return valid;
}

/**
 * Extract dimensions from SVG buffer
 * Looks for width/height attributes or viewBox on the SVG element
 */
function extractSvgDimensions(buffer: Buffer): { width: number; height: number } {
  try {
    const svgContent = buffer.toString('utf-8');

    // Extract the opening <svg> tag (everything until the first >)
    const svgTagMatch = svgContent.match(/<svg[^>]*>/i);
    if (!svgTagMatch) {
      return { width: 0, height: 0 };
    }

    const svgTag = svgTagMatch[0];

    // Try to extract width and height attributes from the SVG tag
    const widthMatch = svgTag.match(/\swidth=["']?(\d+(?:\.\d+)?)/i);
    const heightMatch = svgTag.match(/\sheight=["']?(\d+(?:\.\d+)?)/i);

    if (widthMatch?.[1] && heightMatch?.[1]) {
      return {
        width: Math.round(Number.parseFloat(widthMatch[1])),
        height: Math.round(Number.parseFloat(heightMatch[1])),
      };
    }

    // Try to extract from viewBox (format: "minX minY width height")
    const viewBoxMatch = svgTag.match(/\sviewBox=["']?[\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)/i);
    if (viewBoxMatch?.[1] && viewBoxMatch?.[2]) {
      return {
        width: Math.round(Number.parseFloat(viewBoxMatch[1])),
        height: Math.round(Number.parseFloat(viewBoxMatch[2])),
      };
    }

    // If no dimensions found, return 0 (unknown)
    return { width: 0, height: 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

/**
 * Parse data URL and extract the image buffer
 * Supports both base64 and URL-encoded data URLs
 */
export function parseDataUrl(dataUrl: string): { buffer: Buffer; mimeType: string } | null {
  try {
    // Data URL format: data:[<media type>][;base64],<data>
    const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.+)$/);
    if (!match || !match[3]) return null;

    const mimeType = match[1] || 'text/plain';
    const isBase64 = match[2] === ';base64';
    const data = match[3];

    let buffer: Buffer;
    if (isBase64) {
      // Base64-encoded data
      buffer = Buffer.from(data, 'base64');
    } else {
      // URL-encoded data - decode it
      const decoded = decodeURIComponent(data);
      buffer = Buffer.from(decoded, 'utf8');
    }

    return { buffer, mimeType };
  } catch {
    return null;
  }
}
