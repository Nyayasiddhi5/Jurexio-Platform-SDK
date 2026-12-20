/**
 * BIPA §15(b) gate — trusted identity wins, Illinois (or a prior BIPA
 * record) requires written consent, and a missing grant returns 403.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const check = vi.fn();

vi.mock('../../src/services/compliance/jrx-bipa-consent-service.js', () => ({
  bipaConsentService: {
    check: (...args: unknown[]) => check(...args),
  },
}));

import { bipaConsentGate, resolveBipaSubject } from '../../src/middleware/jrx-bipa-consent-gate.js';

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

async function runGate(reqInit: Record<string, unknown>) {
  const req = {
    method: 'POST',
    url: '/voice',
    originalUrl: '/api/jrx/voice',
    headers: {},
    body: {},
    query: {},
    ...reqInit,
  } as unknown as Request;
  const { res, state } = fakeRes();
  const next = vi.fn() as unknown as NextFunction;
  await bipaConsentGate({ biometricType: 'voiceprint', triggeredBy: 'test-bipa' })(req, res, next);
  return { next, state };
}

describe('resolveBipaSubject', () => {
  it('prefers authenticated user identity over SDK context and body', () => {
    const req = {
      user: { id: 'jwt-user' },
      sdkContext: { userId: 'sdk-user', applicationId: 9 },
      body: { userId: 'body-user' },
      query: {},
      headers: {},
    } as unknown as Request;
    expect(resolveBipaSubject(req)).toBe('jwt-user');
  });

  it('falls back to sdk:app when only an application id is present', () => {
    const req = {
      sdkContext: { applicationId: 9 },
      body: { userId: 'body-user' },
      query: {},
      headers: {},
    } as unknown as Request;
    expect(resolveBipaSubject(req)).toBe('sdk:app:9');
  });
});

describe('bipaConsentGate', () => {
  beforeEach(() => {
    check.mockReset();
    check.mockResolvedValue({ granted: false, status: 'missing', record: null });
    delete process.env.NV_BIPA_CONSENT_ENFORCE_ALL;
  });

  it('skips anonymous callers', async () => {
    const { next } = await runGate({ body: { jurisdiction: 'IL' } });
    expect(check).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not enforce for a non-Illinois principal with no prior BIPA record', async () => {
    const { next } = await runGate({
      user: { id: 'u1', jurisdiction: 'US-CA' },
    });
    expect(check).toHaveBeenCalledWith('u1', 'voiceprint');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('blocks an Illinois principal without written consent', async () => {
    const { next, state } = await runGate({
      user: { id: 'u-il' },
      sdkContext: { jurisdiction: 'US-IL' },
    });
    expect(next).not.toHaveBeenCalled();
    expect(state.statusCode).toBe(403);
    expect(state.body).toMatchObject({
      success: false,
      code: 'BIPA_CONSENT_REQUIRED',
      biometricType: 'voiceprint',
      consent_url: '/console/bipa-consent',
    });
  });

  it('treats a prior BIPA record as sticky Illinois residency', async () => {
    check.mockResolvedValue({
      granted: false,
      status: 'revoked',
      record: { id: 'rec-1' },
    });
    const { next, state } = await runGate({ user: { id: 'u-sticky' } });
    expect(next).not.toHaveBeenCalled();
    expect(state.statusCode).toBe(403);
    expect(state.body).toMatchObject({ code: 'BIPA_CONSENT_REQUIRED', status: 'revoked' });
  });

  it('allows an Illinois principal after consent is granted', async () => {
    check.mockResolvedValue({ granted: true, status: 'granted', record: { id: 'rec-2' } });
    const { next } = await runGate({
      user: { id: 'u-il' },
      body: { usState: 'Illinois' },
    });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
