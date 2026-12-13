/**
 * Input validation and SSRF protection using Zod
 */

import { z } from 'zod';
import { isAllowedUrl, isPrivateIp } from './ssrf';

export { isPrivateIp };

const HAS_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//;

/**
 * Custom Zod refinement for URL validation with SSRF protection
 */
const createUrlValidator = (blockPrivateIps: boolean) =>
  z
    .string({ message: 'URL is required' })
    .min(1, 'URL is required')
    .transform((url) => {
      // Preserve explicit schemes (so non-HTTP(S) schemes are rejected rather than prefixed)
      return HAS_SCHEME_REGEX.test(url) ? url : `https://${url}`;
    })
    .pipe(
      z
        .string()
        .url('Invalid URL format')
        .refine((url) => isAllowedUrl(url, blockPrivateIps), {
          message: 'Invalid URL or access to private IPs not allowed',
        })
    );

/**
 * Custom Zod validator for the `default` query parameter ("none" or safe HTTP(S) URL)
 */
const createDefaultImageValidator = (blockPrivateIps: boolean) =>
  z
    .union([
      z.literal('none'),
      z
        .url('Default image must be a valid URL or "none"')
        .refine((url) => isAllowedUrl(url, blockPrivateIps), {
          message: 'Default image URL must use HTTP(S) and cannot target private IPs',
        }),
    ])
    .optional();

// Query parameter schema
export const queryParamsSchema = (blockPrivateIps: boolean) =>
  z.object({
    url: createUrlValidator(blockPrivateIps),
    response: z.enum(['image', 'json']).default('image'),
    size: z
      .string()
      .optional()
      .transform((val) => (val ? parseInt(val, 10) : undefined))
      .pipe(
        z
          .number()
          .int()
          .min(16, 'Size must be between 16 and 512 pixels')
          .max(512, 'Size must be between 16 and 512 pixels')
          .optional()
      ),
    format: z.enum(['png', 'jpg', 'webp']).optional(),
    // "none" returns a 404 instead of a fallback image, like DEFAULT_IMAGE_URL=none for a single request.
    default: createDefaultImageValidator(blockPrivateIps),
  });

export type QueryParams = z.infer<ReturnType<typeof queryParamsSchema>>;

export function isDataUrl(url: string): boolean {
  return url.startsWith('data:');
}
