/**
 * Digital twin routes must stay inside the caller's organization.
 * JWT auth stores the tenant on organizationId, so a missing query org
 * previously listed every twin, and get/mutate/delete never checked ownership.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const twins = [
  {
    id: 'twin-case-a',
    type: 'case',
    name: 'Org 11 matter',
    entityId: 'matter-1',
    organizationId: '11',
    jurisdiction: 'IN',
    status: 'active',
    state: { current: { strategy: 'org-11 secret' }, history: [], alerts: [], riskScore: 10, complianceScore: 90 },
    metadata: {},
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
    lastSyncAt: new Date('2026-01-02'),
    version: 1,
  },
  {
    id: 'twin-case-b',
    type: 'case',
    name: 'Org 22 matter',
    entityId: 'matter-1',
    organizationId: '22',
    jurisdiction: 'IN',
    status: 'active',
    state: { current: { strategy: 'org-22 secret' }, history: [], alerts: [{ id: 'alert-b', acknowledged: false }], riskScore: 40, complianceScore: 70 },
    metadata: {},
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-03'),
    lastSyncAt: new Date('2026-01-03'),
    version: 2,
  },
];

const getAllTwins = vi.fn(async () => twins);
const getTwin = vi.fn(async (id: string) => twins.find((twin) => twin.id === id));
const getTwinsByEntity = vi.fn(async (entityId: string) => twins.filter((twin) => twin.entityId === entityId));
const createTwin = vi.fn(async (input: Record<string, unknown>) => ({ ...twins[0], ...input, id: 'twin-new' }));
const processEvent = vi.fn(async () => twins[0]);
const runSimulation = vi.fn(async () => []);
const acknowledgeAlert = vi.fn(async () => true);
const archiveTwin = vi.fn(async () => true);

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
}));

vi.mock('../../src/services/digital-twin/digital-twin-service.js', () => ({
  digitalTwinService: {
    getAllTwins,
    getTwin,
    getTwinsByEntity,
    createTwin,
    processEvent,
    runSimulation,
    acknowledgeAlert,
    archiveTwin,
  },
}));

vi.mock('../../src/utils/error-sanitizer.js', () => ({
  sanitizeErrorForClient: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const ORG_11 = { id: 'user-11', role: 'user', organizationId: 11 };
const ORG_22 = { id: 'user-22', role: 'user', organizationId: 22 };

let base = '';
let server: Server;

beforeAll(async () => {
  const { default: router } = await import('../../src/routes/jrx-digital-twin-routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/jrx/digital-twin', router);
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
  getAllTwins.mockClear();
  getTwin.mockClear();
  getTwinsByEntity.mockClear();
  createTwin.mockClear();
  processEvent.mockClear();
  runSimulation.mockClear();
  acknowledgeAlert.mockClear();
  archiveTwin.mockClear();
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

describe('digital twin org ACL', () => {
  it('lists only the caller organization when no org query is supplied', async () => {
    const result = await call('/api/jrx/digital-twin', ORG_11);
    expect(result.status).toBe(200);
    expect(result.body.data.twins.map((twin: { id: string }) => twin.id)).toEqual(['twin-case-a']);
  });

  it('rejects a list request for another organization', async () => {
    const result = await call('/api/jrx/digital-twin?orgId=22', ORG_11);
    expect(result.status).toBe(403);
  });

  it('hides another organization twin on read, mutate, and delete', async () => {
    const read = await call('/api/jrx/digital-twin/twin-case-b', ORG_11);
    const mutate = await call('/api/jrx/digital-twin/twin-case-b/event', ORG_11, {
      method: 'POST',
      body: JSON.stringify({ event: 'rewrite', stateChanges: { strategy: 'taken' } }),
    });
    const archived = await call('/api/jrx/digital-twin/twin-case-b', ORG_11, { method: 'DELETE' });
    expect(read.status).toBe(404);
    expect(mutate.status).toBe(404);
    expect(archived.status).toBe(404);
    expect(processEvent).not.toHaveBeenCalled();
    expect(archiveTwin).not.toHaveBeenCalled();
  });

  it('returns the caller twin and allows a same-org event', async () => {
    const read = await call('/api/jrx/digital-twin/twin-case-a', ORG_11);
    expect(read.status).toBe(200);
    expect(read.body.data.state.current.strategy).toBe('org-11 secret');

    const mutate = await call('/api/jrx/digital-twin/twin-case-a/event', ORG_11, {
      method: 'POST',
      body: JSON.stringify({ event: 'note', stateChanges: { strategy: 'updated' } }),
    });
    expect(mutate.status).toBe(200);
    expect(processEvent).toHaveBeenCalledTimes(1);
  });

  it('filters entity twins to the caller organization', async () => {
    const result = await call('/api/jrx/digital-twin/entity/matter-1', ORG_22);
    expect(result.status).toBe(200);
    expect(result.body.data.twins.map((twin: { id: string }) => twin.id)).toEqual(['twin-case-b']);
  });

  it('creates a twin on the caller organization and rejects a foreign org id', async () => {
    const denied = await call('/api/jrx/digital-twin', ORG_11, {
      method: 'POST',
      body: JSON.stringify({
        type: 'case',
        name: 'Foreign twin',
        entityId: 'matter-9',
        organizationId: '22',
      }),
    });
    expect(denied.status).toBe(403);
    expect(createTwin).not.toHaveBeenCalled();

    const created = await call('/api/jrx/digital-twin', ORG_11, {
      method: 'POST',
      body: JSON.stringify({
        type: 'case',
        name: 'Own twin',
        entityId: 'matter-9',
      }),
    });
    expect(created.status).toBe(201);
    expect(createTwin).toHaveBeenCalledWith(expect.objectContaining({ organizationId: '11' }));
  });
});
