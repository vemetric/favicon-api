/**
 * SSRF protection utilities
 * Validates URLs, IP literals, DNS resolutions, redirects, and response sizes.
 */

import { lookup } from 'node:dns/promises';
import type { AppConfig } from './config';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string, options: { all: true }) => Promise<DnsLookupAddress[]>;

export interface SafeFetchOptions extends Omit<RequestInit, 'redirect'> {
  dnsLookup?: DnsLookupFn;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
}

/**
 * Error thrown when an outbound request is blocked by SSRF protections.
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
 * Parse a standard dotted-quad IPv4 address into an unsigned 32-bit integer.
 */
function parseDottedIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }

  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    value = (value * 256 + octet) >>> 0;
  }

  return value;
}

/**
 * Parse an IPv4 address, including non-canonical forms (integer, hex, octal, shorthand)
 * by delegating canonicalization to the WHATWG URL parser when appropriate.
 */
function parseIpv4(input: string): number | null {
  const direct = parseDottedIpv4(input);
  if (direct !== null) {
    return direct;
  }

  // Only attempt WHATWG numeric/shorthand IPv4 canonicalization for plausible numeric forms
  if (/^[0-9a-fx.]+$/i.test(input)) {
    try {
      const canonical = new URL(`http://${input}/`).hostname;
      return parseDottedIpv4(canonical);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Check if a 32-bit unsigned IPv4 address falls within any non-globally-routable range.
 */
function isPrivateIpv4Number(ip: number): boolean {
  const u = ip >>> 0;
  const a = (u >>> 24) & 0xff;
  const b = (u >>> 16) & 0xff;
  const c = (u >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT / shared)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)

  return false;
}

/**
 * Parse an IPv6 literal (with or without surrounding brackets or zone ID) into 8 16-bit groups.
 */
function parseIpv6(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }

  // Strip optional zone ID (e.g. fe80::1%eth0 or fe80::1%25eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  if (!ip.includes(':')) {
    return null;
  }

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseDottedIpv4(tail);
    if (ipv4 === null) {
      return null;
    }
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const leftPart = doubleColonParts[0] ?? '';
    const rightPart = doubleColonParts[1] ?? '';
    const left = leftPart === '' ? [] : leftPart.split(':');
    const right = rightPart === '' ? [] : rightPart.split(':');
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = ip.split(':');
    if (groups.length !== 8) {
      return null;
    }
  }

  const result: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    result.push(parseInt(group, 16));
  }

  return result;
}

/**
 * Check if a parsed 8-group IPv6 address is non-globally-routable or embeds a private IPv4 address.
 */
function isPrivateIpv6Groups(g: number[]): boolean {
  const g0 = g[0] ?? 0;
  const g1 = g[1] ?? 0;
  const g2 = g[2] ?? 0;
  const g3 = g[3] ?? 0;
  const g4 = g[4] ?? 0;
  const g5 = g[5] ?? 0;
  const g6 = g[6] ?? 0;
  const g7 = g[7] ?? 0;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    // ::/96 deprecated IPv4-compatible IPv6
    const embeddedIpv4 = ((g6 << 16) | g7) >>> 0;
    return isPrivateIpv4Number(embeddedIpv4);
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const embeddedIpv4 = ((g6 << 16) | g7) >>> 0;
    return isPrivateIpv4Number(embeddedIpv4);
  }

  // ::ffff:0:0:0/96 (IPv4-translated IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    const embeddedIpv4 = ((g6 << 16) | g7) >>> 0;
    return isPrivateIpv4Number(embeddedIpv4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const embeddedIpv4 = ((g6 << 16) | g7) >>> 0;
    return isPrivateIpv4Number(embeddedIpv4);
  }

  // 64:ff9b:1::/48 (NAT64 local-use prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true;
  }

  // 100::/64 (discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }

  // 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return true;
  }

  // 2001::/32 (Teredo tunneling - block embedded private IPv4 or Teredo entirely)
  if (g0 === 0x2001 && g1 === 0x0000) {
    return true;
  }

  // 2002::/16 (6to4 - inspect embedded IPv4 address)
  if (g0 === 0x2002) {
    const embeddedIpv4 = ((g1 << 16) | g2) >>> 0;
    return isPrivateIpv4Number(embeddedIpv4);
  }

  // fc00::/7 (Unique Local Address: fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local: fe80:: - febf::)
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // fec0::/10 (Deprecated site-local)
  if ((g0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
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
 * Check whether a hostname or IP address is a private, loopback, link-local,
 * metadata, or otherwise non-globally-routable destination.
 */
export function isPrivateIp(hostnameOrIp: string): boolean {
  const normalized = normalizeHost(hostnameOrIp);
  if (!normalized) {
    return true;
  }

  // Reserved / internal hostnames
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

  // Check IPv6 literal
  const ipv6 = parseIpv6(normalized);
  if (ipv6 !== null) {
    return isPrivateIpv6Groups(ipv6);
  }

  // Check IPv4 literal (including canonicalization of numeric/shorthand forms)
  const ipv4 = parseIpv4(normalized);
  if (ipv4 !== null) {
    return isPrivateIpv4Number(ipv4);
  }

  return false;
}

/**
 * Check whether a hostname is an IPv4 or IPv6 literal.
 */
function isIpLiteral(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return parseIpv6(normalized) !== null || parseIpv4(normalized) !== null;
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

  // If the host is not already an IP literal, resolve DNS and verify every returned IP
  if (!isIpLiteral(parsed.hostname)) {
    const lookupFn: DnsLookupFn = options.dnsLookup ?? lookup;
    const hostname = normalizeHost(parsed.hostname);
    let addresses: DnsLookupAddress[];
    try {
      addresses = await raceWithAbort(lookupFn(hostname, { all: true }), options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      throw new SsrfError(`Failed to resolve hostname: ${hostname}`);
    }

    if (!addresses || addresses.length === 0) {
      throw new SsrfError(`No DNS records found for hostname: ${hostname}`);
    }

    for (const entry of addresses) {
      if (isPrivateIp(entry.address)) {
        throw new SsrfError('Hostname resolved to a private or reserved IP address');
      }
    }
  }

  return parsed;
}

/**
 * Perform an outbound HTTP(S) fetch with SSRF protection:
 * - Enforces HTTP/HTTPS protocol on initial URL and every redirect hop
 * - Enforces private IP and DNS resolution checks when BLOCK_PRIVATE_IPS is enabled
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
        throw new SsrfError(`Exceeded maximum redirects (${config.MAX_REDIRECTS})`);
      }

      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new SsrfError('Invalid redirect location');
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
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}
