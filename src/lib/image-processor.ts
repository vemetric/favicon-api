/**
 * Image processing with Sharp
 * Handles resizing, format conversion, and optimization
 */

import sharp, { type Sharp, type SharpOptions } from 'sharp';
import { decode as decodeIco } from 'sharp-ico';
import type { ImageProcessOptions, ProcessedImage } from '../types';
import { detectFormatFromBuffer, isIco, isSvg, isGif } from './format-detector';

// Stateless CDN-backed service mostly sees unique domains: disable libvips op cache
// and keep per-image libvips processing single-threaded to avoid native allocator bloat.
sharp.cache(false);
sharp.concurrency(1);

// Cap decoded pixel count (~64 MB RGBA max) to prevent huge decompression-bomb RSS spikes.
const MAX_INPUT_PIXELS = 4096 * 4096;
const SHARP_OPTIONS: SharpOptions = {
  limitInputPixels: MAX_INPUT_PIXELS,
};

const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);

let sharpQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialize all native Sharp/libvips calls so two N-API worker threads never
 * access libvips / GLib-GObject signal tables concurrently.
 */
export function runWithSharpLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = sharpQueue.then(fn, fn);
  // Keep the queue tail settled so a rejected job never blocks subsequent jobs
  sharpQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function isValidDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width * height <= MAX_INPUT_PIXELS;
}

function parsePngHeader(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 29) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) {
    return null;
  }
  if (buffer.readUInt32BE(8) < 13 || buffer.readUInt32BE(12) !== 0x49484452) {
    return null;
  }

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const bitDepth = buffer.readUInt8(24);
  const colorType = buffer.readUInt8(25);
  const compression = buffer.readUInt8(26);
  const filter = buffer.readUInt8(27);
  const interlace = buffer.readUInt8(28);

  if (
    !isValidDimensions(width, height) ||
    !VALID_PNG_BIT_DEPTHS.has(bitDepth) ||
    !VALID_PNG_COLOR_TYPES.has(colorType) ||
    compression !== 0 ||
    filter !== 0 ||
    (interlace !== 0 && interlace !== 1)
  ) {
    return null;
  }

  return { format: 'png', width, height };
}

function parseJpegHeader(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) {
    return null;
  }

  let offset = 2;
  while (offset < buffer.length) {
    if (buffer.readUInt8(offset) !== 0xff) {
      return null;
    }
    while (offset < buffer.length && buffer.readUInt8(offset) === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) {
      return null;
    }

    const marker = buffer.readUInt8(offset);
    offset += 1;

    // EOI or SOS reached without encountering a Start of Frame marker
    if (marker === 0xd9 || marker === 0xda) {
      return null;
    }
    // Standalone markers without payload length (TEM, RST0-RST7, SOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 2 > buffer.length) {
      return null;
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return null;
    }

    // SOF0-SOF15 excluding DHT (0xC4), JPG (0xC8), DAC (0xCC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segmentLength < 7) {
        return null;
      }
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return isValidDimensions(width, height) ? { format: 'jpeg', width, height } : null;
    }

    offset += segmentLength;
  }

  return null;
}

function parseWebpHeader(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 25) return null;
  if (buffer.readUInt32BE(0) !== 0x52494646 || buffer.readUInt32BE(8) !== 0x57454250) {
    return null;
  }

  const chunk = buffer.toString('ascii', 12, 16);
  let width = 0;
  let height = 0;

  if (chunk === 'VP8 ') {
    if (
      buffer.length < 30 ||
      buffer.readUInt8(23) !== 0x9d ||
      buffer.readUInt8(24) !== 0x01 ||
      buffer.readUInt8(25) !== 0x2a
    ) {
      return null;
    }
    width = buffer.readUInt16LE(26) & 0x3fff;
    height = buffer.readUInt16LE(28) & 0x3fff;
  } else if (chunk === 'VP8L') {
    if (buffer.readUInt8(20) !== 0x2f) {
      return null;
    }
    const bits = buffer.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
  } else if (chunk === 'VP8X') {
    if (buffer.length < 30) {
      return null;
    }
    width = 1 + buffer.readUIntLE(24, 3);
    height = 1 + buffer.readUIntLE(27, 3);
  } else {
    return null;
  }

  return isValidDimensions(width, height) ? { format: 'webp', width, height } : null;
}

function parseGifHeader(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 10) return null;
  const header = buffer.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') {
    return null;
  }
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return isValidDimensions(width, height) ? { format: 'gif', width, height } : null;
}

