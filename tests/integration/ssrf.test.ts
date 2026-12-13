/**
 * SSRF integration tests
 * Verifies DNS-pinned socket transport (Host header, TLS SNI, compression)
 * and live public HTTPS fetching with BLOCK_PRIVATE_IPS enabled.
 */

import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../../src/lib/config';
import { pinnedNodeFetch, safeFetch } from '../../src/lib/ssrf';

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle r="10"/></svg>';

describe('SSRF DNS-pinned transport', () => {
  test('pinnedNodeFetch connects to the pinned IP while preserving the original Host header', async () => {
    let seenHost: string | null = null;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        seenHost = req.headers.get('host');
        return new Response(VALID_SVG, {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      },
    });

    try {
      const targetUrl = new URL(`http://rebinding-test.invalid:${server.port}/icon.svg`);
      const response = await pinnedNodeFetch(targetUrl, [{ address: '127.0.0.1', family: 4 }], {
        headers: { 'User-Agent': 'FaviconAPI/Test' },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(VALID_SVG);
      expect(seenHost as string | null).toBe(`rebinding-test.invalid:${server.port}`);
    } finally {
      server.stop();
    }
  });

  test('safeFetch fetches public HTTPS endpoints with BLOCK_PRIVATE_IPS=true and DNS pinning', async () => {
    const config = {
      ...loadConfig(),
      BLOCK_PRIVATE_IPS: true,
    };

    const { response, finalUrl } = await safeFetch('https://github.com/robots.txt', config, {
      headers: { 'User-Agent': config.USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });

    expect(response.status).toBe(200);
    expect(finalUrl).toStartWith('https://github.com');
    const body = await response.text();
    expect(body.length).toBeGreaterThan(0);
  });
});
