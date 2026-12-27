/**
 * Document share-grant middleware.
 *
 * Owner is resolved from the ingest table, not from a client hint. Strict
 * mode must 403 a denied grant; missing caller org is 401; unknown docs
 * are 404 unless the route opts into allowMissingDoc.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

process.env.JRX_DOC_ACCESS_MODE = 'strict';
process.env.LOG_LEVEL = 'fatal';

const { assertReadAccess, DocAccessDeniedError } = vi.hoisted(() => {
  class DocAccessDeniedError extends Error {
    readonly code = 'DOC_ACCESS_DENIED';
    readonly reason: string;
    constructor(reason: string) {
      super(`denied: ${reason}`);
      this.name = 'DocAccessDeniedError';
      this.reason = reason;
    }
  }
  return {
    DocAccessDeniedError,
    assertReadAccess: vi.fn(),
  };
});

vi.mock('../../src/services/jrx-doc-sharing-service.js', () => ({
  assertReadAccess,
  DocAccessDeniedError,
}));

const { db } = await import('../../src/db/index.js');
const { nvDocAccessGuard } = await import('../../src/middleware/jrx-doc-access-guard.js');

function mkRes() {
  const res: Partial<Response> & { statusCode?: number; body?: unknown } = {};
  res.status = vi.fn().mockImplementation((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn().mockImplementation((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res as Response & { statusCode?: number; body?: unknown };
}

async function run(
  reqOver: Record<string, unknown>,
  opts?: { paramName?: string; allowMissingDoc?: boolean },
) {
  const req = {
    params: { docId: 'doc-1' },
    ...reqOver,
  } as unknown as Request;
  const res = mkRes();
  const next = vi.fn();
  await nvDocAccessGuard(opts)(req, res, next as unknown as NextFunction);
  return { req, res, next };
}

beforeEach(() => {
  assertReadAccess.mockReset();
  vi.mocked(db.execute).mockReset();
  vi.mocked(db.execute).mockResolvedValue({
    rows: [{ org_id: 'owner-org', platform: 'nsp' }],
  } as never);
  assertReadAccess.mockResolvedValue({ reason: 'owner', grantId: null });
});

afterEach(() => {
  vi.mocked(db.execute).mockReset();
});

describe('nvDocAccessGuard (strict)', () => {
  it('returns 400 when the route parameter is missing', async () => {
    const { res, next } = await run({ params: {}, user: { orgId: 'caller' } });

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'DOC_ID_MISSING' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 401 when neither JWT nor SDK context names a caller org', async () => {
    const { res, next } = await run({ user: {}, sdkContext: {} });

    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: { code: 'CALLER_UNIDENTIFIED' } });
    expect(db.execute).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 404 when the ingest table has no owner row', async () => {
    vi.mocked(db.execute).mockResolvedValue({ rows: [] } as never);

    const { res, next } = await run({ user: { orgId: 'caller', platform: 'NSP' } });

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ error: { code: 'DOC_NOT_FOUND' } });
    expect(assertReadAccess).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('continues when allowMissingDoc is set and the document is unknown', async () => {
    vi.mocked(db.execute).mockResolvedValue({ rows: [] } as never);

    const { next } = await run(
      { user: { organizationId: 'caller' } },
      { allowMissingDoc: true },
    );

    expect(next).toHaveBeenCalledOnce();
    expect(assertReadAccess).not.toHaveBeenCalled();
  });

  it('attaches docAccess and continues when the grant check allows the read', async () => {
    const { req, next } = await run({
      user: { org_id: 'caller', platform: 'NSP' },
    });

    expect(assertReadAccess).toHaveBeenCalledWith(
      'doc-1',
      'caller',
      'nsp',
      { ownerOrgId: 'owner-org', ownerPlatformCode: 'nsp' },
    );
    expect((req as any).docAccess).toMatchObject({
      ownerOrgId: 'owner-org',
      ownerPlatform: 'nsp',
      reason: 'owner',
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it('returns 403 in strict mode when assertReadAccess denies the grant', async () => {
    assertReadAccess.mockRejectedValue(new DocAccessDeniedError('no_grant'));

    const { res, next } = await run({
      sdkContext: { organizationId: 'caller', appType: 'NSP' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({
      error: { code: 'DOC_ACCESS_DENIED', reason: 'no_grant' },
    });
    expect(next).not.toHaveBeenCalled();
  });
});
