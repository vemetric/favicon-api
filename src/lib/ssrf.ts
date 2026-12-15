/**
 * SSRF protection utilities
 * Uses Bun's built-in `node:net` BlockList/isIP, `node:dns/promises`, and `node:http`/`node:https`
 * DNS-pinned sockets to validate URLs, IP literals, DNS resolutions, redirects, and response sizes.
 */

import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable, type Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { AppConfig } from './config';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUS_CODES = new Set([101, 204, 205, 304]);

// Non-blocking c-ares DNS resolver settings (avoids blocking getaddrinfo() threadpool saturation)
const DNS_QUERY_TIMEOUT_MS = 2_000;
const DNS_IPV6_GRACE_MS = 500;
const DNS_CACHE_MAX_ENTRIES = 5_000;
const DNS_CACHE_MIN_TTL_MS = 5_000;
const DNS_CACHE_MAX_TTL_MS = 30_000;
const DNS_NEGATIVE_CACHE_TTL_MS = 5_000;

const TRANSIENT_DNS_ERROR_CODES = new Set(['ETIMEOUT', 'TIMEOUT', 'ECANCELLED', 'CANCELLED']);

// Capture the native fetch reference at module load so unit tests that stub
// `globalThis.fetch` continue to work while production uses DNS-pinned sockets.
const NATIVE_FETCH = globalThis.fetch;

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

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string, options: { all: true }) => Promise<DnsLookupAddress[]>;

export interface ValidatedTarget {
  url: URL;
  addresses: DnsLookupAddress[];
}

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

export interface DnsRecordWithTtl {
  address: string;
  ttl: number;
}

export interface AsyncDnsResolver {
  resolve4(hostname: string, options: { ttl: true }): Promise<DnsRecordWithTtl[]>;
  resolve6(hostname: string, options: { ttl: true }): Promise<DnsRecordWithTtl[]>;
}

interface DnsCacheEntry {
  addresses?: DnsLookupAddress[];
  error?: string;
  expiresAt: number;
}

const defaultDnsResolver = new Resolver({ timeout: DNS_QUERY_TIMEOUT_MS, tries: 1 });
const dnsCache = new Map<string, DnsCacheEntry>();
const inFlightDnsLookups = new Map<string, Promise<DnsLookupAddress[]>>();

/**
 * Clear the in-memory DNS cache (useful for tests).
 */
export function clearDnsCache(): void {
  dnsCache.clear();
  inFlightDnsLookups.clear();
}

function getDnsErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function setBoundedCacheEntry(
  cache: Map<string, DnsCacheEntry>,
  hostname: string,
  entry: DnsCacheEntry
): void {
  if (cache.size >= DNS_CACHE_MAX_ENTRIES && !cache.has(hostname)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(hostname, entry);
}

/**
 * Resolve A and AAAA records via non-blocking c-ares DNS (avoiding `dns.lookup`
 * blocking `getaddrinfo()` threadpool starvation). Returns IPv4 records before IPv6.
 */
export async function resolveHostRecords(
  hostname: string,
  resolver: AsyncDnsResolver = defaultDnsResolver,
  ipv6GraceMs: number = DNS_IPV6_GRACE_MS
): Promise<{ addresses: DnsLookupAddress[]; ttlMs: number }> {
  const v4Promise = resolver
    .resolve4(hostname, { ttl: true })
    .then((records) => ({ ok: true as const, records }))
    .catch((error: unknown) => ({ ok: false as const, error }));

  const v6Promise = resolver
    .resolve6(hostname, { ttl: true })
    .then((records) => ({ ok: true as const, records }))
    .catch((error: unknown) => ({ ok: false as const, error }));

  // If IPv4 resolves first with records, wait at most `ipv6GraceMs` for IPv6 so
  // broken nameservers that silently drop AAAA queries do not burn the request budget.
  const v4Result = await v4Promise;
  let v6Result: { ok: true; records: DnsRecordWithTtl[] } | { ok: false; error: unknown };
  if (v4Result.ok && v4Result.records.length > 0 && ipv6GraceMs >= 0) {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    v6Result = await Promise.race([
      v6Promise,
      new Promise<{ ok: false; error: unknown }>((resolve) => {
        graceTimer = setTimeout(
          () =>
            resolve({
              ok: false,
              error: Object.assign(new Error('AAAA grace timeout'), { code: 'ETIMEOUT' }),
            }),
          ipv6GraceMs
        );
      }),
    ]).finally(() => {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
    });
  } else {
    v6Result = await v6Promise;
  }

  const addresses: DnsLookupAddress[] = [];
  let minTtlSeconds = Infinity;

  if (v4Result.ok) {
    for (const record of v4Result.records) {
      addresses.push({ address: record.address, family: 4 });
      if (Number.isFinite(record.ttl) && record.ttl > 0) {
        minTtlSeconds = Math.min(minTtlSeconds, record.ttl);
      }
    }
  }

  if (v6Result.ok) {
    for (const record of v6Result.records) {
      addresses.push({ address: record.address, family: 6 });
      if (Number.isFinite(record.ttl) && record.ttl > 0) {
        minTtlSeconds = Math.min(minTtlSeconds, record.ttl);
      }
    }
  }

  if (addresses.length === 0) {
    const v4Code = v4Result.ok ? undefined : getDnsErrorCode(v4Result.error);
    const v6Code = v6Result.ok ? undefined : getDnsErrorCode(v6Result.error);
    const isTransient =
      (v4Code !== undefined && TRANSIENT_DNS_ERROR_CODES.has(v4Code)) ||
      (v6Code !== undefined && TRANSIENT_DNS_ERROR_CODES.has(v6Code));

    const error = new Error(`Failed to resolve hostname: ${hostname}`) as NodeJS.ErrnoException;
    error.code = isTransient ? 'ETIMEOUT' : (v4Code ?? v6Code ?? 'ENOTFOUND');
    throw error;
  }

  const rawTtlMs = Number.isFinite(minTtlSeconds) ? minTtlSeconds * 1000 : DNS_CACHE_MAX_TTL_MS;
  const ttlMs = Math.min(Math.max(rawTtlMs, DNS_CACHE_MIN_TTL_MS), DNS_CACHE_MAX_TTL_MS);

  return { addresses, ttlMs };
}

/**
 * Create a cached, in-flight-deduplicated async DNS lookup function backed by `resolveHostRecords`.
 */
export function createCachedDnsLookup(
  resolver: AsyncDnsResolver = defaultDnsResolver,
  ipv6GraceMs: number = DNS_IPV6_GRACE_MS,
  cache: Map<string, DnsCacheEntry> = dnsCache,
  inFlight: Map<string, Promise<DnsLookupAddress[]>> = inFlightDnsLookups
): (hostname: string) => Promise<DnsLookupAddress[]> {
  return (hostname: string): Promise<DnsLookupAddress[]> => {
    const now = Date.now();
    const cached = cache.get(hostname);
    if (cached) {
      if (cached.expiresAt > now) {
        if (cached.addresses) {
          return Promise.resolve(cached.addresses);
        }
        if (cached.error) {
          return Promise.reject(new Error(cached.error));
        }
      } else {
        cache.delete(hostname);
      }
    }

    const existing = inFlight.get(hostname);
    if (existing) {
      return existing;
    }

    const pending = resolveHostRecords(hostname, resolver, ipv6GraceMs)
      .then(({ addresses, ttlMs }) => {
        setBoundedCacheEntry(cache, hostname, { addresses, expiresAt: Date.now() + ttlMs });
        return addresses;
      })
      .catch((error: unknown) => {
        const code = getDnsErrorCode(error);
        if (code && !TRANSIENT_DNS_ERROR_CODES.has(code)) {
          setBoundedCacheEntry(cache, hostname, {
            error: `Failed to resolve hostname: ${hostname}`,
            expiresAt: Date.now() + DNS_NEGATIVE_CACHE_TTL_MS,
          });
        }
        throw error;
      })
      .finally(() => {
        inFlight.delete(hostname);
      });

    // Prevent unhandledRejection if all callers abort before the shared lookup settles
    pending.catch(() => {});

    inFlight.set(hostname, pending);
    return pending;
  };
}

const cachedAsyncDnsLookup = createCachedDnsLookup();

/**
 * Validate a URL's protocol, hostname, and (when blockPrivateIps is enabled)
 * verify that all DNS-resolved IP addresses are globally routable.
 * Returns both the parsed URL and the validated IP address list for socket pinning.
 */
export async function resolveAndValidateUrl(
  url: string,
  options: {
    blockPrivateIps: boolean;
    dnsLookup?: DnsLookupFn;
    signal?: AbortSignal | null;
  }
): Promise<ValidatedTarget> {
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
    return { url: parsed, addresses: [] };
  }

  if (isPrivateIp(parsed.hostname)) {
    throw new SsrfError('Access to private or reserved IP addresses is not allowed');
  }

  const hostname = normalizeHost(parsed.hostname);
  const literal = parseIpLiteral(hostname);
  if (literal) {
    return {
      url: parsed,
      addresses: [{ address: literal.ip, family: literal.type === 'ipv4' ? 4 : 6 }],
    };
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  let addresses: DnsLookupAddress[];
  try {
    const lookupPromise = options.dnsLookup
      ? options.dnsLookup(hostname, { all: true })
      : cachedAsyncDnsLookup(hostname);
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

  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      throw new SsrfError('Hostname resolved to a private or reserved IP address');
    }
  }

  return { url: parsed, addresses };
}

