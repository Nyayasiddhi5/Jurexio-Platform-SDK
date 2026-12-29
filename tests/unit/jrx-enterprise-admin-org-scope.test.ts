/**
 * JRX-ENT-ADMIN-ORG-SCOPE-001 — org_admin writes stay inside the caller org.
 *
 * PATCH /organizations/:id, POST /users, PATCH /users/:id, and
 * PATCH /users/:id/role previously accepted any path or body id after the
 * org_admin role check, so one firm's admin could rewrite another firm's
 * org row or deactivate / re-role that firm's users.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { db } from '../../src/db/index.js';
import enterpriseAdminRoutes from '../../src/routes/jrx-enterprise-admin-routes.js';

const SECRET = process.env.JRX_JWT_SECRET!;

function tokenFor(role: string, organizationId: number): string {
  return jwt.sign(
    { userId: 42, email: `${role}@example.test`, role, organizationId },
    SECRET,
    { expiresIn: '1h' },
  );
}

async function withApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use('/api/jrx/enterprise/admin', enterpriseAdminRoutes);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sqlText(query: unknown): string {
  const q = query as { strings?: string[]; raw?: string };
  if (typeof q?.raw === 'string') return q.raw;
  return (q?.strings ?? []).join(' ');
}

describe('enterprise admin org scope', () => {
  beforeEach(() => {
    (db!.execute as any).mockReset();
    (db!.execute as any).mockResolvedValue({ rows: [] });
  });

  it('rejects an org_admin PATCH of another organization before any UPDATE', async () => {
    const calls: unknown[] = [];
    (db!.execute as any).mockImplementation((query: unknown) => {
      calls.push(query);
      return Promise.resolve({ rows: [{ id: 9, name: 'Victim Org' }] });
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/organizations/9`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFor('org_admin', 7)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'enterprise', isActive: false }),
      });
      expect(resp.status).toBe(403);
    });

    expect(calls.some((query) => sqlText(query).includes('UPDATE nv_organizations'))).toBe(false);
  });

  it('lets an org_admin PATCH their own organization', async () => {
    (db!.execute as any).mockResolvedValue({ rows: [{ id: 7, name: 'Caller Org', tier: 'pro' }] });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/organizations/7`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFor('org_admin', 7)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Caller Org Renamed' }),
      });
      expect(resp.status).toBe(200);
      const body: any = await resp.json();
      expect(body.success).toBe(true);
    });
  });

  it('rejects an org_admin PATCH of a user in another organization', async () => {
    const calls: unknown[] = [];
    (db!.execute as any).mockImplementation((query: unknown) => {
      calls.push(query);
      const text = sqlText(query);
      if (text.includes('SELECT id, role, org_id FROM nv_users')) {
        return Promise.resolve({ rows: [{ id: 99, role: 'user', org_id: 9 }] });
      }
      return Promise.resolve({ rows: [{ id: 99, is_active: false }] });
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/users/99`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFor('org_admin', 7)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isActive: false, role: 'org_admin' }),
      });
      expect(resp.status).toBe(403);
    });

    expect(calls.some((query) => sqlText(query).includes('UPDATE nv_users'))).toBe(false);
  });

  it('rejects an org_admin role change for a user in another organization', async () => {
    const calls: unknown[] = [];
    (db!.execute as any).mockImplementation((query: unknown) => {
      calls.push(query);
      const text = sqlText(query);
      if (text.includes('SELECT id, role, org_id FROM nv_users')) {
        return Promise.resolve({ rows: [{ id: 99, role: 'analyst', org_id: 9 }] });
      }
      return Promise.resolve({ rows: [{ id: 99, role: 'org_admin' }] });
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/users/99/role`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFor('org_admin', 7)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'org_admin' }),
      });
      expect(resp.status).toBe(403);
    });

    expect(calls.some((query) => sqlText(query).includes('UPDATE nv_users SET role'))).toBe(false);
  });

  it('rejects an org_admin creating a user in another organization', async () => {
    const calls: unknown[] = [];
    (db!.execute as any).mockImplementation((query: unknown) => {
      calls.push(query);
      return Promise.resolve({ rows: [] });
    });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/users`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFor('org_admin', 7)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'intruder@example.test',
          password: 'not-a-real-password',
          organizationId: 9,
          role: 'user',
        }),
      });
      expect(resp.status).toBe(403);
    });

    expect(calls.some((query) => sqlText(query).includes('INSERT INTO nv_users'))).toBe(false);
  });

  it('lets a super_admin PATCH another organization', async () => {
    (db!.execute as any).mockResolvedValue({ rows: [{ id: 9, name: 'Victim Org', tier: 'enterprise' }] });

    await withApp(async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/api/jrx/enterprise/admin/organizations/9`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFor('super_admin', 1)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'enterprise' }),
      });
      expect(resp.status).toBe(200);
    });
  });
});
