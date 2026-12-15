/**
 * SSRF integration tests
 * Verifies live public HTTPS fetching with BLOCK_PRIVATE_IPS enabled.
 */

import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../../src/lib/config';
import { safeFetch } from '../../src/lib/ssrf';

describe('SSRF safeFetch integration', () => {
  test('safeFetch fetches public HTTPS endpoints with BLOCK_PRIVATE_IPS=true', async () => {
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
