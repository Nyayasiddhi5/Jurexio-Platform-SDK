/**
 * Per-org AI rate limiter.
 *
 * `/api/jrx/*` uses this limiter after identity is known. A regression
 * either lets one tenant burn another org's budget or 429s lawful traffic
 * when the organisations table cannot be read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeMock = vi.fn();

vi.mock('../../src/db/index.js', () => ({
  db: {
    execute: (...args: unknown[]) => executeMock(...args),
  },
}));

const { orgRateLimiter } = await import('../../src/services/org-rate-limiter.js');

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
    setHeader(name: string, value: string | number) {
      this.headers[name] = String(value);
    },
  };
  return res;
}

describe('orgRateLimiter.check', () => {
  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockResolvedValue({ rows: [] });
  });

  it('falls back to 30 req/min when the org row has no numeric limit', async () => {
    const orgId = `org-default-${Date.now()}`;
    const result = await orgRateLimiter.check(orgId, 'user-1');
    expect(result).toMatchObject({ allowed: true, remaining: 29, limit: 30 });
  });

  it('uses the org-specific ai_rate_limit from the database', async () => {
    executeMock.mockResolvedValue({ rows: [{ ai_rate_limit: 2 }] });
    const orgId = `org-custom-${Date.now()}`;
    const first = await orgRateLimiter.check(orgId, 'user-1');
    const second = await orgRateLimiter.check(orgId, 'user-1');
    const third = await orgRateLimiter.check(orgId, 'user-1');
    expect(first).toMatchObject({ allowed: true, remaining: 1, limit: 2 });
    expect(second).toMatchObject({ allowed: true, remaining: 0, limit: 2 });
    expect(third).toMatchObject({ allowed: false, remaining: 0, limit: 2 });
  });

  it('falls back to 30 req/min when the database lookup throws', async () => {
    executeMock.mockRejectedValue(new Error('db unavailable'));
    const result = await orgRateLimiter.check(`org-db-fail-${Date.now()}`, 'user-1');
    expect(result.limit).toBe(30);
    expect(result.allowed).toBe(true);
  });

  it('tracks each org/user pair separately', async () => {
    executeMock.mockResolvedValue({ rows: [{ ai_rate_limit: 1 }] });
    const orgId = `org-pair-${Date.now()}`;
    expect((await orgRateLimiter.check(orgId, 'user-a')).allowed).toBe(true);
    expect((await orgRateLimiter.check(orgId, 'user-a')).allowed).toBe(false);
    expect((await orgRateLimiter.check(orgId, 'user-b')).allowed).toBe(true);
    expect((await orgRateLimiter.check(`${orgId}-other`, 'user-a')).allowed).toBe(true);
  });

  it('reloads the org limit after invalidateCache', async () => {
    const orgId = `org-cache-${Date.now()}`;
    executeMock.mockResolvedValue({ rows: [{ ai_rate_limit: 4 }] });
    expect((await orgRateLimiter.check(orgId, 'user-1')).limit).toBe(4);

    executeMock.mockResolvedValue({ rows: [{ ai_rate_limit: 9 }] });
    expect((await orgRateLimiter.check(orgId, 'user-2')).limit).toBe(4);

    orgRateLimiter.invalidateCache(orgId);
    expect((await orgRateLimiter.check(orgId, 'user-3')).limit).toBe(9);
  });
});

describe('orgRateLimiter.middleware', () => {
  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockResolvedValue({ rows: [{ ai_rate_limit: 1 }] });
  });

  it('returns 429 after the caller exceeds the org limit', async () => {
    const middleware = orgRateLimiter.middleware();
    const req = {
      user: { orgId: `org-mw-${Date.now()}`, userId: 'u-1' },
      headers: {},
    };
    const firstRes = mockRes();
    const firstNext = vi.fn();
    await middleware(req, firstRes, firstNext);
    expect(firstNext).toHaveBeenCalledOnce();
    expect(firstRes.headers['X-RateLimit-Limit']).toBe('1');

    const secondRes = mockRes();
    const secondNext = vi.fn();
    await middleware(req, secondRes, secondNext);
    expect(secondRes.statusCode).toBe(429);
    expect(secondRes.body).toMatchObject({ success: false });
    expect(secondNext).not.toHaveBeenCalled();
  });

  it('skips enforcement for caselaw-worker gateway requests', async () => {
    const middleware = orgRateLimiter.middleware();
    const req = {
      headers: {
        'x-jrx-platform': 'nys',
        'x-api-key': 'nyv_test_key_1234567890',
      },
    };
    const res = mockRes();
    const next = vi.fn();
    await middleware(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.headers['X-NSP-Unlimited']).toBe('1');
    expect(executeMock).not.toHaveBeenCalled();
  });
});
