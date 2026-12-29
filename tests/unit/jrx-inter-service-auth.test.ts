/**
 * Inter-service API-key authentication.
 *
 * East-west callers are admitted only after the hashed key is active,
 * unrevoked, unexpired, and bound to an active application. Missing,
 * inactive, revoked, or expired keys must fail closed.
 *
 * The middleware currently reads `X-JRX-API-Key`. These tests assert that
 * implemented header, not the older `X-NV-API-Key` comment text.
 */
import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const selectResults: unknown[][] = [];

vi.mock('../../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => selectResults.shift() ?? []),
        })),
      })),
    })),
  },
}));

const {
  generateServiceApiKey,
  requirePermission,
  validateServiceApiKey,
} = await import('../../src/middleware/jrx-inter-service-auth.js');

function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function mockReq(headers: Record<string, unknown> = {}): Request {
  return { headers } as unknown as Request;
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name] = String(value);
    },
  };
  return res as typeof res & Response;
}

function activeKey(overrides: Record<string, unknown> = {}) {
  return {
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    applicationId: 11,
    scopes: ['embed:write'],
    rateLimitOverride: null,
    ...overrides,
  };
}

function activeApp(overrides: Record<string, unknown> = {}) {
  return {
    id: 11,
    status: 'active',
    clientId: `plat-${Math.random().toString(16).slice(2)}`,
    appName: 'SDK Automation',
    ...overrides,
  };
}

describe('generateServiceApiKey', () => {
  it('returns a prefixed key whose SHA-256 hash matches keyHash', () => {
    const generated = generateServiceApiKey('NSP-Core!');
    expect(generated.apiKey.startsWith('nsp_')).toBe(true);
    expect(generated.keyPrefix).toBe(generated.apiKey.slice(0, 4));
    expect(generated.keyHash).toBe(hashApiKey(generated.apiKey));
  });
});

describe('validateServiceApiKey', () => {
  beforeEach(() => {
    selectResults.length = 0;
  });

  it('rejects a missing or blank X-JRX-API-Key with 401', async () => {
    const next = vi.fn() as unknown as NextFunction;
    const missing = mockRes();
    await validateServiceApiKey(mockReq(), missing, next);
    expect(missing.statusCode).toBe(401);
    expect(missing.body).toMatchObject({ error: { code: 'API_KEY_MISSING' } });

    const blank = mockRes();
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': '   ' }), blank, next);
    expect(blank.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects an unknown key with 403', async () => {
    selectResults.push([]);
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(
      mockReq({ 'x-jrx-api-key': 'unknown-inter-service-key' }),
      res,
      next,
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'API_KEY_INVALID' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects inactive, revoked, and expired keys', async () => {
    const next = vi.fn() as unknown as NextFunction;

    selectResults.push([activeKey({ isActive: false })]);
    const inactive = mockRes();
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': 'inactive-key' }), inactive, next);
    expect(inactive.body).toMatchObject({ error: { code: 'API_KEY_INACTIVE' } });

    selectResults.push([activeKey({ revokedAt: new Date('2020-01-01T00:00:00Z') })]);
    const revoked = mockRes();
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': 'revoked-key' }), revoked, next);
    expect(revoked.body).toMatchObject({ error: { code: 'API_KEY_REVOKED' } });

    selectResults.push([activeKey({ expiresAt: new Date('2020-01-01T00:00:00Z') })]);
    const expired = mockRes();
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': 'expired-key' }), expired, next);
    expect(expired.body).toMatchObject({ error: { code: 'API_KEY_EXPIRED' } });

    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a key whose application is missing or inactive', async () => {
    selectResults.push([activeKey()], [{ id: 11, status: 'disabled', clientId: 'x', appName: 'SDK Automation' }]);
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': 'orphan-app-key' }), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'APPLICATION_INACTIVE' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('attaches service identity and reuses the cache on a later request', async () => {
    const apiKey = `cache-hit-${Date.now()}`;
    const app = activeApp({ clientId: `cache-plat-${Date.now()}` });
    selectResults.push([activeKey()], [app]);

    const req = mockReq({ 'x-jrx-api-key': apiKey });
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(req.serviceIdentity).toEqual({
      platformId: app.clientId,
      platformName: 'SDK Automation',
      tier: 'premium',
      permissions: ['embed:write'],
    });
    expect(res.headers['X-RateLimit-Limit']).toBe('1500');

    selectResults.push([]);
    const cachedReq = mockReq({ 'x-jrx-api-key': apiKey });
    const cachedRes = mockRes();
    const cachedNext = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(cachedReq, cachedRes, cachedNext);
    expect(cachedNext).toHaveBeenCalledOnce();
    expect(cachedReq.serviceIdentity?.platformId).toBe(app.clientId);
    expect(selectResults).toEqual([[]]);
  });

  it('returns 429 when an uncached lookup exhausts rateLimitOverride for the platform', async () => {
    const stamp = Date.now();
    const app = activeApp({ clientId: `rate-plat-${stamp}` });
    const firstKey = `rate-a-${stamp}`;
    const secondKey = `rate-b-${stamp}`;

    selectResults.push([activeKey({ rateLimitOverride: 1 })], [app]);
    const firstRes = mockRes();
    const firstNext = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': firstKey }), firstRes, firstNext);
    expect(firstNext).toHaveBeenCalledOnce();
    expect(firstRes.headers['X-RateLimit-Limit']).toBe('1');

    selectResults.push([activeKey({ rateLimitOverride: 1 })], [app]);
    const secondRes = mockRes();
    const secondNext = vi.fn() as unknown as NextFunction;
    await validateServiceApiKey(mockReq({ 'x-jrx-api-key': secondKey }), secondRes, secondNext);
    expect(secondRes.statusCode).toBe(429);
    expect(secondRes.body).toMatchObject({ error: { code: 'RATE_LIMIT_EXCEEDED' } });
    expect(secondNext).not.toHaveBeenCalled();
  });
});

describe('requirePermission', () => {
  it('returns 401 when no service identity is attached', () => {
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    requirePermission('embed:write')(mockReq(), res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 403 when a required permission is missing', () => {
    const req = mockReq();
    req.serviceIdentity = {
      platformId: 'p1',
      platformName: 'SDK Automation',
      tier: 'premium',
      permissions: ['embed:read'],
    };
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    requirePermission('embed:write')(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'INSUFFICIENT_PERMISSIONS' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('calls next when every required permission is present', () => {
    const req = mockReq();
    req.serviceIdentity = {
      platformId: 'p1',
      platformName: 'SDK Automation',
      tier: 'premium',
      permissions: ['embed:read', 'embed:write'],
    };
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    requirePermission('embed:read', 'embed:write')(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });
});
