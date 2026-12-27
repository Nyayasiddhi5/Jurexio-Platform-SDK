/**
 * Console JWT → sdkContext bridge.
 *
 * SDK-shaped handlers read organizationId / customerOrgId from sdkContext.
 * The bridge must not overwrite an existing SDK identity, must copy the
 * Console org, and must fail soft if customer-org resolution throws.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const { resolveCustomerOrg } = vi.hoisted(() => ({
  resolveCustomerOrg: vi.fn(),
}));

vi.mock('../../src/services/jrx-customer-org-service.js', () => ({
  resolveCustomerOrg,
}));

const { bridgeJwtOrgToSdkContext } = await import(
  '../../src/middleware/jrx-jwt-org-bridge.js'
);

function mkReq(over: Record<string, unknown> = {}): Request {
  return {
    headers: {},
    ...over,
  } as unknown as Request;
}

async function run(req: Request) {
  const next = vi.fn();
  await bridgeJwtOrgToSdkContext(req, {} as Response, next as unknown as NextFunction);
  return next;
}

beforeEach(() => {
  resolveCustomerOrg.mockReset();
  resolveCustomerOrg.mockResolvedValue({
    customerOrgId: 77,
    externalRef: 'sharma',
    isSynthetic: false,
  });
});

describe('bridgeJwtOrgToSdkContext', () => {
  it('does nothing when sdkContext is already present', async () => {
    const req = mkReq({
      user: { organizationId: 5 },
      sdkContext: { organizationId: 99, source: 'sdk-key' },
    });

    const next = await run(req);

    expect(resolveCustomerOrg).not.toHaveBeenCalled();
    expect((req as any).sdkContext).toEqual({ organizationId: 99, source: 'sdk-key' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('does nothing when the JWT has no organisation claim', async () => {
    const req = mkReq({ user: { id: 'u1', role: 'analyst' } });

    const next = await run(req);

    expect((req as any).sdkContext).toBeUndefined();
    expect(resolveCustomerOrg).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('copies the Console org into sdkContext and attaches the resolved customer org', async () => {
    const req = mkReq({
      user: { organizationId: 12 },
      headers: {
        'x-customer-org-name': '  Sharma & Co  ',
        'x-customer-user-id': ' lawyer-1 ',
        'x-customer-user-email': ' a@example.test ',
      },
    });

    await run(req);

    expect(resolveCustomerOrg).toHaveBeenCalledWith(12, req);
    expect((req as any).sdkContext).toMatchObject({
      organizationId: 12,
      platformId: 12,
      platformOrgId: 12,
      platform: 'console',
      source: 'jwt-bridge',
      customerOrgId: 77,
      customerOrgExternalRef: 'sharma',
      customerOrgIsSynthetic: false,
      customerOrgName: 'Sharma & Co',
      customerUserId: 'lawyer-1',
      customerUserEmail: 'a@example.test',
    });
  });

  it('accepts orgId when organizationId is absent', async () => {
    const req = mkReq({ user: { orgId: '8' } });

    await run(req);

    expect(resolveCustomerOrg).toHaveBeenCalledWith(8, req);
    expect((req as any).sdkContext.organizationId).toBe(8);
  });

  it('still builds sdkContext when customer-org resolution throws', async () => {
    resolveCustomerOrg.mockRejectedValue(new Error('lookup failed'));
    const req = mkReq({ user: { organizationId: 12 } });

    const next = await run(req);

    expect((req as any).sdkContext).toMatchObject({
      organizationId: 12,
      source: 'jwt-bridge',
      customerOrgId: undefined,
    });
    expect(next).toHaveBeenCalledOnce();
  });
});
