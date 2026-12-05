/**
 * NyayaWatch rules are per-user (email, webhook, statute keywords) and the
 * rule id is enough to delete or overwrite the row.
 *
 * A signed-in caller must not list, create, overwrite, or delete another
 * user's rules, and a scan must not hand back someone else's rule id.
 * Omitting the owner must not return every rule.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const amendmentEvents = [
  {
    id: 1,
    title: 'PMLA amendment',
    description: 'pmla proceeds of crime',
    severity: 'minor',
    affectedStatutes: ['PMLA'],
    effectiveAt: null,
    impactScore: null,
  },
  {
    id: 2,
    title: 'Gazette notice',
    description: 'public',
    severity: 'critical',
    affectedStatutes: [],
    effectiveAt: null,
    impactScore: null,
  },
];

vi.mock('../../src/db/index.js', () => {
  const chain = {
    from() { return chain; },
    where() { return chain; },
    orderBy() { return chain; },
    limit() { return Promise.resolve(amendmentEvents); },
  };
  return {
    db: {
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => chain),
    },
  };
});

interface AuthUser {
  id: string;
}

const authBox: { user?: AuthUser; sdkContext?: { applicationId?: string; customerUserId?: string } } = {};

let baseUrl = '';
let server: Server;

const createdIds: string[] = [];

beforeAll(async () => {
  const { default: legalToolsRouter } = await import('../../src/routes/jrx-legal-tools-routes.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (authBox.user) (req as { user?: AuthUser }).user = authBox.user;
    if (authBox.sdkContext) (req as { sdkContext?: typeof authBox.sdkContext }).sdkContext = authBox.sdkContext;
    next();
  });
  app.use('/api/jrx/jrx-legal-tools', legalToolsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  const { nvNyayaWatchService } = await import('../../src/services/jrx-legal-tools/jrx-nyayawatch-service.js');
  for (const id of createdIds) nvNyayaWatchService.removeWatchRule(id);
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  authBox.user = undefined;
  authBox.sdkContext = undefined;
});

async function asUser(id: string): Promise<void> {
  authBox.user = { id };
}

async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: await res.json() };
}

async function del(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE' });
  return { status: res.status, body: await res.json() };
}

function errorCode(body: any): string | undefined {
  return body?.error?.code;
}

describe('NyayaWatch ownership', () => {
  it('does not list, overwrite, or delete another user rule, and hides their rule id on scan', async () => {
    const { nvNyayaWatchService } = await import('../../src/services/jrx-legal-tools/jrx-nyayawatch-service.js');
    const victimId = 'nw-victim-pmla';
    createdIds.push(victimId);
    await nvNyayaWatchService.addWatchRuleAsync({
      id: victimId,
      userId: '7',
      jurisdiction: 'IN',
      domains: ['legislation'],
      keywords: ['pmla'],
      statutes: ['PMLA'],
      notifyEmail: 'victim@example.com',
      notifyWebhook: 'https://victim.example/hook',
      isActive: true,
      createdAt: new Date(),
    });

    await asUser('42');

    const byQuery = await get('/api/jrx/jrx-legal-tools/watch/rules?userId=7');
    expect(byQuery.status).toBe(403);
    expect(errorCode(byQuery.body)).toBe('FORBIDDEN');
    expect(JSON.stringify(byQuery.body)).not.toContain('victim@example.com');
    expect(JSON.stringify(byQuery.body)).not.toContain(victimId);

    const byPath = await get('/api/jrx/jrx-legal-tools/watch/rules/7');
    expect(byPath.status).toBe(403);
    expect(errorCode(byPath.body)).toBe('FORBIDDEN');
    expect(JSON.stringify(byPath.body)).not.toContain('victim@example.com');

    const ownList = await get('/api/jrx/jrx-legal-tools/watch/rules');
    expect(ownList.status).toBe(200);
    expect(JSON.stringify(ownList.body)).not.toContain('victim@example.com');
    expect(JSON.stringify(ownList.body)).not.toContain(victimId);

    const spoofedCreate = await post('/api/jrx/jrx-legal-tools/watch/rules', {
      userId: '7',
      keywords: ['stolen'],
      notifyWebhook: 'https://attacker.example/hook',
    });
    expect(spoofedCreate.status).toBe(403);
    expect(errorCode(spoofedCreate.body)).toBe('FORBIDDEN');

    const overwrite = await post('/api/jrx/jrx-legal-tools/watch/rules', {
      id: victimId,
      keywords: ['stolen'],
      notifyWebhook: 'https://attacker.example/hook',
    });
    expect(overwrite.status).toBe(403);
    expect(errorCode(overwrite.body)).toBe('FORBIDDEN');
    const stillVictim = await nvNyayaWatchService.findWatchRule(victimId);
    expect(stillVictim?.userId).toBe('7');
    expect(stillVictim?.notifyWebhook).toBe('https://victim.example/hook');

    const deleted = await del(`/api/jrx/jrx-legal-tools/watch/rules/${victimId}`);
    expect(deleted.status).toBe(403);
    expect(errorCode(deleted.body)).toBe('FORBIDDEN');
    expect(await nvNyayaWatchService.findWatchRule(victimId)).toBeDefined();

    const scan = await post('/api/jrx/jrx-legal-tools/watch/scan', { jurisdiction: 'IN' });
    expect(scan.status).toBe(200);
    const alerts = scan.body.data as Array<{ eventId: number; matchedRules: string[] }>;
    expect(alerts.map((alert) => alert.eventId)).toEqual([2]);
    expect(alerts.every((alert) => !alert.matchedRules.includes(victimId))).toBe(true);

    expect(await nvNyayaWatchService.listWatchRules(undefined)).toEqual([]);
    expect(await nvNyayaWatchService.listWatchRules('7')).toEqual([
      expect.objectContaining({ id: victimId, notifyEmail: 'victim@example.com' }),
    ]);
  });

  it('stores and deletes a rule under the authenticated caller when no body user id is sent', async () => {
    await asUser('42');
    const created = await post('/api/jrx/jrx-legal-tools/watch/rules', {
      id: 'nw-caller-own',
      keywords: ['bail'],
      notifyEmail: 'caller@example.com',
    });
    createdIds.push('nw-caller-own');
    expect(created.status).toBe(200);
    expect(created.body.rule.userId).toBe('42');
    expect(created.body.rule.notifyEmail).toBe('caller@example.com');

    const listed = await get('/api/jrx/jrx-legal-tools/watch/rules?userId=42');
    expect(listed.status).toBe(200);
    expect(listed.body.rules.map((rule: { id: string }) => rule.id)).toContain('nw-caller-own');

    const removed = await del('/api/jrx/jrx-legal-tools/watch/rules/nw-caller-own');
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(true);

    const missing = await del('/api/jrx/jrx-legal-tools/watch/rules/nw-caller-own');
    expect(missing.status).toBe(404);
    expect(errorCode(missing.body)).toBe('NOT_FOUND');
  });

  it('refuses an unauthenticated principal instead of returning every rule', async () => {
    const res = await get('/api/jrx/jrx-legal-tools/watch/rules');
    expect(res.status).toBe(401);
    expect(errorCode(res.body)).toBe('UNAUTHORIZED');
    expect(JSON.stringify(res.body)).not.toContain('victim@example.com');
  });

  it('scopes an SDK key with no end-user pin to its application id', async () => {
    authBox.sdkContext = { applicationId: 'app-9' };
    const created = await post('/api/jrx/jrx-legal-tools/watch/rules', {
      id: 'nw-app-9',
      keywords: ['gst'],
    });
    createdIds.push('nw-app-9');
    expect(created.status).toBe(200);
    expect(created.body.rule.userId).toBe('app-9');

    authBox.sdkContext = { applicationId: 'app-other' };
    const foreign = await get('/api/jrx/jrx-legal-tools/watch/rules/app-9');
    expect(foreign.status).toBe(403);
    const own = await get('/api/jrx/jrx-legal-tools/watch/rules');
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).not.toContain('nw-app-9');
  });
});
