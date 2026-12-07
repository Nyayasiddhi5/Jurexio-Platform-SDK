/**
 * HITL review queue authorization.
 *
 * GET /hitl/pending and POST /hitl/:id/decision used to trust any signed-in
 * caller. Omitting tenantId selected every pending review (including ai_output),
 * and the decision update matched on id alone, so one user could approve or
 * rewrite another tenant's high-risk legal output.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock('../../src/db/index.js', () => ({
  db: {
    execute: (...args: unknown[]) => executeMock(...args),
  },
}));

vi.mock('../../src/services/jrx-client.js', () => ({
  callJurexio: vi.fn(),
  callJurexioSimple: vi.fn(),
}));

import { resolveHitlAccess } from '../../src/services/jrx-hitl-access.js';
import { nvHITLService } from '../../src/services/jrx-orchestration-services.js';

function rendered(query: unknown): string {
  return JSON.stringify(query);
}

beforeEach(() => {
  executeMock.mockReset();
  executeMock.mockResolvedValue({ rows: [] });
});

describe('resolveHitlAccess', () => {
  it('denies a signed-in user who is not an org or platform reviewer', () => {
    expect(resolveHitlAccess({ role: 'user', organizationId: 7 })).toBeNull();
    expect(resolveHitlAccess({ role: 'sme', organizationId: 7 })).toBeNull();
    expect(resolveHitlAccess({ role: 'manager', organizationId: 7 })).toBeNull();
    expect(resolveHitlAccess({ role: 'analyst', organizationId: 7 })).toBeNull();
    expect(resolveHitlAccess({ role: 'service', organizationId: 1 })).toBeNull();
    expect(resolveHitlAccess(undefined)).toBeNull();
    expect(resolveHitlAccess({ organizationId: 7 })).toBeNull();
  });

  it('pins an org admin to their organization and rejects a different tenant', () => {
    expect(resolveHitlAccess({ role: 'org_admin', organizationId: 7 })).toEqual({
      kind: 'org',
      tenantId: '7',
    });
    expect(resolveHitlAccess({ role: 'org_admin', organizationId: ' org-7 ' })).toEqual({
      kind: 'org',
      tenantId: 'org-7',
    });
    expect(resolveHitlAccess({ role: 'org_admin', orgId: 'org-9' }, 'org-9')).toEqual({
      kind: 'org',
      tenantId: 'org-9',
    });
    expect(resolveHitlAccess({ role: 'org_admin', organizationId: 7 }, 'org-other')).toBeNull();
    expect(resolveHitlAccess({ role: 'org_admin', organizationId: 0 })).toBeNull();
    expect(resolveHitlAccess({ role: 'org_admin', organizationId: '  ' })).toBeNull();
  });

  it('lets platform operators read across tenants, optionally filtered', () => {
    expect(resolveHitlAccess({ role: 'super_admin', organizationId: 1 })).toEqual({
      kind: 'platform',
      tenantId: undefined,
    });
    expect(resolveHitlAccess({ role: 'admin', organizationId: 1 }, 'IN')).toEqual({
      kind: 'platform',
      tenantId: 'IN',
    });
    expect(resolveHitlAccess({ role: 'compliance_officer' }, ' US ')).toEqual({
      kind: 'platform',
      tenantId: 'US',
    });
    expect(resolveHitlAccess({ role: 'platform_admin', organizationId: 3 })).toEqual({
      kind: 'platform',
      tenantId: undefined,
    });
    expect(resolveHitlAccess({ role: 'CAM_Reviewer' })).toEqual({
      kind: 'platform',
      tenantId: undefined,
    });
  });
});

describe('NvHITLService review scope', () => {
  const reviewId = '11111111-1111-4111-8111-111111111111';

  it('does not update or return a review outside the caller tenant', async () => {
    const result = await nvHITLService.submitDecision(
      reviewId,
      'approved',
      '42',
      'looks sound',
      undefined,
      'org-7',
    );

    expect(result).toBeNull();
    expect(executeMock).toHaveBeenCalledTimes(1);
    const sqlText = rendered(executeMock.mock.calls[0][0]);
    expect(sqlText).toContain('UPDATE nv_schema.hitl_reviews');
    expect(sqlText).toContain('tenant_id =');
    expect(sqlText).toContain('org-7');
    expect(sqlText).toContain(reviewId);
    expect(sqlText).not.toContain('IS NULL');
  });

  it('keeps an unscoped decision available for a platform operator and stores the note', async () => {
    executeMock.mockResolvedValueOnce({ rows: [{ id: reviewId, tenant_id: 'org-7' }] });

    const result = await nvHITLService.submitDecision(
      reviewId,
      'rejected',
      '1',
      'citation gap',
    );

    expect(result).toMatchObject({ id: reviewId, tenant_id: 'org-7' });
    const sqlText = rendered(executeMock.mock.calls[0][0]);
    expect(sqlText).toContain('WHERE id =');
    expect(sqlText).not.toContain('tenant_id =');
    expect(sqlText).toContain('citation gap');
  });

  it('reads one review only inside the supplied tenant', async () => {
    await nvHITLService.getReviewById(reviewId, 'org-7');

    const sqlText = rendered(executeMock.mock.calls[0][0]);
    expect(sqlText).toContain('SELECT * FROM nv_schema.hitl_reviews');
    expect(sqlText).toContain('tenant_id =');
    expect(sqlText).toContain('org-7');
    expect(sqlText).toContain(reviewId);
  });
});
