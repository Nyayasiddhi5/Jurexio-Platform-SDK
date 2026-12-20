/**
 * Private document-orchestrator chunks must not surface through global RAG.
 *
 * Upload ingest writes contract text into `knowledge_chunks` with
 * `citation_ref = edj:<docId>|…` and no tenant column. Queen / Auto-RAG
 * call `retrieveKnowledge()` with domain `ALL`, so without this filter any
 * signed-in caller can recover another user's uploaded document text.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/db/index.js';
import {
  isPrivateEdjCitationRef,
  retrieveKnowledge,
} from '../../src/services/rag-service.js';

function sqlText(query: unknown): string {
  if (!query || typeof query !== 'object') return String(query ?? '');
  const q = query as { strings?: readonly string[]; values?: unknown[]; raw?: string };
  if (typeof q.raw === 'string') return q.raw;
  const strings = q.strings ?? [];
  const values = q.values ?? [];
  return strings.reduce((acc, part, i) => acc + part + (i < values.length ? String(values[i]) : ''), '');
}

describe('global RAG excludes private EDJ document chunks', () => {
  beforeEach(() => {
    vi.mocked(db.execute).mockReset();
    vi.mocked(db.execute).mockResolvedValue({ rows: [] } as never);
  });

  it('recognises orchestrator citation refs', () => {
    expect(isPrivateEdjCitationRef('edj:doc_1|ns:user_documents|chunk:0')).toBe(true);
    expect(isPrivateEdjCitationRef('BNS S.318')).toBe(false);
    expect(isPrivateEdjCitationRef(null)).toBe(false);
  });

  it('adds the edj exclusion to every knowledge_chunks retrieval query', async () => {
    await retrieveKnowledge('confidential merger escrow clause', {
      jurisdiction: 'IN',
      domain: 'ALL',
      topK: 5,
    });

    const executed = vi.mocked(db.execute).mock.calls.map(([query]) => sqlText(query));
    const retrievalSql = executed.filter((text) => text.includes('FROM knowledge_chunks') && text.includes('SELECT'));

    expect(retrievalSql.length).toBeGreaterThan(0);
    for (const text of retrievalSql) {
      expect(text).toContain("citation_ref NOT LIKE");
      expect(text).toContain('edj:%');
    }
  });
});
