/**
 * Customer-org RBAC — application-tier tenant scoping.
 *
 * These helpers decide which (platform_id, customer_org_id) rows a caller
 * may read or write. A regression here leaks another tenant's data even
 * when Postgres RLS is misconfigured.
 *
 * The `admin` → `super_admin` mapping in classifyLayer is intentionally
 * not asserted: that widening is a privilege decision, not a contract
 * this suite should freeze.
 */
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { sql } from 'drizzle-orm';
import {
  RbacAccessError,
  assertCanAccessCustomerOrg,
  classifyLayer,
  customerOrgScopeSql,
  getRbacIdentityFromRequest,
  renderAuditIdentity,
  scopeForIdentity,
} from '../../src/services/rbac/jrx-customer-org-rbac.js';

describe('classifyLayer', () => {
  it('maps super_admin to the unscoped layer', () => {
    expect(classifyLayer({ role: 'super_admin' })).toBe('super_admin');
    expect(classifyLayer({ role: 'SUPER_ADMIN' })).toBe('super_admin');
  });

  it('maps platform_admin, org_admin, and SDK-only keys to platform_admin', () => {
    expect(classifyLayer({ role: 'platform_admin' })).toBe('platform_admin');
    expect(classifyLayer({ role: 'org_admin' })).toBe('platform_admin');
    expect(classifyLayer({ role: 'sdk', isSdkOnly: true })).toBe('platform_admin');
  });

  it('maps an admin flag without a platform role to customer_org_admin', () => {
    expect(classifyLayer({ role: 'analyst', isAdmin: true })).toBe('customer_org_admin');
  });

  it('defaults ordinary callers to customer_user', () => {
    expect(classifyLayer({ role: 'analyst' })).toBe('customer_user');
    expect(classifyLayer({})).toBe('customer_user');
  });
});

describe('scopeForIdentity', () => {
  it('leaves super_admin unscoped', () => {
    expect(scopeForIdentity({ role: 'super_admin', platformId: 9 })).toEqual({
      layer: 'super_admin',
      fragment: 'TRUE',
      params: [],
      reason: 'super_admin: no scope',
    });
  });

  it('scopes platform_admin to platform_id and fails closed without one', () => {
    expect(scopeForIdentity({ role: 'platform_admin', platformId: 12 })).toMatchObject({
      layer: 'platform_admin',
      fragment: 'platform_id = $1',
      params: [12],
    });
    expect(scopeForIdentity({ role: 'platform_admin' })).toMatchObject({
      fragment: 'FALSE',
      params: [],
      reason: 'platform_admin without platformId — fail closed',
    });
  });

  it('scopes customer layers to the tenant pair and fails closed when either id is missing', () => {
    expect(
      scopeForIdentity({ role: 'analyst', platformId: 3, customerOrgId: 44 }),
    ).toMatchObject({
      layer: 'customer_user',
      fragment: 'platform_id = $1 AND customer_org_id = $2',
      params: [3, 44],
    });
    expect(scopeForIdentity({ role: 'analyst', platformId: 3 })).toMatchObject({
      fragment: 'FALSE',
      params: [],
    });
    expect(scopeForIdentity({ role: 'analyst', customerOrgId: 44 })).toMatchObject({
      fragment: 'FALSE',
      params: [],
    });
  });
});

describe('assertCanAccessCustomerOrg', () => {
  it('lets super_admin reach any tenant pair', () => {
    expect(() =>
      assertCanAccessCustomerOrg({ role: 'super_admin' }, 99, 100),
    ).not.toThrow();
  });

  it('lets platform_admin reach any customer org on the same platform', () => {
    expect(() =>
      assertCanAccessCustomerOrg(
        { role: 'platform_admin', platformId: 7, customerOrgId: 1 },
        7,
        999,
      ),
    ).not.toThrow();
  });

  it('rejects cross-platform access for platform_admin and customer callers', () => {
    expect(() =>
      assertCanAccessCustomerOrg({ role: 'platform_admin', platformId: 7 }, 8, 1),
    ).toThrow(RbacAccessError);
    expect(() =>
      assertCanAccessCustomerOrg(
        { role: 'analyst', platformId: 7, customerOrgId: 1 },
        8,
        1,
      ),
    ).toThrow(/cross-platform access denied/);
  });

  it('rejects a customer caller targeting another customer org on the same platform', () => {
    expect(() =>
      assertCanAccessCustomerOrg(
        { role: 'analyst', platformId: 7, customerOrgId: 1 },
        7,
        2,
      ),
    ).toThrow(/cross-customer-org access denied/);
  });
});

describe('getRbacIdentityFromRequest', () => {
  it('prefers sdkContext platform ids over JWT org ids', () => {
    const req = {
      user: { id: 'u1', role: 'analyst', organizationId: 50 },
      sdkContext: { platformId: 11, customerOrgId: 22 },
    } as unknown as Request;

    expect(getRbacIdentityFromRequest(req)).toMatchObject({
      role: 'analyst',
      platformId: 11,
      customerOrgId: 22,
      isSdkOnly: false,
    });
  });

  it('marks an SDK key with no human identity as SDK-only', () => {
    const req = {
      sdkContext: { applicationId: 15, customerOrgId: 3 },
    } as unknown as Request;

    expect(getRbacIdentityFromRequest(req)).toMatchObject({
      role: 'sdk',
      platformId: 15,
      customerOrgId: 3,
      isSdkOnly: true,
    });
  });

  it('ignores non-positive or non-numeric tenant ids', () => {
    const req = {
      user: { role: 'analyst', organizationId: 0, orgId: 'nope' },
      sdkContext: { platformId: -4, customerOrgId: '' },
    } as unknown as Request;

    expect(getRbacIdentityFromRequest(req)).toMatchObject({
      platformId: null,
      customerOrgId: null,
    });
  });
});

describe('customerOrgScopeSql', () => {
  const cols = {
    platformCol: sql`application_id`,
    customerCol: sql`customer_org_id`,
  };

  it('adds no extra filter for super_admin', () => {
    const fragment = customerOrgScopeSql({ role: 'super_admin' }, cols);
    expect(fragment).toEqual({ strings: [''], values: [] });
  });

  it('fails closed when a scoped caller has no platform id', () => {
    const fragment = customerOrgScopeSql({ role: 'platform_admin' }, cols) as {
      strings: string[];
    };
    expect(fragment.strings.join('')).toContain('AND 1 = 0');
  });

  it('fails closed when a customer caller has no customer org id', () => {
    const fragment = customerOrgScopeSql(
      { role: 'analyst', platformId: 4 },
      cols,
    ) as { strings: string[] };
    expect(fragment.strings.join('')).toContain('AND 1 = 0');
  });
});

describe('renderAuditIdentity', () => {
  it('renders placeholders when names are missing', () => {
    expect(renderAuditIdentity({})).toBe('platform=?');
  });

  it('includes customer org and user when present', () => {
    expect(
      renderAuditIdentity({
        platformName: 'NSP',
        customerOrgName: 'Sharma',
        customerUserEmail: 'a@example.test',
      }),
    ).toBe('platform=NSP customer_org=Sharma user=a@example.test');
  });
});