/**
 * Build a pinned `lookup` callback for `node:http` / `node:https` that only returns
 * the pre-validated IP address(es), preventing DNS rebinding (TOCTOU) between
 * validation and socket connection while preserving `Host` and TLS SNI verification.
 */
function createPinnedLookup(addresses: DnsLookupAddress[]): http.RequestOptions['lookup'] {
  return ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void
  ) => {
    const first = addresses[0];
    if (!first) {
      const err = new Error('No validated IP addresses available') as NodeJS.ErrnoException;
      if (typeof optionsOrCb === 'function') {
        (optionsOrCb as (e: NodeJS.ErrnoException) => void)(err);
      } else if (maybeCb) {
        maybeCb(err, undefined);
      }
      return;
    }

    if (typeof optionsOrCb === 'function') {
      (optionsOrCb as (e: null, addr: string, fam: number) => void)(
        null,
        first.address,
        first.family
      );
      return;
    }

    const opts = optionsOrCb as { all?: boolean; family?: number } | undefined;
    if (opts?.all) {
      const filtered =
        opts.family === 4 || opts.family === 6
          ? addresses.filter((entry) => entry.family === opts.family)
          : addresses;
      const result = filtered.length > 0 ? filtered : addresses;
      maybeCb?.(null, result);
      return;
    }

    const matched =
      opts?.family === 4 || opts?.family === 6
        ? (addresses.find((entry) => entry.family === opts.family) ?? first)
        : first;
    maybeCb?.(null, matched.address, matched.family);
  }) as http.RequestOptions['lookup'];
}

/**
 * Wrap a Node `Readable` HTTP response stream with optional decompression and safe
 * error/abort propagation so upstream socket resets or corrupt compressed bodies
 * never trigger unhandled `'error'` events or leak underlying sockets.
 */
