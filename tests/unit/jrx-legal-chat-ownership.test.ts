/**
 * Legal Chat ownership gates.
 *
 * `/send`, `/feedback`, and timeline replay must refuse another user's
 * session or orchestration, fail closed when the lookup errors, and treat
 * a numeric owner id and its string form as the same caller. Superadmin
 * is the only bypass, and it must not need the database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

interface AuthUser {
  id: string;
  organizationId: string;
  role: string;
}

interface OwnerScript {
  rows: Array<Record<string, unknown>>;
  error?: Error;
}

const { authBox, queryMock, script } = vi.hoisted(() => {
  const authBox: { user: AuthUser } = {
    user: { id: '42', organizationId: '7', role: 'sme' },
  };
  const queryMock = vi.fn();
  const script: {
    sessionOwner: OwnerScript;
    orchestrationOwner: OwnerScript;
    sessionDetail: OwnerScript;
    inserts: Array<{ params: unknown[] }>;
  } = {
    sessionOwner: { rows: [] },
    orchestrationOwner: { rows: [] },
    sessionDetail: { rows: [] },
    inserts: [],
  };
  return { authBox, queryMock, script };
});

vi.mock('../../src/db/index.js', () => ({
  pool: {
    query: (text: string, params?: unknown[]) => queryMock(text, params),
  },
}));

vi.mock('../../src/middleware/jrx-auth.js', () => ({
  authenticateToken: (req: { user?: AuthUser }, _res: unknown, next: () => void) => {
    req.user = authBox.user;
    next();
  },
}));

vi.mock('../../src/services/jrx-ai-credit-enforcer.js', () => ({
  nvAICreditEnforcer: {
    enforce: async () => ({ allowed: true }),
    record: async () => undefined,
  },
}));

vi.mock('../../src/config/jrx-feature-flags.js', () => ({
  isJrxFeatureOn: () => false,
}));

vi.mock('../../src/utils/jrx-request-usage-context.js', () => ({
  getRequestUsage: () => undefined,
  claimRequestUsageForBilling: () => true,
}));

vi.mock('../../src/services/legal-chat-event-bus.js', () => ({
  legalChatEventBus: {
    snapshot: () => [{ step: 'request_received' }],
    subscribe: () => () => undefined,
    isDone: () => true,
  },
  publishTimeline: () => undefined,
}));

vi.mock('../../src/services/jrx-document-converter-service.js', () => ({
  extractTextFromSource: async () => '',
}));

vi.mock('../../src/orchestration/jrx-queen-orchestrator.js', () => ({
  queenOrchestrator: { orchestrate: vi.fn() },
  QueenLifecycleEmitter: class QueenLifecycleEmitter {},
}));

vi.mock('../../src/orchestration/jrx-quality-envelope.js', () => ({
  buildQueenPathQualityEnvelope: () => ({}),
}));

vi.mock('../../src/services/intelligent-router/model-catalog.js', () => ({
  MODEL_CATALOG: [],
}));

vi.mock('../../src/services/intelligent-router/intelligent-router.js', () => ({
  pickSequence: () => ({ primary: { id: 'test-model', provider: 'test' }, sequence: [], inputs: {} }),
}));

vi.mock('../../src/services/jrx-sme/jrx-sme-mem0-hooks.js', () => ({
  recallSmePreferences: async () => ({ hits: 0, facts: [], recent: [] }),
  storeSmeInteraction: async () => undefined,
  applyRubricToMem0: async () => undefined,
}));

vi.mock('../../src/services/jrx-sme-approved-rag-ingest.js', () => ({
  ingestApprovedChatToRag: async () => undefined,
}));

vi.mock('../../src/services/jrx-sme/jrx-sme-grpo-redis-queue.js', () => ({
  enqueueTrainingPair: async () => false,
  bumpEma: async () => undefined,
}));

vi.mock('../../src/config/jrx-prompt-budget.js', () => ({
  estimatePromptTokens: () => 1,
}));

vi.mock('../../src/utils/jrx-partner-platform.js', () => ({
  applyPartnerPromptAlias: (body: { prompt?: string }) => body?.prompt ?? '',
  wantsPartnerDemoUnlimited: () => false,
}));

vi.mock('../../src/services/testing/jrx-llm-judge-service.js', () => ({
  nvLlmJudgeService: { evaluate: async () => null },
}));

import legalChatRouter from '../../src/routes/jrx-legal-chat-routes.js';

const SESSION_SQL = 'SELECT owner_user_id FROM legal_chat_sessions';
const ORCHESTRATION_SQL = 'm.orchestration_id';
const SESSION_DETAIL_SQL = 'SELECT id, owner_user_id';

function callsMatching(fragment: string): Array<[string, unknown[] | undefined]> {
  return queryMock.mock.calls.filter((call) => String(call[0]).includes(fragment)) as Array<
    [string, unknown[] | undefined]
  >;
}

async function postJson(path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload: unknown = await res.json();
  return { status: res.status, body: payload };
}

let baseUrl = '';
let server: Server;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/jrx/legal-chat', legalChatRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  authBox.user = { id: '42', organizationId: '7', role: 'sme' };
  script.sessionOwner = { rows: [] };
  script.orchestrationOwner = { rows: [] };
  script.sessionDetail = { rows: [] };
  script.inserts = [];
  queryMock.mockReset();
  queryMock.mockImplementation(async (text: string, params?: unknown[]) => {
    const sql = String(text);
    if (sql.includes('INSERT INTO sme_feedback')) {
      script.inserts.push({ params: params ?? [] });
      return { rows: [{ id: 11 }] };
    }
    if (sql.includes(ORCHESTRATION_SQL)) {
      if (script.orchestrationOwner.error) throw script.orchestrationOwner.error;
      return { rows: script.orchestrationOwner.rows };
    }
    if (sql.includes(SESSION_SQL)) {
      if (script.sessionOwner.error) throw script.sessionOwner.error;
      return { rows: script.sessionOwner.rows };
    }
    if (sql.includes(SESSION_DETAIL_SQL)) {
      if (script.sessionDetail.error) throw script.sessionDetail.error;
      return { rows: script.sessionDetail.rows };
    }
    return { rows: [] };
  });
});

describe('POST /send session ownership', () => {
  it('denies another user and binds the session id as a parameter', async () => {
    const sessionId = "sess' OR '1'='1";
    script.sessionOwner = { rows: [{ owner_user_id: 7 }] };

    const res = await postJson('/api/jrx/legal-chat/send', {
      prompt: 'Draft a bail note',
      sessionId,
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'session does not belong to caller' });
    const [sql, params] = callsMatching(SESSION_SQL)[0];
    expect(sql).toContain('$1');
    expect(sql).not.toContain(sessionId);
    expect(params).toEqual([sessionId]);
    expect(callsMatching('INSERT')).toHaveLength(0);
  });

  it('fails closed when the ownership lookup throws and hides the database error', async () => {
    script.sessionOwner = { rows: [], error: new Error('relation legal_chat_sessions does not exist') };

    const res = await postJson('/api/jrx/legal-chat/send', {
      prompt: 'Draft a bail note',
      sessionId: 'sess-1',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'session does not belong to caller' });
    expect(JSON.stringify(res.body)).not.toContain('relation');
  });

  it('denies a non-numeric caller id even when a row names that text', async () => {
    authBox.user = { id: 'user-42', organizationId: '7', role: 'sme' };
    script.sessionOwner = { rows: [{ owner_user_id: 42 }] };

    const res = await postJson('/api/jrx/legal-chat/send', {
      prompt: 'Draft a bail note',
      sessionId: 'sess-1',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'session does not belong to caller' });
  });
});

describe('POST /feedback ownership', () => {
  it('rejects a missing orchestration id before querying', async () => {
    const res = await postJson('/api/jrx/legal-chat/feedback', {});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'orchestrationId required' });
    expect(queryMock).not.toHaveBeenCalled();
    expect(script.inserts).toHaveLength(0);
  });

  it('denies feedback on another user orchestration and does not insert', async () => {
    script.orchestrationOwner = { rows: [{ owner_user_id: 7 }] };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-9',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'orchestration not eligible for feedback by this user' });
    expect(callsMatching(ORCHESTRATION_SQL)).toHaveLength(1);
    expect(callsMatching(ORCHESTRATION_SQL)[0][1]).toEqual(['orch-9']);
    expect(script.inserts).toHaveLength(0);
  });

  it('denies an orchestration that was never stored against a session', async () => {
    script.orchestrationOwner = { rows: [] };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-adhoc',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'orchestration not eligible for feedback by this user' });
    expect(script.inserts).toHaveLength(0);
  });

  it('fails closed when the orchestration lookup throws', async () => {
    script.orchestrationOwner = { rows: [], error: new Error('connection reset') };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-9',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'orchestration not eligible for feedback by this user' });
    expect(JSON.stringify(res.body)).not.toContain('connection reset');
    expect(script.inserts).toHaveLength(0);
  });

  it('accepts a string owner id for the caller and stores that caller on the row', async () => {
    script.orchestrationOwner = { rows: [{ owner_user_id: '42' }] };
    script.sessionOwner = { rows: [{ owner_user_id: '42' }] };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-9',
      sessionId: 'sess-9',
      comment: 'useful',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, feedbackId: 11 });
    expect(script.inserts).toHaveLength(1);
    expect(script.inserts[0].params[0]).toBe('orch-9');
    expect(script.inserts[0].params[1]).toBe('sess-9');
    expect(script.inserts[0].params[2]).toBe(42);
  });

  it('denies a session the caller does not own even when the orchestration is theirs', async () => {
    script.orchestrationOwner = { rows: [{ owner_user_id: 42 }] };
    script.sessionOwner = { rows: [{ owner_user_id: 7 }] };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-9',
      sessionId: 'sess-other',
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'session does not belong to caller' });
    expect(script.inserts).toHaveLength(0);
  });

  it('denies a null owner id', async () => {
    script.orchestrationOwner = { rows: [{ owner_user_id: null }] };

    const res = await postJson('/api/jrx/legal-chat/feedback', {
      orchestrationId: 'orch-9',
    });

    expect(res.status).toBe(403);
    expect(script.inserts).toHaveLength(0);
  });
});

describe('GET /timeline ownership', () => {
  it('denies a subscriber who does not own the orchestration', async () => {
    script.orchestrationOwner = { rows: [{ owner_user_id: 99 }] };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/timeline/orch-1?snapshot=1`);
    const body: unknown = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({ error: 'orchestration does not belong to caller' });
  });

  it('lets a superadmin read the snapshot without querying', async () => {
    authBox.user = { id: '1', organizationId: '1', role: 'superadmin' };
    script.orchestrationOwner = { rows: [], error: new Error('database unavailable') };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/timeline/orch-1?snapshot=1`);
    const body = await res.json() as { ok: boolean; orchestrationId: string; count: number };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.orchestrationId).toBe('orch-1');
    expect(body.count).toBe(1);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('does not treat a lookalike superadmin role as a bypass', async () => {
    authBox.user = { id: '42', organizationId: '7', role: 'super_admin ' };
    script.orchestrationOwner = { rows: [{ owner_user_id: 7 }] };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/timeline/orch-1?snapshot=1`);
    const body: unknown = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({
      error: 'forbidden',
      message: 'Legal Chat is restricted to Superadmin and Superadmin-allocated SMEs.',
    });
    expect(queryMock).toHaveBeenCalled();
  });
});

describe('GET /sessions/:id', () => {
  it('denies a session owned by someone else', async () => {
    script.sessionDetail = {
      rows: [{ id: 'sess-1', owner_user_id: 7, title: 'Other' }],
    };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/sessions/sess-1`);
    const body: unknown = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({ error: 'forbidden' });
  });

  it('returns a session whose numeric owner is the caller', async () => {
    script.sessionDetail = {
      rows: [{ id: 'sess-1', owner_user_id: 42, title: 'Mine' }],
    };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/sessions/sess-1`);
    const body = await res.json() as { ok: boolean; session: { title: string }; messages: unknown[] };

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.session.title).toBe('Mine');
    expect(body.messages).toEqual([]);
  });

  it('returns 404 when the session row is missing', async () => {
    script.sessionDetail = { rows: [] };

    const res = await fetch(`${baseUrl}/api/jrx/legal-chat/sessions/missing`);
    const body: unknown = await res.json();

    expect(res.status).toBe(404);
    expect(body).toEqual({ error: 'not found' });
  });
});
