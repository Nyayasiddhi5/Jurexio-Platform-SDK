/**
 * JRX-RAG-NAMESPACE-SQLI-001 — live RAG retrieval must bind `namespace`.
 *
 * POST /api/jrx/rag/query with `raw: true` forwards the caller-supplied
 * namespace into retrieveDocuments(). The vector and keyword queries used
 * to interpolate that value into SQL, so a signed-in caller could break
 * out of the namespace predicate and read other rows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const poolQuery = vi.fn();
const embedWithConfiguredCascade = vi.fn();

vi.mock('../../src/db/index.js', () => ({
  db: { execute: vi.fn().mockResolvedValue({ rows: [] }) },
  pool: { query: (...args: unknown[]) => poolQuery(...args) },
}));

vi.mock('../../src/config/jrx-embedding-cascade.js', () => ({
  embedWithConfiguredCascade: (...args: unknown[]) => embedWithConfiguredCascade(...args),
}));

const { retrieveDocuments } = await import('../../src/services/jrx-rag-live-service.js');

const INJECTED_NAMESPACE = "default' OR '1'='1";

function sqlCalls(): Array<{ sql: string; params: unknown[] }> {
  return poolQuery.mock.calls.map(([sql, params]) => ({
    sql: String(sql),
    params: Array.isArray(params) ? params : [],
  }));
}

describe('JRX-RAG-NAMESPACE-SQLI-001: namespace is a bound parameter', () => {
  beforeEach(() => {
    poolQuery.mockReset();
    embedWithConfiguredCascade.mockReset();
  });

  it('binds namespace on the keyword fallback path', async () => {
    poolQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('pg_extension')) {
        throw new Error('pgvector unavailable');
      }
      return { rows: [] };
    });

    await retrieveDocuments({
      query: 'consideration',
      namespace: INJECTED_NAMESPACE,
      jurisdiction: 'IN',
      topK: 3,
    });

    const keyword = sqlCalls().find((c) => c.sql.includes('content ILIKE'));
    expect(keyword).toBeDefined();
    expect(keyword!.sql).toContain('namespace = $3');
    expect(keyword!.sql).not.toContain(INJECTED_NAMESPACE);
    expect(keyword!.sql).not.toMatch(/namespace = '/);
    expect(keyword!.params).toContain(INJECTED_NAMESPACE);
  });

  it('binds namespace on the pgvector path', async () => {
    embedWithConfiguredCascade.mockResolvedValue({ embedding: [0.1, 0.2, 0.3] });
    poolQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('pg_extension')) {
        return { rows: [{ '?column?': 1 }] };
      }
      return {
        rows: [{
          id: '1',
          content: 'Section 10',
          metadata: {},
          namespace: 'default',
          jurisdiction: 'IN',
          similarity: 0.9,
        }],
      };
    });

    await retrieveDocuments({
      query: 'consideration',
      namespace: INJECTED_NAMESPACE,
      jurisdiction: 'IN',
      topK: 3,
    });

    const vector = sqlCalls().find((c) => c.sql.includes('embedding <=>'));
    expect(vector).toBeDefined();
    expect(vector!.sql).toContain('namespace = $4');
    expect(vector!.sql).not.toContain(INJECTED_NAMESPACE);
    expect(vector!.sql).not.toMatch(/namespace = '/);
    expect(vector!.params).toContain(INJECTED_NAMESPACE);
  });
});
