/**
 * Unit tests for image processing utilities
 */

import { describe, test, expect } from 'bun:test';
import sharp from 'sharp';
import { encode as encodeIco } from 'sharp-ico';
import {
  parseRasterHeader,
  processImage,
  runWithSharpLock,
  validateImage,
  validateImageWithMetadata,
} from '../../src/lib/image-processor';

/**
 * Create a solid-color raster image buffer via Sharp.
 */
async function createRasterImage(
  width: number,
  height: number,
  format: 'png' | 'jpeg' | 'webp' | 'gif'
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 24, g: 120, b: 220, alpha: 1 },
    },
  });

  switch (format) {
    case 'png':
      return base.png().toBuffer();
    case 'jpeg':
      return base.jpeg().toBuffer();
    case 'webp':
      return base.webp().toBuffer();
    case 'gif':
      return base.gif().toBuffer();
  }
}

/**
 * Build a minimal valid 32-bit BGRA BMP-encoded ICO buffer so tests exercise
 * the raw-RGBA path in `sharpsFromIco` (distinct from PNG-embedded ICOs).
 */
function createBmpIco(width: number, height: number): Buffer {
  const pixelBytes = width * height * 4;
  const andRowStride = Math.ceil(width / 32) * 4;
  const andMaskBytes = andRowStride * height;
  const dibSize = 40 + pixelBytes + andMaskBytes;
  const headerSize = 6 + 16;
  const buf = Buffer.alloc(headerSize + dibSize);

  // ICONDIR (6 bytes)
  buf.writeUInt16LE(0, 0); // reserved
  buf.writeUInt16LE(1, 2); // type = ICO
  buf.writeUInt16LE(1, 4); // count = 1

  // ICONDIRENTRY (16 bytes)
  buf.writeUInt8(width === 256 ? 0 : width, 6);
  buf.writeUInt8(height === 256 ? 0 : height, 7);
  buf.writeUInt8(0, 8); // color palette
  buf.writeUInt8(0, 9); // reserved
  buf.writeUInt16LE(1, 10); // color planes
  buf.writeUInt16LE(32, 12); // bits per pixel
  buf.writeUInt32LE(dibSize, 14); // bytes in resource
  buf.writeUInt32LE(headerSize, 18); // image offset

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 22); // biSize
  buf.writeInt32LE(width, 26); // biWidth
  buf.writeInt32LE(height * 2, 30); // biHeight (doubled for XOR + AND masks)
  buf.writeUInt16LE(1, 34); // biPlanes
  buf.writeUInt16LE(32, 36); // biBitCount
  buf.writeUInt32LE(0, 38); // biCompression = BI_RGB
  buf.writeUInt32LE(pixelBytes, 42); // biSizeImage

  // Solid BGRA pixels
  for (let i = 0; i < width * height; i++) {
    const offset = 62 + i * 4;
    buf[offset] = 0xff; // B
    buf[offset + 1] = 0x80; // G
    buf[offset + 2] = 0x20; // R
    buf[offset + 3] = 0xff; // A
  }

  return buf;
}

