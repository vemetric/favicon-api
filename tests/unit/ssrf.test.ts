/**
 * SSRF protection unit tests
 * Covers IP/hostname classification, URL/query validation, DNS resolution checks,
 * redirect validation, response size limits, and end-to-end default/favicon fetching.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { createApp } from '../../src/index';
import { initializeFallbackImage } from '../../src/lib/fallback-image';
import { fetchBestFavicon } from '../../src/lib/favicon-finder';
import {
  clearDnsCache,
  createCachedDnsLookup,
  isAllowedUrl,
  isPrivateIp,
  readResponseBufferWithLimit,
  resolveAndValidateUrl,
  resolveHostRecords,
  ResponseTooLargeError,
  safeFetch,
  SsrfError,
  wrapNodeResponseStream,
  type AsyncDnsResolver,
  type DnsLookupFn,
} from '../../src/lib/ssrf';
import { queryParamsSchema } from '../../src/lib/validators';
import { createTestConfig } from './test-config';

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle r="10"/></svg>';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearDnsCache();
});

describe('isPrivateIp', () => {
  test('blocks reserved and internal hostnames', () => {
    const blocked = [
      '',
      'localhost',
      'LOCALHOST',
      'localhost.',
      'sub.localhost',
      'service.local',
      'metadata.google.internal',
      'host.docker.internal',
      'metadata.goog',
      'metadata',
    ];

    for (const host of blocked) {
      expect(isPrivateIp(host)).toBe(true);
    }
  });

  test('blocks all non-globally-routable IPv4 ranges', () => {
    const blocked = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.100.100.200',
      '100.127.255.254',
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.1.100',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];

    for (const ip of blocked) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test('blocks obfuscated numeric IPv4 representations', () => {
    const obfuscated = ['2130706433', '0x7f000001', '0177.0.0.1', '127.1', '0x7f.0.0.1'];

    for (const ip of obfuscated) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test('blocks non-globally-routable IPv6 addresses (bare and bracketed)', () => {
    const blocked = [
      '::',
      '[::]',
      '::1',
      '[::1]',
      'fc00::1',
      '[fc00::1]',
      'fd12:3456:789a::1',
      '[fd12:3456:789a::1]',
      'fe80::1',
      '[fe80::1]',
      'fe80::1%eth0',
      'febf::1',
      'fec0::1',
      'ff02::1',
      '100::1',
      '2001:db8::1',
      '2001:0::1',
      '64:ff9b:1::1',
      '::ffff:127.0.0.1',
      '[::ffff:7f00:1]',
      '[::ffff:a9fe:a9fe]',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:0:127.0.0.1',
      '::127.0.0.1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
      '2002:0808:0808::1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::8.8.8.8',
    ];

    for (const ip of blocked) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test('allows public IPv4, IPv6, and public domain names', () => {
    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '[2606:2800:220:1:248:1893:25c8:1946]',
      '::ffff:8.8.8.8',
      'github.com',
      'example.com',
      'cafe.de',
    ];

    for (const host of allowed) {
      expect(isPrivateIp(host)).toBe(false);
    }
  });
});

describe('isAllowedUrl & queryParamsSchema', () => {
  test('rejects non-HTTP(S) schemes even when BLOCK_PRIVATE_IPS is false', () => {
    const disallowed = [
      'file:///etc/passwd',
      'ftp://example.com/icon.png',
      'gopher://127.0.0.1:70/',
      'data:image/png;base64,iVBORw0KGgo=',
    ];

    for (const url of disallowed) {
      expect(isAllowedUrl(url, false)).toBe(false);
      expect(isAllowedUrl(url, true)).toBe(false);
    }
  });

  test('blocks private IPs and non-HTTP schemes on the default query parameter', () => {
    const schema = queryParamsSchema(true);
    const unsafeDefaults = [
      'http://127.0.0.1:8080/secret',
      'http://127.0.0.2/secret',
      'http://localhost:3000/admin',
      'http://[::1]:8080/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://2130706433/secret',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://allowed.example@127.0.0.1/secret',
      'file:///etc/passwd',
      'ftp://example.com/icon.png',
    ];

    for (const defaultUrl of unsafeDefaults) {
      const result = schema.safeParse({ url: 'example.com', default: defaultUrl });
      expect(result.success).toBe(false);
    }
  });

  test('blocks non-HTTP schemes on default even when blockPrivateIps is false', () => {
    const schema = queryParamsSchema(false);
    const result = schema.safeParse({ url: 'example.com', default: 'file:///etc/passwd' });
    expect(result.success).toBe(false);
  });

  test('preserves error message for invalid default strings', () => {
    const schema = queryParamsSchema(true);
    const result = schema.safeParse({ url: 'example.com', default: 'nothing' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe('Default image must be a valid URL or "none"');
    }
  });

  test('accepts "none" and public HTTP(S) URLs for default', () => {
    const schema = queryParamsSchema(true);
    expect(schema.safeParse({ url: 'example.com', default: 'none' }).success).toBe(true);
    expect(
      schema.safeParse({ url: 'example.com', default: 'https://cdn.example.com/fallback.png' })
        .success
    ).toBe(true);
  });

  test('rejects non-HTTP(S) schemes on url and handles domains starting with "http"', () => {
    const schema = queryParamsSchema(true);
    expect(schema.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
    expect(schema.safeParse({ url: 'ftp://example.com' }).success).toBe(false);

    const httpDomain = schema.safeParse({ url: 'http-example.com' });
    expect(httpDomain.success).toBe(true);
    if (httpDomain.success) {
      expect(httpDomain.data.url).toBe('https://http-example.com');
    }

    const withPort = schema.safeParse({ url: 'example.com:8443' });
    expect(withPort.success).toBe(true);
    if (withPort.success) {
      expect(withPort.data.url).toBe('https://example.com:8443');
    }
  });
});

describe('resolveAndValidateUrl & safeFetch', () => {
  test('blocks hostnames whose DNS resolves to a private IP', async () => {
    const privateLookup: DnsLookupFn = async () => [{ address: '169.254.169.254', family: 4 }];

    await expect(
      resolveAndValidateUrl('https://rebind.example/icon.png', {
        blockPrivateIps: true,
        dnsLookup: privateLookup,
      })
    ).rejects.toThrow(SsrfError);
  });

  test('blocks hostnames when any resolved DNS record is private (dual-record bypass)', async () => {
    const mixedLookup: DnsLookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];

    await expect(
      resolveAndValidateUrl('https://dual.example/icon.png', {
        blockPrivateIps: true,
        dnsLookup: mixedLookup,
      })
    ).rejects.toThrow(SsrfError);
  });

  test('blocks HTTP redirects to private IPs or disallowed schemes before fetching the target', async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      fetchedUrls.push(url);
      if (url === 'https://redirect.example/imds') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
          })
        );
      }
      if (url === 'https://redirect.example/file') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: 'file:///etc/passwd' },
          })
        );
      }
      return Promise.resolve(new Response('secret', { status: 200 }));
    }) as typeof fetch;

    const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true, MAX_REDIRECTS: 5 });

    await expect(
      safeFetch('https://redirect.example/imds', config, { dnsLookup: publicLookup })
    ).rejects.toThrow(SsrfError);

    await expect(
      safeFetch('https://redirect.example/file', config, { dnsLookup: publicLookup })
    ).rejects.toThrow(SsrfError);

    // Neither the IMDS URL nor the file:// URL was ever passed to fetch()
    expect(fetchedUrls).toEqual(['https://redirect.example/imds', 'https://redirect.example/file']);
  });

  test('blocks HTTP redirects to a domain that resolves to a private IP', async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      fetchedUrls.push(url);
      if (url === 'https://public.example/start') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: 'https://internal-alias.example/secret' },
          })
        );
      }
      return Promise.resolve(new Response('secret', { status: 200 }));
    }) as typeof fetch;

    const dnsLookup: DnsLookupFn = async (hostname) => {
      if (hostname === 'public.example') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true, MAX_REDIRECTS: 5 });
    await expect(safeFetch('https://public.example/start', config, { dnsLookup })).rejects.toThrow(
      SsrfError
    );

    expect(fetchedUrls).toEqual(['https://public.example/start']);
  });

  test('follows valid redirects up to MAX_REDIRECTS and rejects excess hops', async () => {
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://public.example/hop1') {
        return Promise.resolve(new Response(null, { status: 302, headers: { Location: '/hop2' } }));
      }
      if (url === 'https://public.example/hop2') {
        return Promise.resolve(new Response(null, { status: 302, headers: { Location: '/hop3' } }));
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    }) as typeof fetch;

    const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

    const okResult = await safeFetch(
      'https://public.example/hop1',
      createTestConfig({ BLOCK_PRIVATE_IPS: true, MAX_REDIRECTS: 2 }),
      { dnsLookup: publicLookup }
    );
    expect(okResult.response.status).toBe(200);
    expect(okResult.finalUrl).toBe('https://public.example/hop3');

    await expect(
      safeFetch(
        'https://public.example/hop1',
        createTestConfig({ BLOCK_PRIVATE_IPS: true, MAX_REDIRECTS: 1 }),
        { dnsLookup: publicLookup }
      )
    ).rejects.toThrow('Exceeded maximum redirects');
  });

  test('throws a non-SSRF Error on transient DNS failures so they are not misclassified as SSRF', async () => {
    const failingLookup: DnsLookupFn = async () => {
      throw new Error('ENOTFOUND');
    };

    try {
      await resolveAndValidateUrl('https://transient.example/icon.png', {
        blockPrivateIps: true,
        dnsLookup: failingLookup,
      });
      throw new Error('Expected resolveAndValidateUrl to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SsrfError);
    }
  });

  test('returns validated IP addresses from resolveAndValidateUrl for socket pinning', async () => {
    const publicLookup: DnsLookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ];

    const target = await resolveAndValidateUrl('https://public.example/icon.png', {
      blockPrivateIps: true,
      dnsLookup: publicLookup,
    });

    expect(target.url.hostname).toBe('public.example');
    expect(target.addresses).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
  });
});

describe('readResponseBufferWithLimit', () => {
  test('rejects early when Content-Length exceeds limit', async () => {
    const response = new Response('small', {
      status: 200,
      headers: { 'Content-Length': '10000' },
    });

    await expect(readResponseBufferWithLimit(response, 100)).rejects.toThrow(ResponseTooLargeError);
  });

  test('rejects streaming responses exceeding limit without Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 200 });

    await expect(readResponseBufferWithLimit(response, 100)).rejects.toThrow(ResponseTooLargeError);
  });

  test('reads full buffer when within limit', async () => {
    const response = new Response('hello world', { status: 200 });
    const buffer = await readResponseBufferWithLimit(response, 100);
    expect(buffer.toString('utf8')).toBe('hello world');
  });
});

describe('End-to-end SSRF protection on routes and favicon fetching', () => {
  test('rejects private IP and file:// default parameters with 400 without calling fetch', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true });
    await initializeFallbackImage(config);
    const app = createApp(config);

    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.resolve(new Response('secret', { status: 200 }));
    }) as unknown as typeof fetch;

    const targets = [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/secret',
      'http://[::1]:8080/secret',
      'file:///etc/passwd',
    ];

    for (const target of targets) {
      const res = await app.request(
        `http://localhost/93.184.216.34?default=${encodeURIComponent(target)}`
      );
      expect(res.status).toBe(400);
    }

    expect(fetchCalls).toBe(0);
  });

  test('blocks a default URL that redirects to a private IP and returns 400', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true });
    await initializeFallbackImage(config);
    const app = createApp(config);

    const fetchedUrls: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      fetchedUrls.push(url);
      if (url === 'https://93.184.216.34/redirect-default') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
          })
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const res = await app.request(
      `http://localhost/93.184.216.34?default=${encodeURIComponent('https://93.184.216.34/redirect-default')}`
    );

    expect(res.status).toBe(400);
    expect(fetchedUrls).not.toContain('http://169.254.169.254/latest/meta-data/');
  });

  test('does not echo non-image or non-SVG XML responses from custom default URLs', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true });
    await initializeFallbackImage(config);
    const app = createApp(config);

    const payloads = [
      { path: '/text', body: 'AWS_SECRET_ACCESS_KEY=supersecret', type: 'text/plain' },
      { path: '/json', body: '{"secret":"token"}', type: 'application/json' },
      {
        path: '/xml',
        body: '<?xml version="1.0"?><secret>token</secret>',
        type: 'application/xml',
      },
      {
        path: '/html-with-svg',
        body: '<!DOCTYPE html><html><body><svg></svg><p>token</p></body></html>',
        type: 'text/html',
      },
    ];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      const match = payloads.find((p) => url === `https://93.184.216.34${p.path}`);
      if (match) {
        return Promise.resolve(
          new Response(match.body, { status: 200, headers: { 'Content-Type': match.type } })
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    for (const payload of payloads) {
      const res = await app.request(
        `http://localhost/93.184.216.34?default=${encodeURIComponent(`https://93.184.216.34${payload.path}`)}`
      );
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).not.toContain('supersecret');
      expect(body).not.toContain('token');
    }
  });

  test('serves valid images from custom default URLs and rejects oversized ones', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true, MAX_IMAGE_SIZE: 1024 });
    await initializeFallbackImage(config);
    const app = createApp(config);

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://93.184.216.34/valid.svg') {
        return Promise.resolve(
          new Response(VALID_SVG, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
        );
      }
      if (url === 'https://93.184.216.34/huge.svg') {
        const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(2048)}</svg>`;
        return Promise.resolve(
          new Response(hugeSvg, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const okRes = await app.request(
      `http://localhost/93.184.216.34?default=${encodeURIComponent('https://93.184.216.34/valid.svg')}`
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toBe('image/svg+xml');

    const hugeRes = await app.request(
      `http://localhost/93.184.216.34?default=${encodeURIComponent('https://93.184.216.34/huge.svg')}`
    );
    expect(hugeRes.status).toBe(500);
  });

  test('fetchBestFavicon skips private IP link-tag URLs without calling fetch on them', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true });
    const fetchedUrls: string[] = [];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      fetchedUrls.push(url);
      if (url === 'https://93.184.216.34/favicon.svg') {
        return Promise.resolve(
          new Response(VALID_SVG, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
        );
      }
      return Promise.resolve(new Response(VALID_SVG, { status: 200 }));
    }) as typeof fetch;

    const result = await fetchBestFavicon(
      [
        { url: 'http://169.254.169.254/latest/meta-data/', source: 'link-tag', score: 200 },
        { url: 'http://127.0.0.1:8080/internal.svg', source: 'link-tag', score: 150 },
        { url: 'https://93.184.216.34/favicon.svg', source: 'fallback', score: 10 },
      ],
      config
    );

    expect(result?.url).toBe('https://93.184.216.34/favicon.svg');
    expect(fetchedUrls).toEqual(['https://93.184.216.34/favicon.svg']);
  });

  test('fetchBestFavicon cancels non-OK response bodies before trying the next candidate', async () => {
    const config = createTestConfig({ BLOCK_PRIVATE_IPS: true });
    let cancelled = false;

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === 'https://93.184.216.34/missing.png') {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return Promise.resolve(new Response(stream, { status: 404 }));
      }
      return Promise.resolve(
        new Response(VALID_SVG, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
      );
    }) as typeof fetch;

    const result = await fetchBestFavicon(
      [
        { url: 'https://93.184.216.34/missing.png', source: 'link-tag', score: 100 },
        { url: 'https://93.184.216.34/favicon.svg', source: 'fallback', score: 10 },
      ],
      config
    );

    expect(result?.url).toBe('https://93.184.216.34/favicon.svg');
    expect(cancelled).toBe(true);
  });
});

describe('Async DNS resolution, deduplication, and caching', () => {
  test('returns IPv4 records before IPv6 and clamps TTL', async () => {
    const resolver: AsyncDnsResolver = {
      resolve4: async () => [{ address: '93.184.216.34', ttl: 300 }],
      resolve6: async () => [{ address: '2606:2800:220:1:248:1893:25c8:1946', ttl: 120 }],
    };

    const result = await resolveHostRecords('dual.example', resolver);
    expect(result.addresses).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    expect(result.ttlMs).toBe(30_000);
  });

  test('supports IPv6-only hosts when A record lookup fails with ENODATA', async () => {
    const resolver: AsyncDnsResolver = {
      resolve4: async () => {
        throw Object.assign(new Error('no A records'), { code: 'ENODATA' });
      },
      resolve6: async () => [{ address: '2606:2800:220:1:248:1893:25c8:1946', ttl: 15 }],
    };

    const result = await resolveHostRecords('ipv6-only.example', resolver);
    expect(result.addresses).toEqual([
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    expect(result.ttlMs).toBe(15_000);
  });

  test('does not stall on blackholed AAAA lookups once IPv4 resolves', async () => {
    const resolver: AsyncDnsResolver = {
      resolve4: async () => [{ address: '93.184.216.34', ttl: 60 }],
      resolve6: () => new Promise(() => {}), // never settles
    };

    const start = Date.now();
    const result = await resolveHostRecords('slow-aaaa.example', resolver, 30);
    const elapsed = Date.now() - start;

    expect(result.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(elapsed).toBeLessThan(250);
  });

  test('deduplicates concurrent in-flight lookups and caches positive results', async () => {
    let resolve4Calls = 0;
    let resolve6Calls = 0;
    const resolver: AsyncDnsResolver = {
      resolve4: async () => {
        resolve4Calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return [{ address: '93.184.216.34', ttl: 60 }];
      },
      resolve6: async () => {
        resolve6Calls += 1;
        throw Object.assign(new Error('no AAAA'), { code: 'ENODATA' });
      },
    };

    const cachedLookup = createCachedDnsLookup(resolver, 50, new Map(), new Map());

    // 5 concurrent lookups share one underlying resolution
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => cachedLookup('shared.example'))
    );
    expect(resolve4Calls).toBe(1);
    expect(resolve6Calls).toBe(1);
    for (const addrs of concurrent) {
      expect(addrs).toEqual([{ address: '93.184.216.34', family: 4 }]);
    }

    // Subsequent lookup hits cache
    const cached = await cachedLookup('shared.example');
    expect(cached).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(resolve4Calls).toBe(1);
    expect(resolve6Calls).toBe(1);
  });

  test('negatively caches NXDOMAIN but retries transient ETIMEOUT failures', async () => {
    let nxCalls = 0;
    let timeoutCalls = 0;
    const resolver: AsyncDnsResolver = {
      resolve4: async (hostname) => {
        if (hostname === 'missing.example') {
          nxCalls += 1;
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        }
        timeoutCalls += 1;
        throw Object.assign(new Error('timed out'), { code: 'ETIMEOUT' });
      },
      resolve6: async (hostname) => {
        if (hostname === 'missing.example') {
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        }
        throw Object.assign(new Error('timed out'), { code: 'ETIMEOUT' });
      },
    };

    const cachedLookup = createCachedDnsLookup(resolver, 50, new Map(), new Map());

    await expect(cachedLookup('missing.example')).rejects.toThrow('Failed to resolve hostname');
    await expect(cachedLookup('missing.example')).rejects.toThrow('Failed to resolve hostname');
    expect(nxCalls).toBe(1);

    await expect(cachedLookup('flaky.example')).rejects.toThrow('Failed to resolve hostname');
    await expect(cachedLookup('flaky.example')).rejects.toThrow('Failed to resolve hostname');
    expect(timeoutCalls).toBe(2);
  });
});

describe('wrapNodeResponseStream error & abort safety', () => {
  test('propagates upstream reset on compressed responses without uncaught exceptions', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const res = new PassThrough();
      const headers = new Headers({ 'content-encoding': 'gzip', 'content-length': '999' });
      const webStream = wrapNodeResponseStream(res, 'gzip', headers);
      const response = new Response(webStream, { status: 200, headers });

      expect(headers.has('content-encoding')).toBe(false);
      expect(headers.has('content-length')).toBe(false);

      res.write(Buffer.from([0x1f, 0x8b, 0x08]));
      res.destroy(new Error('ECONNRESET'));

      await expect(response.arrayBuffer()).rejects.toThrow('ECONNRESET');
      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  test('does not crash on corrupt gzip or reset when response body is never consumed', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const res1 = new PassThrough();
      const webStream1 = wrapNodeResponseStream(res1, 'gzip', new Headers());
      const response1 = new Response(webStream1, { status: 404 });
      res1.end('<html>not valid gzip</html>');
      await new Promise((r) => setTimeout(r, 30));
      await response1.body?.cancel().catch(() => {});

      const res2 = new PassThrough();
      wrapNodeResponseStream(res2, 'gzip', new Headers());
      res2.write(Buffer.from([0x1f, 0x8b, 0x08]));
      res2.destroy(new Error('socket hang up'));
      await new Promise((r) => setTimeout(r, 30));

      expect(res1.destroyed).toBe(true);
      expect(res2.destroyed).toBe(true);
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  test('destroys underlying stream on AbortSignal and early cancellation while reading valid gzip', async () => {
    // Valid gzip round-trip
    const validRes = new PassThrough();
    const validStream = wrapNodeResponseStream(validRes, 'gzip', new Headers());
    validRes.end(zlib.gzipSync(Buffer.from('favicon-ok')));
    expect(await new Response(validStream).text()).toBe('favicon-ok');

    // Early cancel destroys upstream
    const cancelRes = new PassThrough();
    const cancelStream = wrapNodeResponseStream(cancelRes, 'gzip', new Headers());
    cancelRes.write(zlib.gzipSync(Buffer.alloc(1024, 65)));
    const reader = cancelStream.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 30));
    expect(cancelRes.destroyed).toBe(true);

    // AbortSignal preserves TimeoutError reason and destroys upstream
    const abortController = new AbortController();
    const slowRes = new PassThrough();
    let extraAbortCalled = false;
    const slowStream = wrapNodeResponseStream(slowRes, 'gzip', new Headers(), abortController.signal, () => {
      extraAbortCalled = true;
    });
    slowRes.write(Buffer.from([0x1f, 0x8b, 0x08]));
    setTimeout(() => abortController.abort(new DOMException('timed out', 'TimeoutError')), 20);

    await expect(new Response(slowStream).arrayBuffer()).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(slowRes.destroyed).toBe(true);
    expect(extraAbortCalled).toBe(true);
  });
});
