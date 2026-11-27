import crypto from 'crypto';
import { sql } from 'drizzle-orm';
import { db as rawDb } from '../db/index.js';
import { requireDb } from '../utils/jrx-type-helpers.js';

// Same lazy binding as jrx-orchestration-services: do not call requireDb at import time.
const db: NonNullable<typeof rawDb> = new Proxy({} as any, {
  get(_t, prop, receiver) {
    const real = requireDb(rawDb) as any;
    const v = Reflect.get(real, prop, receiver);
    return typeof v === 'function' ? v.bind(real) : v;
  },
}) as NonNullable<typeof rawDb>;

export function callerTenantId(user: {
  organizationId?: number | string | null;
  orgId?: string | null;
} | undefined): string | null {
  const raw = user?.organizationId ?? user?.orgId;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw <= 0) return null;
    return String(raw);
  }
  if (typeof raw !== 'string') return null;
  const tenant = raw.trim();
  if (!tenant || tenant === '0') return null;
  return tenant;
}

/** Fail closed: a missing tenant must not compile into a predicate that matches every row. */
function requireRagTenant(tenantId: unknown): string {
  if (typeof tenantId === 'number') {
    if (!Number.isInteger(tenantId) || tenantId <= 0) {
      throw new Error('RAG tenant scope is required');
    }
    return String(tenantId);
  }
  if (typeof tenantId !== 'string') {
    throw new Error('RAG tenant scope is required');
  }
  const tenant = tenantId.trim();
  if (!tenant || tenant === '0') {
    throw new Error('RAG tenant scope is required');
  }
  return tenant;
}

export class NvRAGService {
  async ingestDocument(params: {
    tenantId?: string;
    userId?: string;
    title: string;
    content: string;
    fileType?: string;
    metadata?: any;
  }): Promise<{ documentId: string; chunkCount: number }> {
    const tenantId = requireRagTenant(params.tenantId);
    /* NV-DUAL-RAG-TABLE-001 — this writes to `nv_schema.rag_documents`, which is a
     * DIFFERENT table from the `rag_documents` the retrieval path reads.
     *
     * Measured on live RDS (2026-08-17): `public.rag_documents` holds **757 rows**;
     * `nv_schema.rag_documents` and `nv_schema.rag_chunks` hold **0**. The app role's
     * `search_path` is `"$user", public`, so every UNQUALIFIED `rag_documents` query in the
     * codebase (e.g. `jrx-rag-live-service.ts`, `jrx-statute-rag-backfill-service.ts`)
     * resolves to `public` — while this method is explicitly schema-qualified to
     * `nv_schema` and therefore writes somewhere nothing reads.
     *
     * Left schema-qualified ON PURPOSE rather than "fixed" by repointing it at `public`:
     * this is the tenant-scoped ingest API (`/api/jrx/orchestration/rag/*`) with its own
     * `tenant_id` column and its own deleteDocument below, whereas `public.rag_documents`
     * is the statute/corpus backfill table with a different shape. Silently merging two
     * differently-shaped tables during a performance pass is how data gets corrupted.
     *
     * The real defect is the NAME COLLISION, which makes every unqualified reference a
     * coin flip for a future reader. Tracked for a rename (`nv_tenant_rag_documents`)
     * under its own change with a migration; until then every reference in this file stays
     * explicitly qualified so the ambiguity cannot bite silently. */
    const docResult = await db.execute(sql`
      INSERT INTO nv_schema.rag_documents (tenant_id, user_id, title, file_type, file_size, status, metadata)
      VALUES (${tenantId}, ${params.userId || null}, ${params.title}, ${params.fileType || 'text'}, ${params.content.length}, 'processing', ${JSON.stringify(params.metadata || {})})
      RETURNING id
    `);
    const documentId = (docResult.rows?.[0] as any)?.id;

    const chunkSize = 1000;
    const overlap = 200;
    const chunks: string[] = [];
    for (let i = 0; i < params.content.length; i += chunkSize - overlap) {
      chunks.push(params.content.substring(i, i + chunkSize));
    }

    for (let i = 0; i < chunks.length; i++) {
      const tokenCount = Math.ceil(chunks[i].length / 4);
      await db.execute(sql`
        INSERT INTO nv_schema.rag_chunks (document_id, chunk_index, content, token_count, metadata)
        VALUES (${documentId}, ${i}, ${chunks[i]}, ${tokenCount}, ${JSON.stringify({ documentTitle: params.title })})
      `);
    }

    await db.execute(sql`UPDATE nv_schema.rag_documents SET chunk_count = ${chunks.length}, status = 'indexed' WHERE id = ${documentId}`);

    return { documentId, chunkCount: chunks.length };
  }

  async searchChunks(params: {
    query: string;
    tenantId?: string;
    limit?: number;
  }): Promise<{ chunks: any[]; contextText: string }> {
    // A missing tenant used to become `(NULL IS NULL OR tenant_id = $1)`, which
    // is true for every row, so any signed-in caller received every tenant's chunks.
    const tenantId = requireRagTenant(params.tenantId);
    const queryWords = params.query.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    const searchTerms = queryWords.slice(0, 5).map(w => `%${w}%`);

    let chunks: any[] = [];
    if (searchTerms.length > 0) {
      // Parameterize each ILIKE pattern individually and OR-join them.
      const limit = Math.max(1, Math.min(100, Number(params.limit ?? 5)));
      const ilikeFragments = searchTerms.map((term) => sql`content ILIKE ${term}`);
      const ilikeOr = ilikeFragments.slice(1).reduce(
        (combined, fragment) => sql`${combined} OR ${fragment}`,
        ilikeFragments[0],
      );
      const result = await db.execute(sql`
        SELECT c.*, d.title as document_title
        FROM nv_schema.rag_chunks c
        INNER JOIN nv_schema.rag_documents d ON c.document_id = d.id
        WHERE d.tenant_id = ${tenantId}
          AND (${ilikeOr})
        ORDER BY c.chunk_index
        LIMIT ${limit}
      `);
      chunks = result.rows || [];
    }

    const contextText = chunks.map((c: any) => c.content).join('\n\n');

    if (chunks.length > 0) {
      await db.execute(sql`
        INSERT INTO nv_schema.rag_retrievals (request_id, tenant_id, query_text, chunk_ids, retrieval_latency_ms)
        VALUES (${crypto.randomUUID()}, ${tenantId}, ${params.query.substring(0, 2000)}, ${JSON.stringify(chunks.map((c: any) => c.id))}, 0)
      `).catch(() => {});
    }

    return { chunks, contextText };
  }

  async getDocuments(tenantId?: string): Promise<any[]> {
    const tenant = requireRagTenant(tenantId);
    const result = await db.execute(sql`
      SELECT * FROM nv_schema.rag_documents
      WHERE tenant_id = ${tenant}
      ORDER BY created_at DESC
      LIMIT 100
    `);
    return result.rows || [];
  }

  async deleteDocument(documentId: string, tenantId?: string): Promise<boolean> {
    const tenant = requireRagTenant(tenantId);
    const doc = await db.execute(sql`
      DELETE FROM nv_schema.rag_documents
      WHERE id = ${documentId} AND tenant_id = ${tenant}
      RETURNING id
    `);
    const deletedId = (doc.rows?.[0] as { id?: string } | undefined)?.id;
    if (!deletedId) return false;
    await db.execute(sql`DELETE FROM nv_schema.rag_chunks WHERE document_id = ${deletedId}`);
    return true;
  }
}

export const nvRAGService = new NvRAGService();

