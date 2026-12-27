/**
 * Org RLS match and identifier guards.
 *
 * requireOrgMatch is the last application check before a handler reads
 * another org's rows. withTenantTx interpolates org_id into SET LOCAL, so
 * an identifier that fails the charset guard must never reach SQL.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import {
  requireOrgMatch,
  withSdkTenantTx,
  withTenantTx,
} from '../../src/middleware/jrx-org-rls-middleware.js';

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

describe('requireOrgMatch', () => {
  it('passes through when the route does not name an org', () => {
    const req = { params: {}, body: {}, orgId: '7', isSuperAdmin: false } as unknown as Request;
    const res = mkRes();
    const next = vi.fn();

    requireOrgMatch()(req, res, next as unknown as NextFunction);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('allows a caller whose bound org matches the requested org', () => {
    const req = {
      params: { orgId: '7' },
      body: {},
      orgId: '7',
      isSuperAdmin: false,
    } as unknown as Request;
    const next = vi.fn();

    requireOrgMatch()(req, mkRes(), next as unknown as NextFunction);

    expect(next).toHaveBeenCalledOnce();
  });

  it('lets super_admin cross org boundaries', () => {
    const req = {
      params: { orgId: '99' },
      body: {},
      orgId: '7',
      isSuperAdmin: true,
    } as unknown as Request;
    const next = vi.fn();

    requireOrgMatch()(req, mkRes(), next as unknown as NextFunction);

    expect(next).toHaveBeenCalledOnce();
  });

  it('returns 403 when a non-super-admin requests another org', () => {
    const req = {
      params: {},
      body: { orgId: '99' },
      orgId: '7',
      isSuperAdmin: false,
    } as unknown as Request;
    const res = mkRes();
    const next = vi.fn();

    requireOrgMatch()(req, res, next as unknown as NextFunction);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'ORG_ISOLATION_VIOLATION' });
  });
});

describe('withTenantTx / withSdkTenantTx identifier guards', () => {
  it('rejects an org_id that is not in the safe charset before opening a transaction', async () => {
    await expect(withTenantTx("7'; DROP TABLE users;--", async () => 1)).rejects.toThrow(
      /illegal org_id/,
    );
    await expect(withTenantTx('org id', async () => 1)).rejects.toThrow(/illegal org_id/);
    await expect(withTenantTx('', async () => 1)).rejects.toThrow(/illegal org_id/);
  });

  it('rejects non-numeric platform or customer org ids before SET LOCAL', async () => {
    await expect(withSdkTenantTx('1;drop', 2, async () => 1)).rejects.toThrow(
      /illegal platform_id/,
    );
    await expect(withSdkTenantTx(1, '2 or 1=1', async () => 1)).rejects.toThrow(
      /illegal customer_org_id/,
    );
  });
});