describe('Image Processor', () => {
  describe('SVG Dimension Extraction', () => {
    test('should extract dimensions from SVG with width and height attributes', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle r="10"/></svg>'
      );
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(32);
      expect(result.height).toBe(32);
    });

    test('should extract dimensions from SVG with viewBox', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 200"><rect width="100" height="200"/></svg>'
      );
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(100);
      expect(result.height).toBe(200);
    });

    test('should prefer width/height attributes over viewBox', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 100 100"><circle r="10"/></svg>'
      );
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(64);
      expect(result.height).toBe(64);
    });

    test('should handle SVG with decimal dimensions', async () => {
      const svg = Buffer.from(
        '<svg width="32.5" height="32.5" viewBox="0 0 32.5 32.5"><circle r="10"/></svg>'
      );
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(33); // Rounded
      expect(result.height).toBe(33); // Rounded
    });

    test('should return 0 for SVG without dimensions', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="50" height="50"/></svg>'
      );
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(0);
      expect(result.height).toBe(0);
    });

    test('should not extract dimensions from child elements', async () => {
      const svg = Buffer.from('<svg><rect width="100" height="100"/></svg>');
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(0);
      expect(result.height).toBe(0);
    });

    test('should handle SVG with whitespace and newlines', async () => {
      const svg = Buffer.from(`
        <svg
          width="48"
          height="48"
          viewBox="0 0 48 48"
        >
          <circle r="20"/>
        </svg>
      `);
      const result = await processImage(svg, {});

      expect(result.format).toBe('svg');
      expect(result.width).toBe(48);
      expect(result.height).toBe(48);
    });
  });

  describe('SVG Pass-Through with Size Parameter', () => {
    test('should keep SVG format when size is specified', async () => {
      const svg = Buffer.from('<svg width="32" height="32"><circle r="10"/></svg>');
      const result = await processImage(svg, { size: 256 });

      expect(result.format).toBe('svg');
      expect(result.width).toBe(256);
      expect(result.height).toBe(256);
      expect(result.data).toEqual(svg); // Original data unchanged
    });

    test('should report requested size for SVG without original dimensions', async () => {
      const svg = Buffer.from('<svg><rect width="50" height="50"/></svg>');
      const result = await processImage(svg, { size: 128 });

      expect(result.format).toBe('svg');
      expect(result.width).toBe(128);
      expect(result.height).toBe(128);
    });

    test('should keep SVG format when format=svg is explicitly specified', async () => {
      const svg = Buffer.from('<svg width="32" height="32"><circle r="10"/></svg>');
      const result = await processImage(svg, { size: 64, format: 'svg' });

      expect(result.format).toBe('svg');
      expect(result.width).toBe(64);
      expect(result.height).toBe(64);
    });
  });

  describe('SVG Rasterization', () => {
    test('should rasterize SVG to PNG when format=png is specified', async () => {
      const svg = Buffer.from(
        '<svg width="32" height="32"><circle cx="16" cy="16" r="10" fill="red"/></svg>'
      );
      const result = await processImage(svg, { size: 64, format: 'png' });

      expect(result.format).toBe('png');
      expect(result.width).toBe(64);
      expect(result.height).toBe(64);
      expect(result.data).not.toEqual(svg); // Data should be changed
    });

    test('should rasterize SVG to JPEG when format=jpg is specified', async () => {
      const svg = Buffer.from(
        '<svg width="32" height="32"><circle cx="16" cy="16" r="10" fill="blue"/></svg>'
      );
      const result = await processImage(svg, { format: 'jpg' });

      expect(result.format).toBe('jpeg');
      expect(result.width).toBeGreaterThan(0);
      expect(result.height).toBeGreaterThan(0);
    });

    test('should rasterize SVG to WebP when format=webp is specified', async () => {
      const svg = Buffer.from(
        '<svg width="32" height="32"><rect width="32" height="32" fill="green"/></svg>'
      );
      const result = await processImage(svg, { size: 128, format: 'webp' });

      expect(result.format).toBe('webp');
      expect(result.width).toBe(128);
      expect(result.height).toBe(128);
    });
  });

  describe('Raster Pass-Through', () => {
    test('should preserve exact PNG buffer when neither size nor format is requested', async () => {
      const png = await createRasterImage(48, 32, 'png');
      const result = await processImage(png, {});

      expect(result.data).toBe(png);
      expect(result.format).toBe('png');
      expect(result.width).toBe(48);
      expect(result.height).toBe(32);
      expect(result.bytes).toBe(png.length);
    });

    test('should preserve exact JPEG buffer when neither size nor format is requested', async () => {
      const jpeg = await createRasterImage(64, 40, 'jpeg');
      const result = await processImage(jpeg, {});

      expect(result.data).toBe(jpeg);
      expect(result.format).toBe('jpeg');
      expect(result.width).toBe(64);
      expect(result.height).toBe(40);
      expect(result.bytes).toBe(jpeg.length);
    });

    test('should preserve exact WebP buffer when neither size nor format is requested', async () => {
      const webp = await createRasterImage(36, 36, 'webp');
      const result = await processImage(webp, {});

      expect(result.data).toBe(webp);
      expect(result.format).toBe('webp');
      expect(result.width).toBe(36);
      expect(result.height).toBe(36);
      expect(result.bytes).toBe(webp.length);
    });

    test('should preserve exact static GIF buffer when neither size nor format is requested', async () => {
      const gif = await createRasterImage(24, 24, 'gif');
      const result = await processImage(gif, {});

      expect(result.data).toBe(gif);
      expect(result.format).toBe('gif');
      expect(result.width).toBe(24);
      expect(result.height).toBe(24);
      expect(result.bytes).toBe(gif.length);
    });

    test('should reuse precomputed metadata on pass-through without re-parsing', async () => {
      const png = await createRasterImage(40, 20, 'png');
      const validation = await validateImageWithMetadata(png);

      expect(validation.valid).toBe(true);
      expect(validation.metadata?.format).toBe('png');
      expect(validation.metadata?.width).toBe(40);
      expect(validation.metadata?.height).toBe(20);

      const result = await processImage(png, {}, validation.metadata);

      expect(result.data).toBe(png);
      expect(result.format).toBe('png');
      expect(result.width).toBe(40);
      expect(result.height).toBe(20);
      expect(result.bytes).toBe(png.length);
    });
  });

  describe('Resize and Format Conversion Metadata Accuracy', () => {
    test('should accurately report dimensions and format when resizing a PNG', async () => {
      const png = await createRasterImage(128, 64, 'png');
      const result = await processImage(png, { size: 48 });
      const actual = await sharp(result.data).metadata();

      expect(result.data).not.toBe(png);
      expect(result.format).toBe('png');
      expect(result.width).toBe(48);
      expect(result.height).toBe(48);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('png');
      expect(actual.width).toBe(result.width);
      expect(actual.height).toBe(result.height);
    });

    test('should accurately report metadata when converting format without resizing', async () => {
      const png = await createRasterImage(64, 48, 'png');
      const result = await processImage(png, { format: 'webp' });
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('webp');
      expect(result.width).toBe(64);
      expect(result.height).toBe(48);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('webp');
      expect(actual.width).toBe(64);
      expect(actual.height).toBe(48);
    });

    test('should accurately report metadata when resizing and converting format together', async () => {
      const jpeg = await createRasterImage(96, 96, 'jpeg');
      const result = await processImage(jpeg, { size: 32, format: 'jpg' });
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('jpeg');
      expect(result.width).toBe(32);
      expect(result.height).toBe(32);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('jpeg');
      expect(actual.width).toBe(32);
      expect(actual.height).toBe(32);
    });
  });

  describe('ICO Handling', () => {
    test('should pick the largest icon from a multi-size ICO and encode to PNG', async () => {
      const png16 = await createRasterImage(16, 16, 'png');
      const png48 = await createRasterImage(48, 48, 'png');
      const ico = encodeIco([png16, png48]);

      const result = await processImage(ico, {});
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('png');
      expect(result.width).toBe(48);
      expect(result.height).toBe(48);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('png');
      expect(actual.width).toBe(48);
      expect(actual.height).toBe(48);
    });

    test('should resize and convert a multi-size ICO in a single Sharp pass', async () => {
      const png16 = await createRasterImage(16, 16, 'png');
      const png64 = await createRasterImage(64, 64, 'png');
      const ico = encodeIco([png16, png64]);

      const result = await processImage(ico, { size: 32, format: 'webp' });
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('webp');
      expect(result.width).toBe(32);
      expect(result.height).toBe(32);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('webp');
      expect(actual.width).toBe(32);
      expect(actual.height).toBe(32);
    });

    test('should encode BMP-based (raw RGBA) ICO icons to PNG when no format is requested', async () => {
      const bmpIco = createBmpIco(16, 16);

      const result = await processImage(bmpIco, {});
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('png');
      expect(result.width).toBe(16);
      expect(result.height).toBe(16);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('png');
      expect(actual.width).toBe(16);
      expect(actual.height).toBe(16);
    });

    test('should resize and convert BMP-based ICO icons when size and format are requested', async () => {
      const bmpIco = createBmpIco(16, 16);

      const result = await processImage(bmpIco, { size: 32, format: 'jpg' });
      const actual = await sharp(result.data).metadata();

      expect(result.format).toBe('jpeg');
      expect(result.width).toBe(32);
      expect(result.height).toBe(32);
      expect(result.bytes).toBe(result.data.length);
      expect(actual.format).toBe('jpeg');
      expect(actual.width).toBe(32);
      expect(actual.height).toBe(32);
    });

    test('should skip PNG encoding for BMP-based ICOs when metadataOnly is set', async () => {
      const bmpIco = createBmpIco(16, 16);

      const result = await processImage(bmpIco, { metadataOnly: true });

      expect(result.data).toBe(bmpIco);
      expect(result.format).toBe('ico');
      expect(result.width).toBe(16);
      expect(result.height).toBe(16);
      expect(result.bytes).toBe(bmpIco.length);
    });

    test('should pass through PNG-embedded ICO frames without re-encoding', async () => {
      const png16 = await createRasterImage(16, 16, 'png');
      const png48 = await createRasterImage(48, 48, 'png');
      const ico = encodeIco([png16, png48]);

      const result = await processImage(ico, {});

      expect(result.format).toBe('png');
      expect(result.width).toBe(48);
      expect(result.height).toBe(48);
      expect(result.data.equals(png48)).toBe(true);
    });

    test('should gracefully fall back to original buffer for corrupted ICO data', async () => {
      const corruptedIco = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0xff]);
      const result = await processImage(corruptedIco, {});

      expect(result.data).toBe(corruptedIco);
      expect(result.format).toBe('ico');
      expect(result.width).toBe(0);
      expect(result.height).toBe(0);
      expect(result.bytes).toBe(corruptedIco.length);
    });
  });

  describe('Image Validation', () => {
    test('should validate raster images and return Sharp metadata', async () => {
      const png = await createRasterImage(32, 24, 'png');
      const result = await validateImageWithMetadata(png);

      expect(result.valid).toBe(true);
      expect(result.metadata?.format).toBe('png');
      expect(result.metadata?.width).toBe(32);
      expect(result.metadata?.height).toBe(24);
      expect(await validateImage(png)).toBe(true);
    });

    test('should reject non-image buffers', async () => {
      const invalid = Buffer.from('not an image at all');
      const result = await validateImageWithMetadata(invalid);

      expect(result.valid).toBe(false);
      expect(result.metadata).toBeUndefined();
      expect(await validateImage(invalid)).toBe(false);
    });

    test('should parse PNG, JPEG, WebP, and GIF headers in pure JS', async () => {
      const png = await createRasterImage(48, 32, 'png');
      const jpeg = await createRasterImage(64, 40, 'jpeg');
      const webpLossy = await createRasterImage(36, 24, 'webp');
      const webpLossless = await sharp({
        create: { width: 28, height: 20, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
      })
        .webp({ lossless: true })
        .toBuffer();
      const gif = await createRasterImage(24, 18, 'gif');

      expect(parseRasterHeader(png)).toEqual({ format: 'png', width: 48, height: 32 });
      expect(parseRasterHeader(jpeg)).toEqual({ format: 'jpeg', width: 64, height: 40 });
      expect(parseRasterHeader(webpLossy)).toEqual({ format: 'webp', width: 36, height: 24 });
      expect(parseRasterHeader(webpLossless)).toEqual({ format: 'webp', width: 28, height: 20 });
      expect(parseRasterHeader(gif)).toEqual({ format: 'gif', width: 24, height: 18 });
      expect(parseRasterHeader(Buffer.from('<html><body>404</body></html>'))).toBeNull();
    });

    test('should serialize concurrent Sharp operations via runWithSharpLock', async () => {
      let active = 0;
      let maxActive = 0;
      const order: number[] = [];

      const results = await Promise.allSettled([
        runWithSharpLock(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(15);
          order.push(1);
          active -= 1;
          return 'first';
        }),
        runWithSharpLock(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(10);
          order.push(2);
          active -= 1;
          throw new Error('boom');
        }),
        runWithSharpLock(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(5);
          order.push(3);
          active -= 1;
          return 'third';
        }),
      ]);

      expect(maxActive).toBe(1);
      expect(order).toEqual([1, 2, 3]);
      expect(results[0]?.status).toBe('fulfilled');
      expect(results[1]?.status).toBe('rejected');
      expect(results[2]?.status).toBe('fulfilled');
    });

    test('should configure Sharp with cache disabled and concurrency capped at 1', () => {
      const cache = sharp.cache();
      expect(cache.memory.max).toBe(0);
      expect(cache.files.max).toBe(0);
      expect(cache.items.max).toBe(0);
      expect(sharp.concurrency()).toBe(1);
    });
  });
});
