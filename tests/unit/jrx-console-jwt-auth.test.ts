/**
 * Console JWT authentication and role gates.
 *
 * These checks sit in front of almost every dashboard route. A regression
 * here is either an auth bypass or a lockout, so the tests cover missing,
 * invalid, and expired tokens, production org fail-closed, role hierarchy,
 * and one-time stream tokens.
 */
import { afterEach, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  authenticateToken,
  generateToken,
  issueStreamToken,
  optionalAuth,
  requireAdmin,
  requireRole,
  roleSatisfies,
} from '../../src/middleware/jrx-auth.js';

const SECRET = process.env.JRX_JWT_SECRET!;

function mockRes() {
  const captured: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const res: any = {
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      captured.body = payload;
      return res;
    },
  };
  return { res, captured };
}

function mockReq(opts: {
  authorization?: string;
  path?: string;
  streamToken?: string;
  user?: { role?: string };
} = {}) {
  return {
    headers: opts.authorization ? { authorization: opts.authorization } : {},
    query: opts.streamToken ? { stream_token: opts.streamToken } : {},
    path: opts.path ?? '/api/jrx/console/me',
    user: opts.user,
  };
}

describe('authenticateToken', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('rejects a missing access token', () => {
    const { res, captured } = mockRes();
    let nexted = false;
    authenticateToken(mockReq() as any, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(401);
    expect(captured.body).toMatchObject({ code: 'AUTH_TOKEN_MISSING' });
  });

  it('rejects an invalid access token', () => {
    const { res, captured } = mockRes();
    authenticateToken(mockReq({ authorization: 'Bearer not-a-jwt' }) as any, res, () => undefined);
    expect(captured.statusCode).toBe(401);
    expect(captured.body).toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
  });

  it('rejects an expired access token', () => {
    const token = jwt.sign(
      { userId: 'u1', email: 'user@example.test', role: 'analyst', organizationId: 7 },
      SECRET,
      { expiresIn: -10 },
    );
    const { res, captured } = mockRes();
    authenticateToken(mockReq({ authorization: `Bearer ${token}` }) as any, res, () => undefined);
    expect(captured.statusCode).toBe(401);
    expect(captured.body).toMatchObject({ code: 'AUTH_TOKEN_EXPIRED' });
  });

  it('attaches the decoded user for a valid token', () => {
    const token = generateToken({
      userId: 'u1',
      email: 'user@example.test',
      role: 'analyst',
      organizationId: 7,
    });
    const req = mockReq({ authorization: `Bearer ${token}` }) as any;
    const { res } = mockRes();
    let nexted = false;
    authenticateToken(req, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(req.user).toMatchObject({
      id: 'u1',
      email: 'user@example.test',
      role: 'analyst',
      organizationId: 7,
    });
  });

  it('fails closed in production when the token has no organizationId', () => {
    process.env.NODE_ENV = 'production';
    const token = jwt.sign(
      { userId: 'u1', email: 'user@example.test', role: 'analyst' },
      SECRET,
      { expiresIn: '1h' },
    );
    const { res, captured } = mockRes();
    let nexted = false;
    authenticateToken(mockReq({ authorization: `Bearer ${token}` }) as any, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(401);
    expect(captured.body).toMatchObject({ code: 'AUTH_ERROR' });
  });

  it('accepts a one-time stream token only on the notifications stream path', () => {
    const jwtToken = generateToken({
      userId: 'u1',
      email: 'user@example.test',
      role: 'analyst',
      organizationId: 7,
    });
    const streamToken = issueStreamToken(jwtToken);

    const denied = mockRes();
    authenticateToken(
      mockReq({ path: '/api/jrx/console/me', streamToken }) as any,
      denied.res,
      () => undefined,
    );
    expect(denied.captured.statusCode).toBe(401);

    const req = mockReq({ path: '/api/jrx/notifications/stream', streamToken }) as any;
    const allowed = mockRes();
    let nexted = false;
    authenticateToken(req, allowed.res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(req.user.email).toBe('user@example.test');

    const replay = mockRes();
    authenticateToken(
      mockReq({ path: '/api/jrx/notifications/stream', streamToken }) as any,
      replay.res,
      () => undefined,
    );
    expect(replay.captured.statusCode).toBe(401);
    expect(replay.captured.body).toMatchObject({ code: 'AUTH_TOKEN_MISSING' });
  });
});

describe('optionalAuth', () => {
  it('continues when the token is missing or invalid', () => {
    const missing = mockReq() as any;
    let nexted = false;
    optionalAuth(missing, mockRes().res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(missing.user).toBeUndefined();

    const invalid = mockReq({ authorization: 'Bearer nope' }) as any;
    nexted = false;
    optionalAuth(invalid, mockRes().res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(invalid.user).toBeUndefined();
  });
});

describe('roleSatisfies and requireRole', () => {
  it('lets a higher-ranked role satisfy a lower gate and isolates sme', () => {
    expect(roleSatisfies('super_admin', ['analyst'])).toBe(true);
    expect(roleSatisfies('analyst', ['manager'])).toBe(false);
    expect(roleSatisfies('sme', ['analyst'])).toBe(false);
    expect(roleSatisfies('sme', ['sme'])).toBe(true);
    expect(roleSatisfies(undefined, ['analyst'])).toBe(false);
  });

  it('returns 401 without a user and 403 when the role is too low', () => {
    const gate = requireRole('manager');
    const missing = mockRes();
    gate(mockReq() as any, missing.res, () => undefined);
    expect(missing.captured.statusCode).toBe(401);
    expect(missing.captured.body).toMatchObject({ code: 'AUTH_REQUIRED' });

    const denied = mockRes();
    gate(mockReq({ user: { role: 'analyst' } }) as any, denied.res, () => undefined);
    expect(denied.captured.statusCode).toBe(403);
    expect(denied.captured.body).toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });

    let nexted = false;
    gate(mockReq({ user: { role: 'org_admin' } }) as any, mockRes().res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
  });

  it('lets admin and super_admin through requireAdmin and denies org_admin', () => {
    const denied = mockRes();
    requireAdmin(mockReq({ user: { role: 'org_admin' } }) as any, denied.res, () => undefined);
    expect(denied.captured.statusCode).toBe(403);
    expect(denied.captured.body).toMatchObject({ code: 'ADMIN_REQUIRED' });

    let nexted = false;
    requireAdmin(mockReq({ user: { role: 'admin' } }) as any, mockRes().res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
  });
});

describe('generateToken', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('refuses to mint a production token without an organizationId', () => {
    process.env.NODE_ENV = 'production';
    expect(() =>
      generateToken({ userId: 'u1', email: 'user@example.test', role: 'analyst' }),
    ).toThrow(/organizationId/);
  });
});
