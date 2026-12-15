/**
 * SSRF protection utilities
 * Uses Bun's built-in `node:net` BlockList/isIP, non-blocking `node:dns/promises` Resolver,
 * and native `fetch()` with manual redirect validation and response size limits.
 */

import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { AppConfig } from './config';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const EMPTY_DNS_ERROR_CODES = new Set(['ENODATA', 'ENOTFOUND']);

// Non-blocking c-ares DNS resolver settings (avoids blocking getaddrinfo() threadpool saturation)
const DNS_QUERY_TIMEOUT_MS = 2_000;
const DNS_CACHE_MAX_TTL_MS = 30_000;
const DNS_CACHE_MAX_ENTRIES = 5_000;

/**
 * Non-globally-routable IPv4 and IPv6 subnets (IANA Special-Purpose Registries).
 * `BlockList` automatically evaluates IPv4-mapped IPv6 addresses (e.g. `::ffff:127.0.0.1`
 * and `::ffff:7f00:1`) against the IPv4 rules.
 */
const PRIVATE_IP_BLOCKLIST = (() => {
  const blockList = new BlockList();

  // IPv4 non-globally-routable ranges
  blockList.addSubnet('0.0.0.0', 8, 'ipv4'); // "This" network (RFC 1122)
  blockList.addSubnet('10.0.0.0', 8, 'ipv4'); // Private-Use (RFC 1918)
  blockList.addSubnet('100.64.0.0', 10, 'ipv4'); // Shared / CGNAT (RFC 6598)
  blockList.addSubnet('127.0.0.0', 8, 'ipv4'); // Loopback (RFC 1122)
  blockList.addSubnet('169.254.0.0', 16, 'ipv4'); // Link-Local / Cloud IMDS (RFC 3927)
  blockList.addSubnet('172.16.0.0', 12, 'ipv4'); // Private-Use (RFC 1918)
  blockList.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF Protocol Assignments (RFC 6890)
  blockList.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1 (RFC 5737)
  blockList.addSubnet('192.168.0.0', 16, 'ipv4'); // Private-Use (RFC 1918)
  blockList.addSubnet('198.18.0.0', 15, 'ipv4'); // Benchmarking (RFC 2544)
  blockList.addSubnet('198.51.100.0', 24, 'ipv4'); // TEST-NET-2 (RFC 5737)
  blockList.addSubnet('203.0.113.0', 24, 'ipv4'); // TEST-NET-3 (RFC 5737)
  blockList.addSubnet('224.0.0.0', 4, 'ipv4'); // Multicast (RFC 5771)
  blockList.addSubnet('240.0.0.0', 4, 'ipv4'); // Reserved & Broadcast (RFC 1112)

  // IPv6 non-globally-routable and tunneling/translation ranges
  blockList.addSubnet('::', 96, 'ipv6'); // Unspecified (::), Loopback (::1), IPv4-compatible
  blockList.addSubnet('::ffff:0:0:0', 96, 'ipv6'); // IPv4-translated (RFC 2765)
  blockList.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known prefix (RFC 6052)
  blockList.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use prefix (RFC 8215)
  blockList.addSubnet('100::', 64, 'ipv6'); // Discard-Only (RFC 6666)
  blockList.addSubnet('2001::', 32, 'ipv6'); // Teredo (RFC 4380)
  blockList.addSubnet('2001:db8::', 32, 'ipv6'); // Documentation (RFC 3849)
  blockList.addSubnet('2002::', 16, 'ipv6'); // 6to4 (RFC 3056 / deprecated RFC 7526)
  blockList.addSubnet('fc00::', 7, 'ipv6'); // Unique Local (RFC 4193)
  blockList.addSubnet('fe80::', 10, 'ipv6'); // Link-Local (RFC 4291)
  blockList.addSubnet('fec0::', 10, 'ipv6'); // Deprecated Site-Local
  blockList.addSubnet('ff00::', 8, 'ipv6'); // Multicast (RFC 4291)

  return blockList;
})();

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export interface SafeFetchOptions extends Omit<RequestInit, 'redirect'> {
  dnsLookup?: DnsLookupFn;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
}

/**
 * Error thrown when an outbound request is blocked by SSRF policy
 * (disallowed protocol, private/reserved IP, or DNS resolving to a private IP).
 */
export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

