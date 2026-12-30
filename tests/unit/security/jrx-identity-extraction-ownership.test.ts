/**
 * Identity extraction ownership — a signed-in caller must not read, review,
 * apply, or re-extract another user's government-ID fields by numeric id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { db } from '../../../src/db/index.js';

vi.mock('../../../src/orchestration/jrx-sdk-orchestration-wrapper.js', () => ({
  executeWithFullSafetyRing: vi.fn(),
}));

vi.mock('../../../src/services/field-encryption-service.js', () => ({
  encryptedExpr: vi.fn(() => 'enc'),
}));

import identityExtractionRoutes from '../../../src/routes/jrx-identity-extraction-routes.js';
import { executeWithFullSafetyRing } from '../../../src/orchestration/jrx-sdk-orchestration-wrapper.js';

const SECRET = process.env.JRX_JWT_SECRET!;
const VICTIM_FIELDS = { aadhaarNumber: { value: '999988887777', confidence: 0.99 } };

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
  app.use('/api/jrx/identity', identityExtractionRoutes);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('identity extraction ownership', () => {
  const findFirstExtraction = vi.fn();
  const findFirstDocument = vi.fn();
  const updateReturning = vi.fn();

  beforeEach(() => {
    findFirstExtraction.mockReset();
    findFirstDocument.mockReset();
    updateReturning.mockReset();
    (executeWithFullSafetyRing as unknown as ReturnType<typeof vi.fn>).mockReset();

    (db as any).query = {
      identityExtractions: { findFirst: findFirstExtraction },
      documentParsing: { findFirst: findFirstDocument },
    };
    (db as any).transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db));
    (db as any).update = vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: updateReturning,
        })),
      })),
    }));
    (db as any).execute = vi.fn().mockResolvedValue({ rows: [] });
  });

  it('returns 404 when a caller GETs another user\'s extraction by id', async () => {
    findFirstExtraction.mockResolvedValue({
      id: 42,
      userId: 1,
      documentType: 'aadhaar',
      extractedFields: VICTIM_FIELDS,
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/identity/extractions/42`, {
        headers: { Authorization: `Bearer ${tokenFor(2)}` },
      });
      expect(resp.status).toBe(404);
      const body = await resp.json() as { data?: { extractedFields?: unknown } };
      expect(JSON.stringify(body)).not.toContain('999988887777');
    });
  });

  it('lets the owner GET their own extraction', async () => {
    findFirstExtraction.mockResolvedValue({
      id: 42,
      userId: 1,
      documentType: 'aadhaar',
      extractedFields: VICTIM_FIELDS,
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/identity/extractions/42`, {
        headers: { Authorization: `Bearer ${tokenFor(1)}` },
      });
      expect(resp.status).toBe(200);
      const body = await resp.json() as { data: { extractedFields: typeof VICTIM_FIELDS } };
      expect(body.data.extractedFields.aadhaarNumber.value).toBe('999988887777');
    });
  });

  it('does not review another user\'s extraction', async () => {
    findFirstExtraction.mockResolvedValue({
      id: 42,
      userId: 1,
      extractedFields: VICTIM_FIELDS,
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/identity/extractions/42/review`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFor(2)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ correctedFields: { aadhaarNumber: { value: '000000000000' } } }),
      });
      expect(resp.status).toBe(404);
    });

    expect(updateReturning).not.toHaveBeenCalled();
  });

  it('does not apply another user\'s extraction to a profile', async () => {
    findFirstExtraction.mockResolvedValue({
      id: 42,
      userId: 1,
      extractedFields: VICTIM_FIELDS,
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/identity/extractions/42/apply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFor(2)}` },
      });
      expect(resp.status).toBe(404);
    });

    expect(updateReturning).not.toHaveBeenCalled();
  });

  it('does not extract identity fields from another user\'s parsed document', async () => {
    findFirstDocument.mockResolvedValue({
      id: 9,
      userId: 1,
      extractedText: 'Aadhaar 999988887777 Name Victim',
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/identity/extract`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFor(2)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ documentId: 9, documentType: 'aadhaar' }),
      });
      expect(resp.status).toBe(404);
    });

    expect(executeWithFullSafetyRing).not.toHaveBeenCalled();
  });
});
