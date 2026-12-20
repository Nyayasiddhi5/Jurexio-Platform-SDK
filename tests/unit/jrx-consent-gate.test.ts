/**
 * DPDPA consent gate — identity must come from trusted auth context
 * before any client-controlled body/query field, and enforcement
 * returns 403 without calling the route handler.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const checkConsent = vi.fn();

vi.mock('../../src/services/consent-management-service.js', () => ({
  consentManagementService: {
    checkConsent: (...args: unknown[]) => checkConsent(...args),
  },
}));

import { consentGate } from '../../src/middleware/jrx-consent-gate.js';

function fakeRes() {
  const state: { statusCode?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

async function runGate(
  reqInit: Record<string, unknown>,
  opts: { enforce?: boolean } = {},
) {
  const req = {
    method: 'POST',
    url: '/orchestrate',
    originalUrl: '/api/jrx/orchestrate',
    headers: {},
    body: {},
    query: {},
    ...reqInit,
  } as unknown as Request;
  const { res, state } = fakeRes();
  const next = vi.fn() as unknown as NextFunction;
  await consentGate({ purpose: 'ai_processing', enforce: opts.enforce, triggeredBy: 'test-gate' })(
    req,
    res,
    next,
  );
  return { next, state };
}

describe('consentGate', () => {
  beforeEach(() => {
    checkConsent.mockReset();
    checkConsent.mockResolvedValue({ granted: true, status: 'granted', legalBasis: 'consent' });
    delete process.env.NV_DPDPA_CONSENT_ENFORCE;
  });

  it('skips anonymous callers without checking consent', async () => {
    const { next } = await runGate({});
    expect(checkConsent).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('uses req.user.id even when the body tries to spoof a different userId', async () => {
    await runGate({
      user: { id: 'trusted-user', orgId: 'org-1' },
      body: { userId: 'attacker', tenantId: 'org-spoof' },
    });
    expect(checkConsent).toHaveBeenCalledWith(
      'trusted-user',
      'ai_processing',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('synthesises an SDK application principal when no end-user id is present', async () => {
    await runGate({
      sdkContext: { applicationId: 42, organizationId: 7 },
      body: { userId: 'attacker' },
    });
    expect(checkConsent).toHaveBeenCalledWith(
      'sdk:app:42',
      'ai_processing',
      expect.objectContaining({ orgId: '7' }),
    );
  });

  it('returns 403 and does not call next when enforcement is on and consent is missing', async () => {
    checkConsent.mockResolvedValue({ granted: false, status: 'missing', legalBasis: null });
    const { next, state } = await runGate(
      { user: { id: 'u1' } },
      { enforce: true },
    );
    expect(next).not.toHaveBeenCalled();
    expect(state.statusCode).toBe(403);
    expect(state.body).toMatchObject({
      success: false,
      code: 'DPDPA_CONSENT_BREACH',
      purpose: 'ai_processing',
    });
  });

  it('continues in observation mode when consent is missing', async () => {
    checkConsent.mockResolvedValue({ granted: false, status: 'withdrawn', legalBasis: null });
    const { next, state } = await runGate({ user: { id: 'u1' } });
    expect(next).toHaveBeenCalledTimes(1);
    expect(state.statusCode).toBeUndefined();
  });

  it('continues when the consent service throws', async () => {
    checkConsent.mockRejectedValue(new Error('consent store unavailable'));
    const { next } = await runGate({ user: { id: 'u1' } }, { enforce: true });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
