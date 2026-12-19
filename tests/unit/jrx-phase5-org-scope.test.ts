/**
 * Phase 5 org-scoped routes must bind to the authenticated organization.
 * A signed-in caller that supplies another org's id must not read or write
 * that org's memory, billing, lineage, or marketplace installs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const retrieveOrgMemory = vi.fn();
const storeOrgMemory = vi.fn();
const applyForgettingCurve = vi.fn((rows: unknown[]) => rows);
const getInvoices = vi.fn();
const getUsageSummary = vi.fn();
const trackActivity = vi.fn();
const generateInvoice = vi.fn();
const getLineage = vi.fn();
const getLineageReport = vi.fn();
const exportLineageAudit = vi.fn();
const installAgent = vi.fn();

vi.mock('../../src/middleware/auth.js', () => ({
  authenticateToken: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const raw = req.headers['x-test-user'];
    if (typeof raw !== 'string' || raw.length === 0) {
      res.status(401).json({ success: false, error: 'Access token required' });
      return;
    }
    (req as express.Request & { user?: unknown }).user = JSON.parse(raw);
    next();
  },
  requireRole: (...allowed: string[]) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const role = (req as express.Request & { user?: { role?: string } }).user?.role;
      if (!role || (!allowed.includes(role) && role !== 'super_admin' && role !== 'platform_admin')) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }
      next();
    },
}));

vi.mock('../../src/services/jrx-phase5-services.js', () => ({
  nvAutonomousWorkflow: {},
  nvMarketplace: { installAgent },
  nvAutoBilling: { getInvoices, getUsageSummary, trackActivity, generateInvoice },
  nvKnowledgeGraph: {},
  nvFineTuning: {},
  nvPredictiveAnalytics: {},
  nvAgentLearning: { getTopPerformingAgents: vi.fn(async () => []), analyzeAgentFeedback: vi.fn(), generateImprovementSuggestions: vi.fn() },
  nvRAGEnhancements: { retrieveOrgMemory, storeOrgMemory, applyForgettingCurve },
  nvAdversarialTesting: { getTestResults: vi.fn(async () => []) },
  nvDataLineage: { getLineage, getLineageReport, exportLineageAudit },
}));

vi.mock('../../src/utils/error-sanitizer.js', () => ({
  sanitizeErrorForClient: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const ORG_A = { id: 'user-a', userId: 'user-a', role: 'user', organizationId: 11 };
const ORG_B_ADMIN = { id: 'admin-b', userId: 'admin-b', role: 'org_admin', organizationId: 22 };
const SUPER = { id: 'root', userId: 'root', role: 'super_admin', organizationId: 1 };

let base = '';
let server: Server;

beforeAll(async () => {
  const { default: router } = await import('../../src/routes/jrx-phase5-routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/jrx/phase5', router);
  server = app.listen(0);
  const address = server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  retrieveOrgMemory.mockReset().mockResolvedValue([{ key: 'matter', value: 'org-11 secret' }]);
  storeOrgMemory.mockReset().mockResolvedValue({ id: 1, key: 'matter' });
  applyForgettingCurve.mockClear();
  getInvoices.mockReset().mockResolvedValue([{ id: 9, org_id: '11', total: 100 }]);
  getUsageSummary.mockReset().mockResolvedValue({ orgId: '11', totalCost: 1 });
  trackActivity.mockReset().mockResolvedValue({ id: 3 });
  generateInvoice.mockReset().mockResolvedValue({ id: 4 });
  getLineage.mockReset().mockResolvedValue({ request_id: 'req-1', org_id: '11', user_id: 'user-a' });
  getLineageReport.mockReset().mockResolvedValue({ totalRequests: 2 });
  exportLineageAudit.mockReset().mockResolvedValue({ events: [{ request_id: 'req-1' }] });
  installAgent.mockReset().mockResolvedValue({ id: 5 });
});

async function call(
  path: string,
  user: Record<string, unknown>,
  init: RequestInit = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-test-user': JSON.stringify(user),
      ...(init.headers ?? {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

describe('phase5 org scope', () => {
  it('reads org memory for the caller org and ignores a missing query org', async () => {
    const result = await call('/api/jrx/phase5/rag/org-memory?query=secret', ORG_A);
    expect(result.status).toBe(200);
    expect(retrieveOrgMemory).toHaveBeenCalledWith(expect.objectContaining({ orgId: '11' }));
  });

  it('rejects org-memory reads for another organization', async () => {
    const result = await call('/api/jrx/phase5/rag/org-memory?orgId=11&query=secret', {
      ...ORG_A,
      organizationId: 22,
    });
    expect(result.status).toBe(403);
    expect(retrieveOrgMemory).not.toHaveBeenCalled();
  });

  it('rejects org-memory writes into another organization', async () => {
    const result = await call('/api/jrx/phase5/rag/org-memory', ORG_A, {
      method: 'POST',
      body: JSON.stringify({ orgId: '22', key: 'matter', value: 'injected' }),
    });
    expect(result.status).toBe(403);
    expect(storeOrgMemory).not.toHaveBeenCalled();
  });

  it('stores org memory under the caller org when the body omits orgId', async () => {
    const result = await call('/api/jrx/phase5/rag/org-memory', ORG_A, {
      method: 'POST',
      body: JSON.stringify({ key: 'matter', value: 'kept' }),
    });
    expect(result.status).toBe(200);
    expect(storeOrgMemory).toHaveBeenCalledWith(expect.objectContaining({ orgId: '11', value: 'kept' }));
  });

  it('rejects invoice and usage reads for another organization', async () => {
    const invoices = await call('/api/jrx/phase5/billing/invoices?orgId=11', ORG_B_ADMIN);
    const usage = await call('/api/jrx/phase5/billing/usage?orgId=11', ORG_B_ADMIN);
    expect(invoices.status).toBe(403);
    expect(usage.status).toBe(403);
    expect(getInvoices).not.toHaveBeenCalled();
    expect(getUsageSummary).not.toHaveBeenCalled();
  });

  it('rejects billing writes aimed at another organization', async () => {
    const tracked = await call('/api/jrx/phase5/billing/track', ORG_B_ADMIN, {
      method: 'POST',
      body: JSON.stringify({ orgId: '11', activityType: 'chat' }),
    });
    const invoice = await call('/api/jrx/phase5/billing/invoices/generate', ORG_B_ADMIN, {
      method: 'POST',
      body: JSON.stringify({ orgId: '11', periodStart: '2026-01-01', periodEnd: '2026-01-31' }),
    });
    expect(tracked.status).toBe(403);
    expect(invoice.status).toBe(403);
    expect(trackActivity).not.toHaveBeenCalled();
    expect(generateInvoice).not.toHaveBeenCalled();
  });

  it('hides another organization lineage event and audit export', async () => {
    const event = await call('/api/jrx/phase5/lineage/req-1', { ...ORG_A, organizationId: 22 });
    const audit = await call('/api/jrx/phase5/lineage/org/audit?orgId=11', { ...ORG_A, organizationId: 22 });
    expect(event.status).toBe(404);
    expect(audit.status).toBe(403);
    expect(exportLineageAudit).not.toHaveBeenCalled();
  });

  it('installs a marketplace agent onto the caller org only', async () => {
    const denied = await call('/api/jrx/phase5/marketplace/agents/7/install', ORG_A, {
      method: 'POST',
      body: JSON.stringify({ orgId: '22' }),
    });
    expect(denied.status).toBe(403);
    expect(installAgent).not.toHaveBeenCalled();

    const allowed = await call('/api/jrx/phase5/marketplace/agents/7/install', ORG_A, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(allowed.status).toBe(200);
    expect(installAgent).toHaveBeenCalledWith(expect.objectContaining({ orgId: '11', listingId: 7 }));
  });

  it('lets a super admin read another organization invoices', async () => {
    const result = await call('/api/jrx/phase5/billing/invoices?orgId=22', SUPER);
    expect(result.status).toBe(200);
    expect(getInvoices).toHaveBeenCalledWith('22');
  });
});
