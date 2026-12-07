import { roleSatisfies } from '../middleware/jrx-auth.js';

/**
 * Who may read or decide a human-review row.
 *
 * Platform operators keep the command-centre view (optional tenant filter).
 * An org admin is limited to their own organization. Everyone else is denied:
 * a normal signed-in user must not list or approve another tenant's reviews.
 */
const PLATFORM_ROLES = new Set([
  'super_admin',
  'admin',
  'platform_admin',
  'compliance_officer',
  'cam_reviewer',
]);

export interface HitlPrincipal {
  role?: string | null;
  organizationId?: number | string | null;
  orgId?: string | null;
}

export type HitlAccess =
  | { kind: 'platform'; tenantId?: string }
  | { kind: 'org'; tenantId: string };

function callerTenant(user: HitlPrincipal): string | null {
  const raw = user.organizationId ?? user.orgId;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw <= 0) return null;
    return String(raw);
  }
  if (typeof raw !== 'string') return null;
  const tenant = raw.trim();
  if (!tenant || tenant === '0') return null;
  return tenant;
}

export function resolveHitlAccess(
  user: HitlPrincipal | undefined,
  requestedTenant?: string | null,
): HitlAccess | null {
  if (!user?.role) return null;
  const role = user.role.trim().toLowerCase();
  const requested = typeof requestedTenant === 'string' ? requestedTenant.trim() : '';
  if (PLATFORM_ROLES.has(role) || roleSatisfies(role, ['admin'])) {
    return { kind: 'platform', tenantId: requested || undefined };
  }
  if (!roleSatisfies(role, ['org_admin'])) return null;
  const tenantId = callerTenant(user);
  if (!tenantId) return null;
  if (requested && requested !== tenantId) return null;
  return { kind: 'org', tenantId };
}
