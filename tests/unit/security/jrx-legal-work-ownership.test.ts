/**
 * Legal-work ownership — a signed-in caller must not list, read, or evaluate
 * another caller's instruction, matter context, or draft.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

process.env.JRX_F_JRX_ECOSYSTEM_KNOWLEDGE_PLANE = '1';

vi.mock('../../../src/services/jrx-nys-knowledge-retriever.js', () => ({
  retrieveNysGlobalKnowledge: vi.fn().mockResolvedValue({ chunks: [], contextText: '' }),
}));

vi.mock('../../../src/services/jrx-nys-knowledge-client.js', () => ({
  isNysKnowledgeConfigured: vi.fn(() => false),
  nysKnowledgeRequest: vi.fn(),
  forwardKeyFromReq: vi.fn(),
}));

vi.mock('../../../src/orchestration/jrx-sdk-orchestration-wrapper.js', () => ({
  executeWithFullSafetyRingSimple: vi.fn().mockResolvedValue({ content: 'draft' }),
}));

vi.mock('../../../src/services/job-queue.js', () => ({
  jobQueue: {
    enqueue: vi.fn().mockResolvedValue(undefined),
    registerHandler: vi.fn(),
  },
}));

import legalWorkRoutes from '../../../src/routes/jrx-legal-work-routes.js';

const SECRET = process.env.JRX_JWT_SECRET!;
const VICTIM_INSTRUCTION = 'Draft a reply for client Mehta on the sealed settlement terms.';
const VICTIM_CONTEXT = 'Confidential: settlement offer is 42 lakh and must not leave this matter.';

function tokenFor(userId: number): string {
  return jwt.sign(
    { userId, email: `user${userId}@example.test`, role: 'user', organizationId: 7 },
    SECRET,
    { expiresIn: '1h' },
  );
}

async function withApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use('/api/jrx/legal-work', legalWorkRoutes);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function createRun(baseUrl: string, userId: number, instruction: string, context?: string) {
  const res = await fetch(`${baseUrl}/api/jrx/legal-work/runs`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokenFor(userId)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ instruction, context, jurisdiction: 'IN' }),
  });
  const body = await res.json() as { success: boolean; data?: { runId: string; instruction: string; userId?: string } };
  return { status: res.status, body };
}

describe('legal-work run ownership', () => {
  beforeEach(() => {
    process.env.JRX_F_JRX_ECOSYSTEM_KNOWLEDGE_PLANE = '1';
  });

  it('hides another caller\'s run from list, get, and evaluate', async () => {
    await withApp(async (baseUrl) => {
      const created = await createRun(baseUrl, 11, VICTIM_INSTRUCTION, VICTIM_CONTEXT);
      expect(created.status).toBe(202);
      const runId = created.body.data?.runId;
      expect(runId).toBeTruthy();
      expect(created.body.data?.userId).toBe('11');

      const attackerList = await fetch(`${baseUrl}/api/jrx/legal-work/runs`, {
        headers: { authorization: `Bearer ${tokenFor(22)}` },
      });
      const attackerListBody = await attackerList.json() as { data?: Array<{ runId: string; instruction?: string; context?: string }> };
      expect(attackerList.status).toBe(200);
      expect(attackerListBody.data ?? []).toEqual([]);
      expect(JSON.stringify(attackerListBody)).not.toContain('42 lakh');

      const attackerGet = await fetch(`${baseUrl}/api/jrx/legal-work/runs/${runId}`, {
        headers: { authorization: `Bearer ${tokenFor(22)}` },
      });
      const attackerGetBody = await attackerGet.json();
      expect(attackerGet.status).toBe(404);
      expect(JSON.stringify(attackerGetBody)).not.toContain(VICTIM_INSTRUCTION);
      expect(JSON.stringify(attackerGetBody)).not.toContain('42 lakh');

      const attackerEval = await fetch(`${baseUrl}/api/jrx/legal-work/runs/${runId}/evaluate`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenFor(22)}` },
      });
      expect(attackerEval.status).toBe(404);

      const ownerGet = await fetch(`${baseUrl}/api/jrx/legal-work/runs/${runId}`, {
        headers: { authorization: `Bearer ${tokenFor(11)}` },
      });
      const ownerGetBody = await ownerGet.json() as { data?: { instruction?: string; context?: string } };
      expect(ownerGet.status).toBe(200);
      expect(ownerGetBody.data?.instruction).toBe(VICTIM_INSTRUCTION);
      expect(ownerGetBody.data?.context).toBe(VICTIM_CONTEXT);

      const ownerList = await fetch(`${baseUrl}/api/jrx/legal-work/runs`, {
        headers: { authorization: `Bearer ${tokenFor(11)}` },
      });
      const ownerListBody = await ownerList.json() as { data?: Array<{ runId: string }> };
      expect(ownerList.status).toBe(200);
      expect((ownerListBody.data ?? []).some((run) => run.runId === runId)).toBe(true);
    });
  });
});
