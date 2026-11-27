/**
 * Tenant RAG must not treat a missing tenant as "every tenant".
 *
 * `POST /rag/search` and `GET /rag/documents` used to pass the client tenant
 * through, and a missing value compiled to `(NULL IS NULL OR tenant_id = $1)`,
 * which is true for every row. `DELETE /rag/documents/:id` then removed chunks
 * by id alone, so an org admin who had just listed those ids could erase them.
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

import { callerTenantId, nvRAGService } from '../../src/services/jrx-tenant-rag-service.js';

function rendered(query: unknown): string {
  return JSON.stringify(query);
}

function callsMatching(fragment: string): unknown[] {
  return executeMock.mock.calls
    .map((call) => call[0])
    .filter((query) => rendered(query).includes(fragment));
}

beforeEach(() => {
  executeMock.mockReset();
  executeMock.mockResolvedValue({ rows: [] });
});

describe('callerTenantId', () => {
  it('uses the authenticated org and ignores a missing or zero org', () => {
    expect(callerTenantId({ organizationId: 7 })).toBe('7');
    expect(callerTenantId({ organizationId: ' org-7 ' })).toBe('org-7');
    expect(callerTenantId({ orgId: 'org-9' })).toBe('org-9');
    expect(callerTenantId({ organizationId: 0 })).toBeNull();
    expect(callerTenantId({ organizationId: '  ' })).toBeNull();
    expect(callerTenantId(undefined)).toBeNull();
  });

  it('prefers organizationId over a second org field', () => {
    expect(callerTenantId({ organizationId: 'org-7', orgId: 'org-other' })).toBe('org-7');
  });
});

describe('NvRAGService tenant scope', () => {
  it('refuses to search, list, delete, or ingest without a tenant and does not query', async () => {
    await expect(nvRAGService.searchChunks({ query: 'confidential memo' })).rejects.toThrow(/tenant scope/i);
    await expect(nvRAGService.getDocuments()).rejects.toThrow(/tenant scope/i);
    await expect(nvRAGService.deleteDocument('doc-1')).rejects.toThrow(/tenant scope/i);
    await expect(nvRAGService.ingestDocument({ title: 'Memo', content: 'privileged text' })).rejects.toThrow(/tenant scope/i);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('searches only the supplied tenant and does not match every row when tenant is present', async () => {
    await nvRAGService.searchChunks({ query: 'confidential memo', tenantId: 'org-7', limit: 5 });

    const [select] = callsMatching('rag_chunks');
    const sqlText = rendered(select);
    expect(sqlText).toContain('d.tenant_id =');
    expect(sqlText).toContain('org-7');
    expect(sqlText).not.toContain('IS NULL');
    expect(sqlText).toContain('INNER JOIN');
  });

  it('lists documents only for the supplied tenant', async () => {
    await nvRAGService.getDocuments('org-7');

    const sqlText = rendered(executeMock.mock.calls[0][0]);
    expect(sqlText).toContain('WHERE tenant_id =');
    expect(sqlText).toContain('org-7');
    expect(sqlText).not.toMatch(/FROM nv_schema\.rag_documents ORDER BY/);
  });

  it('deletes a document only when its tenant matches, and leaves chunks when it does not', async () => {
    const deleted = await nvRAGService.deleteDocument('doc-other', 'org-7');

    expect(deleted).toBe(false);
    expect(executeMock).toHaveBeenCalledTimes(1);
    const sqlText = rendered(executeMock.mock.calls[0][0]);
    expect(sqlText).toContain('DELETE FROM nv_schema.rag_documents');
    expect(sqlText).toContain('tenant_id =');
    expect(sqlText).toContain('org-7');
    expect(sqlText).toContain('doc-other');
    expect(callsMatching('rag_chunks')).toHaveLength(0);
  });

  it('removes chunks only after the tenant-scoped document delete succeeds', async () => {
    executeMock.mockResolvedValueOnce({ rows: [{ id: 'doc-7' }] });

    const deleted = await nvRAGService.deleteDocument('doc-7', 'org-7');

    expect(deleted).toBe(true);
    expect(executeMock).toHaveBeenCalledTimes(2);
    const chunkSql = rendered(executeMock.mock.calls[1][0]);
    expect(chunkSql).toContain('DELETE FROM nv_schema.rag_chunks');
    expect(chunkSql).toContain('doc-7');
  });

  it('stores an ingested document under the required tenant', async () => {
    executeMock.mockResolvedValueOnce({ rows: [{ id: 'doc-new' }] });

    await nvRAGService.ingestDocument({
      tenantId: 'org-7',
      userId: '42',
      title: 'Memo',
      content: 'privileged client memo',
    });

    const insert = rendered(callsMatching('INSERT INTO nv_schema.rag_documents')[0]);
    expect(insert).toContain('org-7');
    expect(insert).toContain('42');
    expect(insert).not.toContain('null');
  });
});
