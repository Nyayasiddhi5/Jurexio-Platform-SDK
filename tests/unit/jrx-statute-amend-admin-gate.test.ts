/**
 * Statute amendment writes mutate the platform-wide nv_statute_versions corpus.
 * Only admin / super_admin may record an amendment; a 400 must not fall through
 * into recordAmendment.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer, type Server } from 'http';
import { AddressInfo } from 'net';

const { recordAmendment } = vi.hoisted(() => ({
  recordAmendment: vi.fn(),
}));

vi.mock('../../src/services/jrx-legal-tools/jrx-nyayaamend-service.js', () => ({
  nvNyayaAmendService: { recordAmendment },
}));

import legalToolsRouter from '../../src/routes/jrx-legal-tools-routes.js';

const VALID_BODY = {
  statuteId: 'BNS',
  sectionNumber: '318',
  jurisdiction: 'IN',
  newText: 'forged section text',
  effectiveDate: '2026-12-27',
};

async function withApp<T>(
  role: string | null,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (role) {
      (req as Request & { user?: { id: string; role: string } }).user = {
        id: 'user-1',
        role,
      };
    }
    next();
  });
  app.use('/api/jrx/jrx-legal-tools', legalToolsRouter);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('POST /amend/record admin gate', () => {
  beforeEach(() => {
    recordAmendment.mockReset();
    recordAmendment.mockResolvedValue(undefined);
  });

  it('rejects an analyst and does not write the statute corpus', async () => {
    await withApp('analyst', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/jrx/jrx-legal-tools/amend/record`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(403);
      expect(recordAmendment).not.toHaveBeenCalled();
    });
  });

  it('rejects an org_admin so a tenant admin cannot rewrite national statutes', async () => {
    await withApp('org_admin', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/jrx/jrx-legal-tools/amend/record`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(403);
      expect(recordAmendment).not.toHaveBeenCalled();
    });
  });

  it('lets an admin record an amendment', async () => {
    await withApp('admin', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/jrx/jrx-legal-tools/amend/record`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(200);
      expect(recordAmendment).toHaveBeenCalledOnce();
      expect(recordAmendment.mock.calls[0][0]).toMatchObject({
        statuteId: 'BNS',
        sectionNumber: '318',
        newText: 'forged section text',
      });
    });
  });

  it('returns 400 for an incomplete body and does not write', async () => {
    await withApp('admin', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/jrx/jrx-legal-tools/amend/record`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ statuteId: 'BNS' }),
      });
      expect(res.status).toBe(400);
      expect(recordAmendment).not.toHaveBeenCalled();
    });
  });
});
