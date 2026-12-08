/**
 * Unit tests for domain mapping utilities
 */

import { describe, test, expect } from 'bun:test';
import { resolveDomainMapping } from '../../src/lib/domain-mappings';

describe('Domain Mappings', () => {
  test('should map LinkedIn Android package name to linkedin.com', () => {
    expect(resolveDomainMapping('com.linkedin.android')).toBe('linkedin.com');
  });

  test('should resolve known app identifiers to their canonical domains', () => {
    expect(resolveDomainMapping('com.google.android.googlequicksearchbox')).toBe('google.com');
    expect(resolveDomainMapping('com.google.android.gm')).toBe('gmail.com');
    expect(resolveDomainMapping('com.pinterest')).toBe('pinterest.com');
    expect(resolveDomainMapping('snapchat')).toBe('snapchat.com');
  });

  test('should trim surrounding whitespace when resolving mappings', () => {
    expect(resolveDomainMapping('  com.linkedin.android  ')).toBe('linkedin.com');
  });

  test('should return unmapped domains unchanged', () => {
    expect(resolveDomainMapping('example.com')).toBe('example.com');
  });
});