export function wrapNodeResponseStream(
  res: Readable,
  encoding: string,
  responseHeaders: Headers,
  signal?: AbortSignal,
  onAbortExtra?: () => void
): ReadableStream<Uint8Array> {
  let bodyStream: Readable = res;
  let decompressor: Transform | null = null;

  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decompressor = zlib.createGunzip();
  } else if (encoding === 'br') {
    decompressor = zlib.createBrotliDecompress();
  } else if (encoding === 'deflate') {
    decompressor = zlib.createInflate();
  }

  if (decompressor) {
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');

    const activeDecompressor = decompressor;
    // Forward upstream errors to the decompressor and prevent unhandled `'error'` crashes on `res`
    res.on('error', (err) => {
      if (!activeDecompressor.destroyed) {
        activeDecompressor.destroy(err);
      }
    });
    res.on('aborted', () => {
      if (!activeDecompressor.destroyed) {
        activeDecompressor.destroy(new Error('Response aborted'));
      }
    });
    // Ensure early decompressor close/error/cancellation destroys the underlying HTTP response socket
    activeDecompressor.on('close', () => {
      if (!res.destroyed) {
        res.destroy();
      }
    });

    res.pipe(activeDecompressor);
    bodyStream = activeDecompressor;
  } else {
    res.on('aborted', () => {
      if (!res.destroyed) {
        res.destroy(new Error('Response aborted'));
      }
    });
  }

  // Guard against unhandled `'error'` events when a Response body is never consumed
  bodyStream.on('error', () => {});

  if (signal) {
    const onAbort = () => {
      const rawReason = signal.reason;
      const reason =
        rawReason instanceof Error
          ? rawReason
          : new DOMException('The operation was aborted.', 'AbortError');
      if (!bodyStream.destroyed) {
        bodyStream.destroy(reason);
      }
      if (!res.destroyed) {
        res.destroy(reason);
      }
      onAbortExtra?.();
    };

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      bodyStream.once('close', () => signal.removeEventListener('abort', onAbort));
    }
  }

  return Readable.toWeb(bodyStream) as unknown as ReadableStream<Uint8Array>;
}

/**
 * Perform a single HTTP(S) request using `node:http` / `node:https` pinned to
 * the pre-validated IP addresses, returning a standard Web `Response`.
 */
export function pinnedNodeFetch(
  targetUrl: URL,
  addresses: DnsLookupAddress[],
  init: Omit<RequestInit, 'redirect'> = {}
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }

    let settled = false;
    const settleResolve = (value: Response) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const settleReject = (error: unknown) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };

    const headersObj: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headersObj[key] = value;
      });
    }
    if (!('accept-encoding' in headersObj)) {
      headersObj['accept-encoding'] = 'gzip, deflate, br';
    }

    const transport = targetUrl.protocol === 'https:' ? https : http;
    const req = transport.request(
      targetUrl,
      {
        method: init.method ?? 'GET',
        headers: headersObj,
        signal,
        // Disable keep-alive socket pooling across thousands of arbitrary third-party hosts
        // so sockets close immediately on finish/cancel and `lookup` always enforces pinned IPs.
        agent: false,
        lookup: addresses.length > 0 ? createPinnedLookup(addresses) : undefined,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) {
              responseHeaders.append(key, item);
            }
          } else {
            responseHeaders.append(key, value);
          }
        }

        if (NULL_BODY_STATUS_CODES.has(status) || REDIRECT_STATUS_CODES.has(status)) {
          res.on('error', () => {});
          res.destroy();
          settleResolve(
            new Response(null, {
              status,
              statusText: res.statusMessage ?? '',
              headers: responseHeaders,
            })
          );
          return;
        }

        const encoding = (res.headers['content-encoding'] ?? '').toLowerCase().trim();
        const webStream = wrapNodeResponseStream(res, encoding, responseHeaders, signal, () => {
          if (!req.destroyed) {
            req.destroy();
          }
        });

        settleResolve(
          new Response(webStream, {
            status,
            statusText: res.statusMessage ?? '',
            headers: responseHeaders,
          })
        );
      }
    );

    req.on('error', (error) => {
      if (signal?.aborted) {
        settleReject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      settleReject(error);
    });

    req.end();
  });
}

/**
 * Perform an outbound HTTP(S) fetch with SSRF protection:
 * - Enforces HTTP/HTTPS protocol on initial URL and every redirect hop
 * - Enforces private IP and DNS resolution checks when BLOCK_PRIVATE_IPS is enabled
 * - Pins the socket to validated IPs to prevent DNS rebinding (TOCTOU)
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

    const { url: validatedUrl, addresses } = await resolveAndValidateUrl(currentUrl, {
      blockPrivateIps: config.BLOCK_PRIVATE_IPS,
      dnsLookup,
      signal: fetchInit.signal,
    });

    const usePinnedSocket = config.BLOCK_PRIVATE_IPS && globalThis.fetch === NATIVE_FETCH;
    const response = usePinnedSocket
      ? await pinnedNodeFetch(validatedUrl, addresses, fetchInit)
      : await fetch(currentUrl, {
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
