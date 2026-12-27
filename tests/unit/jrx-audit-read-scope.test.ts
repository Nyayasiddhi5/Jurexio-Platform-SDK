/**
 * Audit-chain read tenancy (NV-AUDIT-TENANT-SCOPE-001).
 *
 * Only super_admin may request another org or the all-orgs rollup.
 * Every other role is forced onto its own org; a missing org claim or a
 * mismatched ?orgId= is a 403, never a silent widen.
 */
import { describe, expect, it } from 'vitest';
import { resolveAuditReadScope } from '../../src/services/jrx-audit-chain-read.js';

describe('resolveAuditReadScope', () => {
  it('lets super_admin target an explicit org', () => {
    expect(resolveAuditReadScope({ role: 'super_admin' }, '42')).toEqual({
      ok: true,
      effectiveOrg: '42',
      allOrgs: false,
    });
  });

  it('lets super_admin request the all-orgs rollup when no org is asked for', () => {
    expect(resolveAuditReadScope({ role: 'super_admin' }, null)).toEqual({
      ok: true,
      effectiveOrg: null,
      allOrgs: true,
    });
  });

  it.each(['admin', 'platform_admin', 'org_admin', 'analyst', 'guest'])(
    'hard-scopes %s to the caller org and ignores a matching request',
    (role) => {
      expect(
        resolveAuditReadScope({ role, organizationId: 7 }, '7'),
      ).toEqual({
        ok: true,
        effectiveOrg: '7',
        allOrgs: false,
      });
    },
  );

  it('denies a non-super-admin who asks for another org', () => {
    expect(
      resolveAuditReadScope({ role: 'admin', organizationId: '7' }, '8'),
    ).toEqual({
      ok: false,
      status: 403,
      error: 'Cross-tenant audit chain reads are not permitted.',
    });
  });

  it('denies a session with no org claim', () => {
    expect(resolveAuditReadScope({ role: 'org_admin' }, '7')).toEqual({
      ok: false,
      status: 403,
      error: 'Audit chain requires an org-scoped session.',
    });
    expect(resolveAuditReadScope(null)).toEqual({
      ok: false,
      status: 403,
      error: 'Audit chain requires an org-scoped session.',
    });
  });

  it('reads the caller org from orgId / tenantId / org_id aliases', () => {
    expect(resolveAuditReadScope({ role: 'analyst', orgId: ' 11 ' })).toMatchObject({
      ok: true,
      effectiveOrg: '11',
    });
    expect(resolveAuditReadScope({ role: 'analyst', tenantId: 12 })).toMatchObject({
      ok: true,
      effectiveOrg: '12',
    });
    expect(resolveAuditReadScope({ role: 'analyst', org_id: '13' })).toMatchObject({
      ok: true,
      effectiveOrg: '13',
    });
  });

  it('treats a blank requested org as unspecified and keeps the caller org', () => {
    expect(
      resolveAuditReadScope({ role: 'analyst', organizationId: '5' }, '   '),
    ).toEqual({
      ok: true,
      effectiveOrg: '5',
      allOrgs: false,
    });
  });
});
