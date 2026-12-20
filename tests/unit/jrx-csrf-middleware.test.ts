/**
 * CSRF / Origin guard on auth mutation routes.
 * Safe methods always pass. Cross-origin POST/PUT/PATCH/DELETE is rejected
 * unless the Origin is allow-listed or matches the request Host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { nvCsrfGuard, nvCsrfHeaders } from '../../src/middleware/jrx-csrf-middleware.js';

function fakeRes() {
  const headers: Record<string, string> = {};
  const res: Partial<Response> & { statusCode?: number; body?: unknown } = {
    setHeader(name: string, value: string) {
      headers[name] = String(value);
      return res as Response;
    },
    status(code: number) {
      res.statusCode = code;
      return res as Response;
    },
    json(payload: unknown) {
      res.body = payload;
      return res as Response;
    },
  };
  return { res: res as Response, headers, state: res };
}

function runGuard(opts: {
  method: string;
  headers?: Record<string, string>;
  path?: string;
}) {
  const req = {
    method: opts.method,
    path: opts.path ?? '/login',
    ip: '127.0.0.1',
    headers: opts.headers ?? {},
  } as unknown as Request;
  const { res, state } = fakeRes();
  const next = vi.fn() as unknown as NextFunction;
  nvCsrfGuard(req, res, next);
  return { req, next, state };
}

describe('nvCsrfGuard', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('allows GET, HEAD, and OPTIONS without an Origin header', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const { next, state } = runGuard({ method });
      expect(next).toHaveBeenCalledTimes(1);
      expect(state.statusCode).toBeUndefined();
    }
  });

  it('allows a mutation from a development localhost origin', () => {
    const { req, next } = runGuard({
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect((req as any).csrfVerified).toBe(true);
  });

  it('allows a mutation whose Origin host matches the request Host', () => {
    const { next } = runGuard({
      method: 'POST',
      headers: { origin: 'https://console.example.test', host: 'console.example.test' },
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('accepts a Referer origin when Origin is absent', () => {
    const { next } = runGuard({
      method: 'PATCH',
      headers: { referer: 'http://localhost:5000/console/login' },
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a cross-origin mutation that is not allow-listed', () => {
    const { next, state } = runGuard({
      method: 'POST',
      headers: { origin: 'https://evil.example', host: 'api.jurexio.test' },
    });
    expect(next).not.toHaveBeenCalled();
    expect(state.statusCode).toBe(403);
    expect(state.body).toMatchObject({
      success: false,
      code: 'CSRF_ORIGIN_REJECTED',
    });
  });

  it('allows a missing Origin outside production and rejects it in production', () => {
    process.env.NODE_ENV = 'test';
    const allowed = runGuard({ method: 'DELETE' });
    expect(allowed.next).toHaveBeenCalledTimes(1);

    process.env.NODE_ENV = 'production';
    const blocked = runGuard({ method: 'DELETE' });
    expect(blocked.next).not.toHaveBeenCalled();
    expect(blocked.state.statusCode).toBe(403);
    expect(blocked.state.body).toMatchObject({
      success: false,
      error: 'CSRF validation failed: missing origin',
    });
  });
});

describe('nvCsrfHeaders', () => {
  it('sets clickjacking and content-type protections', () => {
    const { res, headers } = fakeRes();
    const next = vi.fn();
    nvCsrfHeaders({} as Request, res, next);
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(next).toHaveBeenCalledTimes(1);
  });
});
