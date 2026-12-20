/**
 * NV-AUTH-HEADER-001 — extractSdkApiKey is the only SDK-key lookup.
 * Query-string keys must never authenticate, X-API-Key wins over Bearer,
 * and blank credentials are treated as missing.
 */
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { extractSdkApiKey } from '../../src/middleware/jrx-sdk-auth-header.js';

function req(headers: Record<string, unknown>, query: Record<string, unknown> = {}): Request {
  return { headers, query } as unknown as Request;
}

describe('extractSdkApiKey (NV-AUTH-HEADER-001)', () => {
  it('reads and trims X-API-Key', () => {
    expect(extractSdkApiKey(req({ 'x-api-key': '  nyv_key_abc  ' }))).toBe('nyv_key_abc');
  });

  it('falls back to Authorization Bearer when X-API-Key is absent', () => {
    expect(extractSdkApiKey(req({ authorization: 'Bearer nyv_sk_xyz' }))).toBe('nyv_sk_xyz');
    expect(extractSdkApiKey(req({ authorization: 'bearer nyv_sk_xyz' }))).toBe('nyv_sk_xyz');
  });

  it('prefers X-API-Key over a Bearer credential', () => {
    expect(
      extractSdkApiKey(req({
        'x-api-key': 'nyv_key_header',
        authorization: 'Bearer nyv_key_bearer',
      })),
    ).toBe('nyv_key_header');
  });

  it('returns null for missing, blank, or non-string credentials', () => {
    expect(extractSdkApiKey(req({}))).toBeNull();
    expect(extractSdkApiKey(req({ 'x-api-key': '   ' }))).toBeNull();
    expect(extractSdkApiKey(req({ 'x-api-key': ['nyv_key_abc'] }))).toBeNull();
    expect(extractSdkApiKey(req({ authorization: 'Bearer' }))).toBeNull();
    expect(extractSdkApiKey(req({ authorization: 'Basic nyv_key_abc' }))).toBeNull();
    expect(extractSdkApiKey(req({ authorization: 'Bearer nyv_key_abc extra' }))).toBeNull();
  });

  it('never accepts an SDK key from the query string', () => {
    expect(
      extractSdkApiKey(req({}, { api_key: 'nyv_key_leaked', 'x-api-key': 'nyv_key_leaked' })),
    ).toBeNull();
  });
});
