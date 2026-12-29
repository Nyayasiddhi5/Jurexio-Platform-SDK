/**
 * Canonical RBACService.checkAccess decisions.
 *
 * This is the role/action gate used before resource access. A regression
 * that widens analyst/readonly writes, or that drops inherited grants,
 * changes who can mutate tenant data.
 *
 * `ownedOnly` is declared on the `user` role but is not evaluated here,
 * so this suite does not freeze that unimplemented condition.
 */
import { describe, expect, it } from 'vitest';
import { rbacService, type AccessContext } from '../../src/services/rbac/rbac-service.js';

function ctx(overrides: Partial<AccessContext> & Pick<AccessContext, 'role'>): AccessContext {
  return {
    userId: 'user-1',
    tier: 'standard',
    ...overrides,
  };
}

describe('RBACService.checkAccess', () => {
  it('lets super_admin through every resource and action', () => {
    const decision = rbacService.checkAccess(ctx({ role: 'super_admin' }), 'system', 'admin');
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe('super_admin bypass');
  });

  it('lets analyst read cases and denies analyst writes', () => {
    expect(rbacService.checkAccess(ctx({ role: 'analyst' }), 'cases', 'read').allowed).toBe(true);
    const denied = rbacService.checkAccess(ctx({ role: 'analyst' }), 'cases', 'write');
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain("Role 'analyst' lacks permission: cases:write");
  });

  it('denies readonly writes and resources the role does not hold', () => {
    expect(rbacService.checkAccess(ctx({ role: 'readonly' }), 'documents', 'read').allowed).toBe(true);
    expect(rbacService.checkAccess(ctx({ role: 'readonly' }), 'documents', 'write').allowed).toBe(false);
    const missing = rbacService.checkAccess(ctx({ role: 'readonly' }), 'billing', 'read');
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toBe('No permissions for resource: billing');
  });

  it('lets manager inherit analyst read grants and operator write grants', () => {
    expect(rbacService.checkAccess(ctx({ role: 'manager' }), 'analytics', 'read').allowed).toBe(true);
    expect(rbacService.checkAccess(ctx({ role: 'manager' }), 'cases', 'write').allowed).toBe(true);
    expect(rbacService.checkAccess(ctx({ role: 'manager' }), 'users', 'delete').allowed).toBe(false);
  });

  it('lets platform_admin inherit enterprise_admin document deletes', () => {
    expect(rbacService.checkAccess(ctx({ role: 'platform_admin' }), 'api-keys', 'write').allowed).toBe(
      true,
    );
    expect(rbacService.checkAccess(ctx({ role: 'platform_admin' }), 'documents', 'delete').allowed).toBe(
      true,
    );
    expect(rbacService.checkAccess(ctx({ role: 'platform_admin' }), 'system', 'admin').allowed).toBe(
      false,
    );
  });

  it('records allow and deny decisions on the audit log', () => {
    const userId = `audit-${Date.now()}`;
    rbacService.checkAccess(ctx({ role: 'analyst', userId }), 'cases', 'read');
    rbacService.checkAccess(ctx({ role: 'analyst', userId }), 'cases', 'delete');
    const entries = rbacService.getAuditLog({ userId });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ userId, resource: 'cases', action: 'read', allowed: true });
    expect(entries[1]).toMatchObject({ userId, resource: 'cases', action: 'delete', allowed: false });
  });
});