/**
 * Error thrown when a response exceeds the configured byte limit.
 */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response exceeded maximum allowed size of ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Strip IPv6 brackets and trailing dots, lowercase, and trim.
 */
function normalizeHost(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

/**
 * Parse an IPv4 or IPv6 literal using `node:net` `isIP()`, with WHATWG URL
 * canonicalization for non-standard numeric/shorthand IPv4 forms (e.g. `2130706433`, `127.1`).
 */
function parseIpLiteral(normalized: string): { ip: string; type: 'ipv4' | 'ipv6' } | null {
  const family = isIP(normalized);
  if (family === 4) {
    return { ip: normalized, type: 'ipv4' };
  }
  if (family === 6) {
    return { ip: normalized, type: 'ipv6' };
  }

  if (/^[0-9a-fx.]+$/i.test(normalized)) {
    try {
      const canonical = new URL(`http://${normalized}/`).hostname;
      if (isIP(canonical) === 4) {
        return { ip: canonical, type: 'ipv4' };
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Check whether a hostname or IP address is a private, loopback, link-local,
 * metadata, or otherwise non-globally-routable destination.
 */
export function isPrivateIp(hostnameOrIp: string): boolean {
  const normalized = normalizeHost(hostnameOrIp);
  if (!normalized) {
    return true;
  }

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === 'metadata.goog' ||
    normalized === 'metadata'
  ) {
    return true;
  }

  const parsedIp = parseIpLiteral(normalized);
  if (parsedIp) {
    return PRIVATE_IP_BLOCKLIST.check(parsedIp.ip, parsedIp.type);
  }

  return false;
}

/**
 * Synchronously validate a URL string for allowed protocol (HTTP/HTTPS)
 * and, when enabled, private IP / reserved hostname blocking.
 */
export function isAllowedUrl(url: string, blockPrivateIps: boolean): boolean {
  try {
    const parsed = new URL(url);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return false;
    }
    if (!parsed.hostname) {
      return false;
    }
    if (blockPrivateIps && isPrivateIp(parsed.hostname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Race a promise against an optional AbortSignal so DNS lookups do not outlive timed-out requests.
 */
async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export interface AsyncDnsResolver {
  resolve4(
    hostname: string,
    options: { ttl: true }
  ): Promise<Array<{ address: string; ttl: number }>>;
  resolve6(
    hostname: string,
    options: { ttl: true }
  ): Promise<Array<{ address: string; ttl: number }>>;
}

const dnsResolver = new Resolver({ timeout: DNS_QUERY_TIMEOUT_MS, tries: 1 });
const dnsCache = new Map<string, { addresses: string[]; expiresAt: number }>();
const inFlightDns = new Map<string, Promise<string[]>>();

/**
 * Clear the in-memory DNS cache (useful for tests).
 */
export function clearDnsCache(): void {
  dnsCache.clear();
  inFlightDns.clear();
}

function getDnsErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/**
 * Resolve A and AAAA records via non-blocking c-ares DNS with in-flight deduplication
 * and bounded caching capped to the records' actual DNS TTL.
 * Fails closed if either address family errors with anything other than ENODATA / ENOTFOUND.
 */
export async function resolveHostname(
  hostname: string,
  resolver: AsyncDnsResolver = dnsResolver
): Promise<string[]> {
  const cached = dnsCache.get(hostname);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return cached.addresses;
    }
    dnsCache.delete(hostname);
  }

  const existing = inFlightDns.get(hostname);
  if (existing) {
    return existing;
  }

  const pending = Promise.allSettled([
    resolver.resolve4(hostname, { ttl: true }),
    resolver.resolve6(hostname, { ttl: true }),
  ])
    .then((results) => {
      const addresses: string[] = [];
      let minTtlSeconds = Infinity;

      for (const result of results) {
        if (result.status === 'rejected') {
          const code = getDnsErrorCode(result.reason);
          if (!code || !EMPTY_DNS_ERROR_CODES.has(code)) {
            throw new Error(`Failed to resolve hostname: ${hostname}`);
          }
          continue;
        }

        for (const record of result.value) {
          addresses.push(record.address);
          if (typeof record.ttl === 'number' && Number.isFinite(record.ttl)) {
            minTtlSeconds = Math.min(minTtlSeconds, record.ttl);
          } else {
            minTtlSeconds = 0;
          }
        }
      }

      if (addresses.length === 0) {
        throw new Error(`Failed to resolve hostname: ${hostname}`);
      }

      const ttlMs =
        Number.isFinite(minTtlSeconds) && minTtlSeconds > 0
          ? Math.min(minTtlSeconds * 1000, DNS_CACHE_MAX_TTL_MS)
          : 0;

      if (ttlMs > 0) {
        if (dnsCache.size >= DNS_CACHE_MAX_ENTRIES && !dnsCache.has(hostname)) {
          const oldestKey = dnsCache.keys().next().value;
          if (oldestKey !== undefined) {
            dnsCache.delete(oldestKey);
          }
        }
        dnsCache.set(hostname, { addresses, expiresAt: Date.now() + ttlMs });
      }

      return addresses;
    })
    .finally(() => {
      inFlightDns.delete(hostname);
    });

  // Prevent unhandledRejection if all callers abort before the shared lookup settles
  pending.catch(() => {});

  inFlightDns.set(hostname, pending);
  return pending;
}

/**
 * Validate a URL's protocol, hostname, and (when blockPrivateIps is enabled)
 * verify that all DNS-resolved IP addresses are globally routable.
 */
export async function resolveAndValidateUrl(
  url: string,
  options: {
    blockPrivateIps: boolean;
    dnsLookup?: DnsLookupFn;
    signal?: AbortSignal | null;
  }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsrfError('Invalid URL');
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new SsrfError(`Protocol "${parsed.protocol}" is not allowed`);
  }

  if (!parsed.hostname) {
    throw new SsrfError('URL hostname is required');
  }

  if (!options.blockPrivateIps) {
    return parsed;
  }

  if (isPrivateIp(parsed.hostname)) {
    throw new SsrfError('Access to private or reserved IP addresses is not allowed');
  }

  const hostname = normalizeHost(parsed.hostname);
  if (parseIpLiteral(hostname)) {
    return parsed;
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  let addresses: string[];
  try {
    const lookupPromise = options.dnsLookup
      ? options.dnsLookup(hostname)
      : resolveHostname(hostname);
    addresses = await raceWithAbort(lookupPromise, options.signal);
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    // Transient or NXDOMAIN lookup failures are network errors, not SSRF policy violations
    throw new Error(`Failed to resolve hostname: ${hostname}`);
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`No DNS records found for hostname: ${hostname}`);
  }

  for (const address of addresses) {
    if (isPrivateIp(address)) {
      throw new SsrfError('Hostname resolved to a private or reserved IP address');
    }
  }

  return parsed;
}

/**
 * Perform an outbound HTTP(S) fetch with SSRF protection:
 * - Enforces HTTP/HTTPS protocol on initial URL and every redirect hop
 * - Enforces private IP and non-blocking DNS resolution checks when BLOCK_PRIVATE_IPS is enabled
 * - Follows redirects manually up to MAX_REDIRECTS, re-validating every hop
 */
export async function safeFetch(
  url: string,
  config: Pick<AppConfig, 'BLOCK_PRIVATE_IPS' | 'MAX_REDIRECTS'>,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const { dnsLookup, ...fetchInit } = options;
  let currentUrl = url;
  let redirectCount = 0;

  while (true) {
    if (fetchInit.signal?.aborted) {
      throw fetchInit.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    await resolveAndValidateUrl(currentUrl, {
      blockPrivateIps: config.BLOCK_PRIVATE_IPS,
      dnsLookup,
      signal: fetchInit.signal,
    });

    const response = await fetch(currentUrl, {
      ...fetchInit,
      redirect: 'manual',
    });

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        return { response, finalUrl: response.url || currentUrl };
      }

      // Drain/cancel the redirect body to avoid leaking connections
      await response.body?.cancel().catch(() => {});

      redirectCount += 1;
      if (redirectCount > config.MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirects (${config.MAX_REDIRECTS})`);
      }

      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new Error('Invalid redirect location');
      }

      continue;
    }

    return { response, finalUrl: response.url || currentUrl };
  }
}

/**
 * Read a Response body into a Buffer while enforcing a strict maximum byte limit.
 * Rejects early on Content-Length and cancels the stream immediately if chunks exceed maxBytes.
 */
export async function readResponseBufferWithLimit(
  response: Response,
  maxBytes: number
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }

  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}
