/**
 * NV-CONSOLE-JWT-DUAL-001 — dualSdkOrJwt routing.
 * X-API-Key and nyv_* Bearers go through the SDK gateway. Console JWTs
 * and unauthenticated calls go through authenticateToken so a JWT is
 * never treated as an SDK key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const sdkGatewayAuth = vi.fn((_req: Request, _res: Response, next: NextFunction) => next());
const authenticateToken = vi.fn((_req: Request, _res: Response, next: NextFunction) => next());

vi.mock('../../src/middleware/jrx-sdk-gateway.js', () => ({
  sdkGatewayAuth: (...args: [Request, Response, NextFunction]) => sdkGatewayAuth(...args),
}));

vi.mock('../../src/middleware/jrx-auth.js', () => ({
  authenticateToken: (...args: [Request, Response, NextFunction]) => authenticateToken(...args),
}));

import { dualSdkOrJwt } from '../../src/middleware/jrx-dual-auth.js';

function run(headers: Record<string, string>) {
  const req = { headers } as unknown as Request;
  const res = {} as Response;
  const next = vi.fn();
  dualSdkOrJwt(req, res, next);
  return { req, res, next };
}

describe('dualSdkOrJwt routing', () => {
  beforeEach(() => {
    sdkGatewayAuth.mockClear();
    authenticateToken.mockClear();
  });

  it('routes X-API-Key through the SDK gateway even when a JWT Bearer is also present', () => {
    run({
      'x-api-key': 'nyv_key_partner',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig',
    });
    expect(sdkGatewayAuth).toHaveBeenCalledTimes(1);
    expect(authenticateToken).not.toHaveBeenCalled();
  });

  it('routes a nyv_* Bearer through the SDK gateway', () => {
    run({ authorization: 'Bearer nyv_sk_partner' });
    expect(sdkGatewayAuth).toHaveBeenCalledTimes(1);
    expect(authenticateToken).not.toHaveBeenCalled();
  });

  it('routes a Console JWT Bearer through authenticateToken', () => {
    run({ authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.sig' });
    expect(authenticateToken).toHaveBeenCalledTimes(1);
    expect(sdkGatewayAuth).not.toHaveBeenCalled();
  });

  it('routes a missing credential through authenticateToken', () => {
    run({});
    expect(authenticateToken).toHaveBeenCalledTimes(1);
    expect(sdkGatewayAuth).not.toHaveBeenCalled();
  });
});
