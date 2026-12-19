/**
 * NV5 shared auth shim (`src/routes/nv5/_auth.ts`).
 *
 * Workflow and doc-AI routes use `requireSdkKeyStrict` so a missing SDK key
 * cannot fall through to the gateway JWT bypass. Gov, compliance, and
 * internal admin routes use `requireSdkKeyOnly` so a session JWT cannot
 * satisfy an SDK-key contract. Scope checks accept only `*`, `all`, or the
 * exact required scope. `delegateTo` must restore the caller URL when the
 * canonical router declines the rewritten path.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response, Router } from 'express';

const gatewayMock = vi.fn();

vi.mock('../../src/middleware/sdk-gateway.js', () => ({
  sdkGatewayAuth: (req: Request, res: Response, next: NextFunction) => gatewayMock(req, res, next),
}));

import { extractSdkApiKey } from '../../src/middleware/jrx-sdk-auth-header.js';
import {
  delegateTo,
  requireScope,
  requireSdkKeyOnly,
  requireSdkKeyStrict,
} from '../../src/routes/nv5/_auth.js';

const JWT_SHAPED = 'aaa.bbb.ccc';
const SDK_KEY = 'nyv_test_sdk_key_abc123';

interface CapturedResponse {
  status: number;
  body: unknown;
}

function fakeReq(headers: Record<string, string>, extras: Partial<Request> = {}): Request {
  return {
    headers,
    url: '/original',
    ...extras,
  } as unknown as Request;
}

function fakeRes(): { res: Response; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, body: undefined };
  const res = {
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(payload: unknown) {
      captured.body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, captured };
}

function errorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const error = (body as { error?: { code?: string } }).error;
  return error?.code;
}

describe('extractSdkApiKey', () => {
  it('prefers X-API-Key over Authorization Bearer', () => {
    expect(
      extractSdkApiKey(
        fakeReq({
          'x-api-key': `  ${SDK_KEY}  `,
          authorization: 'Bearer other-key',
        }),
      ),
    ).toBe(SDK_KEY);
  });

  it('reads a Bearer token when X-API-Key is absent', () => {
    expect(extractSdkApiKey(fakeReq({ authorization: `Bearer ${SDK_KEY}` }))).toBe(SDK_KEY);
  });

  it('rejects a Bearer header whose token is followed by trailing whitespace', () => {
    // split(/\s+/) keeps a trailing empty segment, so parts.length !== 2.
    expect(extractSdkApiKey(fakeReq({ authorization: `Bearer ${SDK_KEY} ` }))).toBeNull();
  });

  it('ignores query-string credentials and blank headers', () => {
    expect(
      extractSdkApiKey(
        fakeReq(
          { 'x-api-key': '   ', authorization: 'Basic abc' },
          { query: { api_key: SDK_KEY } } as Partial<Request>,
        ),
      ),
    ).toBeNull();
  });
});

describe('requireSdkKeyStrict', () => {
  beforeEach(() => {
    gatewayMock.mockReset();
    gatewayMock.mockImplementation((_req: Request, _res: Response, next: NextFunction) => next());
  });

  it('rejects a missing key with 401 and never calls the gateway', () => {
    const { res, captured } = fakeRes();
    const next = vi.fn();

    requireSdkKeyStrict(fakeReq({}), res, next);

    expect(captured.status).toBe(401);
    expect(errorCode(captured.body)).toBe('API_KEY_MISSING');
    expect(gatewayMock).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('delegates to the gateway once a credential is present', () => {
    const { res } = fakeRes();
    const next = vi.fn();
    const req = fakeReq({ 'x-api-key': SDK_KEY });

    requireSdkKeyStrict(req, res, next);

    expect(gatewayMock).toHaveBeenCalledTimes(1);
    expect(gatewayMock.mock.calls[0]?.[0]).toBe(req);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('requireSdkKeyOnly', () => {
  beforeEach(() => {
    gatewayMock.mockReset();
    gatewayMock.mockImplementation((_req: Request, _res: Response, next: NextFunction) => next());
  });

  it('rejects a missing key with 401 and never calls the gateway', () => {
    const { res, captured } = fakeRes();
    const next = vi.fn();

    requireSdkKeyOnly(fakeReq({}), res, next);

    expect(captured.status).toBe(401);
    expect(errorCode(captured.body)).toBe('API_KEY_MISSING');
    expect(gatewayMock).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a JWT-shaped Bearer before the gateway session bypass', () => {
    const { res, captured } = fakeRes();
    const next = vi.fn();

    requireSdkKeyOnly(fakeReq({ authorization: `Bearer ${JWT_SHAPED}` }), res, next);

    expect(captured.status).toBe(401);
    expect(errorCode(captured.body)).toBe('BEARER_NOT_SDK_KEY');
    expect(gatewayMock).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a JWT-shaped X-API-Key the same way', () => {
    const { res, captured } = fakeRes();
    const next = vi.fn();

    requireSdkKeyOnly(fakeReq({ 'x-api-key': JWT_SHAPED }), res, next);

    expect(captured.status).toBe(401);
    expect(errorCode(captured.body)).toBe('BEARER_NOT_SDK_KEY');
    expect(gatewayMock).not.toHaveBeenCalled();
  });

  it('lets an opaque SDK key through to the gateway', () => {
    const { res } = fakeRes();
    const next = vi.fn();

    requireSdkKeyOnly(fakeReq({ authorization: `Bearer ${SDK_KEY}` }), res, next);

    expect(gatewayMock).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not treat a two-segment or four-segment token as a JWT', () => {
    const next = vi.fn();

    requireSdkKeyOnly(fakeReq({ 'x-api-key': 'aaa.bbb' }), fakeRes().res, next);
    requireSdkKeyOnly(fakeReq({ 'x-api-key': 'aaa.bbb.ccc.ddd' }), fakeRes().res, next);

    expect(gatewayMock).toHaveBeenCalledTimes(2);
  });
});

describe('requireScope', () => {
  function run(scopes: string[] | undefined, required = 'admin', via: 'sdkContext' | 'sdkAppContext' = 'sdkContext') {
    const { res, captured } = fakeRes();
    const next = vi.fn();
    const req = fakeReq({}) as Request & {
      sdkContext?: { scopes?: string[] };
      sdkAppContext?: { scopes?: string[] };
    };
    if (scopes) req[via] = { scopes };
    requireScope(required)(req, res, next);
    return { captured, next };
  }

  it('allows wildcard *, all, or an exact scope match', () => {
    expect(run(['*']).next).toHaveBeenCalledTimes(1);
    expect(run(['all']).next).toHaveBeenCalledTimes(1);
    expect(run(['read', 'admin']).next).toHaveBeenCalledTimes(1);
  });

  it('reads scopes from sdkAppContext when sdkContext is absent', () => {
    expect(run(['admin'], 'admin', 'sdkAppContext').next).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing, empty, or prefix-only scope with 403', () => {
    for (const scopes of [undefined, [], ['administration'], ['read']]) {
      const { captured, next } = run(scopes);
      expect(next).not.toHaveBeenCalled();
      expect(captured.status).toBe(403);
      expect(errorCode(captured.body)).toBe('INSUFFICIENT_SCOPE');
      expect((captured.body as { error?: { message?: string } }).error?.message).toContain('admin');
    }
  });
});

describe('delegateTo', () => {
  it('rewrites the URL for the canonical router and restores it when that router declines', () => {
    const seen: string[] = [];
    const canonical = ((req: Request, _res: Response, next: NextFunction) => {
      seen.push(req.url);
      next();
    }) as unknown as Router;

    const req = fakeReq({});
    req.url = '/api/nv5/voice/synthesize';
    const next = vi.fn();

    delegateTo(canonical, '/synthesize')(req, fakeRes().res, next);

    expect(seen).toEqual(['/synthesize']);
    expect(req.url).toBe('/api/nv5/voice/synthesize');
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBeUndefined();
  });

  it('forwards a canonical-router error after restoring the original URL', () => {
    const err = new Error('canonical failed');
    const canonical = ((_req: Request, _res: Response, next: NextFunction) => {
      next(err);
    }) as unknown as Router;

    const req = fakeReq({});
    req.url = '/caller';
    const next = vi.fn();

    delegateTo(canonical, '/rewritten')(req, fakeRes().res, next);

    expect(req.url).toBe('/caller');
    expect(next).toHaveBeenCalledWith(err);
  });

  it('leaves the rewritten URL in place when the canonical router handles the request', () => {
    const canonical = ((_req: Request, res: Response) => {
      res.status(204).json({ ok: true });
    }) as unknown as Router;

    const req = fakeReq({});
    req.url = '/caller';
    const { res, captured } = fakeRes();
    const next = vi.fn();

    delegateTo(canonical, '/rewritten')(req, res, next);

    expect(req.url).toBe('/rewritten');
    expect(captured.status).toBe(204);
    expect(next).not.toHaveBeenCalled();
  });
});
