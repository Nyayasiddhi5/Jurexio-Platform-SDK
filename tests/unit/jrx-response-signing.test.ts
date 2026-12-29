/**
 * NSP response signing.
 *
 * `/api/jrx/*` responses to NSP-originated requests are HMAC'd so a
 * partner can detect tampering. Non-NSP traffic, a missing secret, and
 * streaming bodies must not silently look signed.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { nvResponseSigningMiddleware } from '../../src/middleware/jrx-response-signing-middleware.js';

const SECRET = 'response-signing-test-secret-32b';
const ENV_KEYS = [
  'NV_SDK_RESPONSE_SECRET',
  'JRX_SDK_RESPONSE_SECRET',
  'JRX_NSP_RESPONSE_SECRET',
  'NV_NSP_RESPONSE_SECRET',
  'NV_DISABLE_RESPONSE_SIGNING',
] as const;

const savedEnv: Record<string, string | undefined> = {};

function mockReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

function mockRes() {
  const res = {
    headers: {} as Record<string, string>,
    headersSent: false,
    body: undefined as unknown,
    setHeader(name: string, value: string) {
      this.headers[name] = String(value);
    },
    send(body: unknown) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) this.body = chunk;
      this.headersSent = true;
      return this;
    },
    write(chunk: unknown) {
      this.body = chunk;
      return true;
    },
  };
  return res as typeof res & Response;
}

function expectedSignature(timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')}`;
}

describe('nvResponseSigningMiddleware', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.NV_SDK_RESPONSE_SECRET = SECRET;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('does not sign non-NSP traffic', () => {
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    nvResponseSigningMiddleware(mockReq({ origin: 'https://console.example.com' }), res, next);
    res.send('{"ok":true}');
    expect(next).toHaveBeenCalledOnce();
    expect(res.headers['X-JRX-Signature']).toBeUndefined();
  });

  it('signs NSP header traffic over timestamp and body', () => {
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    nvResponseSigningMiddleware(mockReq({ 'x-nsp-client': 'nsp-web' }), res, next);
    const body = '{"answer":"ok"}';
    res.send(body);

    const timestamp = res.headers['X-JRX-Timestamp'];
    expect(res.headers['X-JRX-Signature-Algorithm']).toBe('sha256-ts-body');
    expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(res.headers['X-JRX-Signature']).toBe(expectedSignature(timestamp, body));
  });

  it('treats a matching NSP origin as NSP-originated', () => {
    const res = mockRes();
    nvResponseSigningMiddleware(
      mockReq({ origin: 'https://app.jurexio-citizen.com' }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.send('payload');
    expect(res.headers['X-JRX-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('marks streaming responses unsigned instead of hashing partial chunks', () => {
    const res = mockRes();
    nvResponseSigningMiddleware(
      mockReq({ 'x-nsp-org': 'org-1' }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.write('chunk-1');
    res.end();
    expect(res.headers['X-JRX-Streaming']).toBe('1');
    expect(res.headers['X-JRX-Signature-Algorithm']).toBe('streaming-no-signature');
    expect(res.headers['X-JRX-Signature']).toBeUndefined();
  });

  it('skips signing when the secret is missing or shorter than 32 characters', () => {
    process.env.NV_SDK_RESPONSE_SECRET = 'too-short';
    const res = mockRes();
    nvResponseSigningMiddleware(
      mockReq({ 'x-nsp-tier': 'pro' }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.send('{"ok":true}');
    expect(res.headers['X-JRX-Signature']).toBeUndefined();
  });

  it('skips signing when NV_DISABLE_RESPONSE_SIGNING=1', () => {
    process.env.NV_DISABLE_RESPONSE_SIGNING = '1';
    const res = mockRes();
    const next = vi.fn() as unknown as NextFunction;
    nvResponseSigningMiddleware(mockReq({ 'x-nsp-client': 'nsp-web' }), res, next);
    res.send('{"ok":true}');
    expect(next).toHaveBeenCalledOnce();
    expect(res.headers['X-JRX-Signature']).toBeUndefined();
  });
});
