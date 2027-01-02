/**
 * Resolve the caller's organisation from a JWT/session user object.
 *
 * `authenticateToken` writes `organizationId` (see `jrx-auth.ts`). Several
 * document routes previously read only `orgId` / `org_id`, which JWT auth
 * never sets, and then fell back to org `'1'`. That collapsed every tenant
 * onto the baseline org for storage, listing, search, and GraphRAG.
 */
export function resolveCallerOrgId(
  user:
    | {
        organizationId?: unknown;
        orgId?: unknown;
        org_id?: unknown;
      }
    | null
    | undefined,
): string {
  const raw = user?.organizationId ?? user?.orgId ?? user?.org_id;
  if (raw == null) return '1';
  const value = String(raw).trim();
  return value === '' ? '1' : value;
}

/**
 * Keep GraphRAG hits whose connected documents belong to the caller.
 * Entity values extracted from another user's upload must not leak just
 * because the graph row was stored with a null/shared org_id.
 */
export function filterGraphResultsByOwnedDocs<T extends { connectedDocIds: string[] }>(
  results: T[],
  ownedDocIds: ReadonlySet<string>,
): T[] {
  const scoped: T[] = [];
  for (const result of results) {
    const connectedDocIds = result.connectedDocIds.filter((id) => ownedDocIds.has(id));
    if (connectedDocIds.length === 0) continue;
    scoped.push({ ...result, connectedDocIds });
  }
  return scoped;
}