/**
 * Pure-JS header parser for common raster favicon formats (PNG, JPEG, WebP, GIF).
 * Avoids invoking native Sharp/libvips for validation and pass-through requests.
 */
export function parseRasterHeader(buffer: Buffer): ImageMetadata | null {
  return (
    parsePngHeader(buffer) ??
    parseJpegHeader(buffer) ??
    parseWebpHeader(buffer) ??
    parseGifHeader(buffer)
  );
}

/**
 * Fast check for known raster image magic bytes so HTML/JSON/text responses
 * are rejected without entering native Sharp/libvips.
 */
function hasKnownRasterMagic(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;

  const b0 = buffer.readUInt8(0);
  const b1 = buffer.readUInt8(1);
  const b2 = buffer.readUInt8(2);
  const b3 = buffer.readUInt8(3);

  // PNG: 89 50 4E 47
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return true;
  // JPEG: FF D8 FF
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true;
  // GIF: GIF8
  if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return true;
  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    b0 === 0x52 &&
    b1 === 0x49 &&
    b2 === 0x46 &&
    b3 === 0x46 &&
    buffer.readUInt32BE(8) === 0x57454250
  ) {
    return true;
  }
  // BMP: BM
  if (b0 === 0x42 && b1 === 0x4d) return true;
  // TIFF: II*\0 or MM\0*
  if (
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) ||
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a)
  ) {
    return true;
  }
  // AVIF / HEIF / ISOBMFF: ....ftyp
  if (buffer.length >= 12 && buffer.readUInt32BE(4) === 0x66747970) return true;
  // JPEG 2000 / JPEG XL
  if (
    (b0 === 0xff && (b1 === 0x4f || b1 === 0x0a)) ||
    (buffer.length >= 8 && b0 === 0x00 && b1 === 0x00 && b2 === 0x00 && b3 === 0x0c)
  ) {
    return true;
  }

  return false;
}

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
          // PNG-embedded ICO entry: pass through directly when no resize or format conversion is needed
          if (
            largestIcon.type === 'png' &&
            !options.size &&
            (!options.format || options.format === 'png' || options.format === 'ico')
          ) {
            const pngBuffer = Buffer.from(
              largestIcon.data.buffer,
              largestIcon.data.byteOffset,
              largestIcon.data.byteLength
            );
            const header = parseRasterHeader(pngBuffer);
            if (header?.format === 'png') {
              return {
                data: pngBuffer,
                format: 'png',
                width: header.width || largestIcon.width || 0,
                height: header.height || largestIcon.height || 0,
                bytes: pngBuffer.length,
              };
            }
          }

          // For JSON metadata responses without resize/conversion, avoid PNG-encoding raw BMP ICOs
          if (options.metadataOnly && !options.size && !options.format) {
            return {
              data: imageData,
              format: 'ico',
              width: largestIcon.width || 0,
              height: largestIcon.height || 0,
              bytes: imageData.length,
            };
          }

          const { data: outputBuffer, info } = await runWithSharpLock(async () => {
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

            return pipeline.toBuffer({
              resolveWithObject: true,
            });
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
      const metadata = precomputedMetadata ?? parseRasterHeader(imageData);
      if (metadata) {
        return {
          data: imageData,
          format: metadata.format || detectFormatFromBuffer(imageData),
          width: metadata.width || 0,
          height: metadata.height || 0,
          bytes: imageData.length,
        };
      }

      try {
        const originalMetadata = await runWithSharpLock(() =>
          sharp(imageData, SHARP_OPTIONS).metadata()
        );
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

    // Process the image and read output info in a single serialized Sharp pass
    const { data: outputBuffer, info } = await runWithSharpLock(async () => {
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

      return pipeline.toBuffer({ resolveWithObject: true });
    });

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
function applyFormat(pipeline: Sharp, format: string, quality?: number): Sharp {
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
    if (isSvg(buffer) || isIco(buffer)) {
      return { valid: true };
    }

    const parsedHeader = parseRasterHeader(buffer);
    if (parsedHeader) {
      return { valid: true, metadata: parsedHeader };
    }

    if (isGif(buffer)) {
      return { valid: true };
    }

    if (!hasKnownRasterMagic(buffer)) {
      return { valid: false };
    }

    const metadata = await runWithSharpLock(() => sharp(buffer, SHARP_OPTIONS).metadata());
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
    const svgContent = buffer.toString('utf-8', 0, Math.min(buffer.length, 4096));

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
