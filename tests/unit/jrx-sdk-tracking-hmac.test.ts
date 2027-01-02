/**
 * Inbound SDK request HMAC on jrx-sdk-tracking-middleware.
 * When a key requires signing and a secret is configured, missing, stale,
 * or forged X-JRX-Signature headers must fail closed.
 */
import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock('../../src/db/index.js', () => ({
  db: { execute: (...args: unknown[]) => executeMock(...args) },
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

const { sdkTrackingMiddleware, invalidateApiKeyCache } = await import(
  '../../src/middleware/jrx-sdk-tracking-middleware.js'
);

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  setHeader: (key: string, value: string) => void;
  status: (code: number) => MockRes;
  json: (payload: unknown) => MockRes;
  on: (event: string, handler: () => void) => MockRes;
}

function mockRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) {
      this.headers[key] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    on() {
      return this;
    },
  };
  return res;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function signRequest(secret: string, method: string, path: string, timestamp: string, body: unknown): string {
  const bodyHash = sha256Hex(typeof body === 'string' ? body : JSON.stringify(body ?? ''));
  const signedString = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  return 'hmac-sha256=' + crypto.createHmac('sha256', secret).update(signedString).digest('hex');
}

function uniqueKey(label: string): string {
  return `nyv_key_${label}_${crypto.randomBytes(6).toString('hex')}`;
}

describe('sdkTrackingMiddleware HMAC validation', () => {
  const secretEnvKeys: string[] = [];

  beforeEach(() => {
    executeMock.mockReset();
  });

  afterEach(() => {
    for (const key of secretEnvKeys) delete process.env[key];
    secretEnvKeys.length = 0;
  });

  function stubKey(rawKey: string, opts: { apiKeyId: string; appId: string; requiresSigning: boolean }): void {
    executeMock.mockResolvedValue({
      rows: [{
        api_key_id: Number(opts.apiKeyId),
        key_prefix: rawKey.slice(0, 12),
        hashed_key: sha256Hex(rawKey),
        requires_signing: opts.requiresSigning,
        app_id: Number(opts.appId),
        org_id: 11,
        app_name: 'hmac-test-app',
        tier: 'enterprise',
      }],
    });
  }

  async function invoke(opts: {
    rawKey: string;
    headers?: Record<string, string>;
    body?: unknown;
    skipSignatureValidation?: boolean;
  }): Promise<{ res: MockRes; nextCalled: boolean; req: Request }> {
    const req = {
      method: 'POST',
      path: '/api/jrx/gateway/chat',
      body: opts.body ?? { prompt: 'hello' },
      headers: {
        'x-api-key': opts.rawKey,
        ...(opts.headers ?? {}),
      },
      ip: '127.0.0.1',
    } as unknown as Request;
    const res = mockRes();
    let nextCalled = false;
    const next: NextFunction = () => {
      nextCalled = true;
    };
    await sdkTrackingMiddleware({ skipSignatureValidation: opts.skipSignatureValidation })(
      req,
      res as unknown as Response,
      next,
    );
    return { res, nextCalled, req };
  }

  it('rejects a signing-required request that omits signature headers', async () => {
    const rawKey = uniqueKey('missing');
    stubKey(rawKey, { apiKeyId: '501', appId: '801', requiresSigning: true });
    process.env.JRX_SDK_SECRET_501 = 'enterprise-secret-missing';
    secretEnvKeys.push('JRX_SDK_SECRET_501');

    const { res, nextCalled } = await invoke({ rawKey });

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ success: false, error: 'Request signature validation failed.' });
    invalidateApiKeyCache(rawKey);
  });

  it('rejects a stale timestamp even when the signature matches that timestamp', async () => {
    const rawKey = uniqueKey('stale');
    stubKey(rawKey, { apiKeyId: '502', appId: '802', requiresSigning: true });
    const secret = 'enterprise-secret-stale';
    process.env.JRX_SDK_SECRET_502 = secret;
    secretEnvKeys.push('JRX_SDK_SECRET_502');

    const staleTs = String(Math.floor(Date.now() / 1000) - 301);
    const body = { prompt: 'hello' };
    const { res, nextCalled } = await invoke({
      rawKey,
      body,
      headers: {
        'x-jrx-timestamp': staleTs,
        'x-jrx-signature': signRequest(secret, 'POST', '/api/jrx/gateway/chat', staleTs, body),
      },
    });

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
    invalidateApiKeyCache(rawKey);
  });

  it('rejects a forged signature of the correct length', async () => {
    const rawKey = uniqueKey('forged');
    stubKey(rawKey, { apiKeyId: '503', appId: '803', requiresSigning: true });
    process.env.JRX_SDK_SECRET_503 = 'enterprise-secret-forged';
    secretEnvKeys.push('JRX_SDK_SECRET_503');

    const ts = String(Math.floor(Date.now() / 1000));
    const forged = 'hmac-sha256=' + 'ab'.repeat(32);
    const { res, nextCalled } = await invoke({
      rawKey,
      headers: {
        'x-jrx-timestamp': ts,
        'x-jrx-signature': forged,
      },
    });

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
    invalidateApiKeyCache(rawKey);
  });

  it('accepts a valid signature and attaches SDK context', async () => {
    const rawKey = uniqueKey('valid');
    stubKey(rawKey, { apiKeyId: '504', appId: '804', requiresSigning: true });
    const secret = 'enterprise-secret-valid';
    process.env.JRX_SDK_SECRET_504 = secret;
    secretEnvKeys.push('JRX_SDK_SECRET_504');

    const ts = String(Math.floor(Date.now() / 1000));
    const body = { prompt: 'hello' };
    const { res, nextCalled, req } = await invoke({
      rawKey,
      body,
      headers: {
        'x-jrx-timestamp': ts,
        'x-jrx-signature': signRequest(secret, 'POST', '/api/jrx/gateway/chat', ts, body),
      },
    });

    expect(nextCalled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(req.nvSdk).toMatchObject({
      appId: '804',
      apiKeyId: '504',
      requiresSigning: true,
      tier: 'enterprise',
    });
    invalidateApiKeyCache(rawKey);
  });

  it('does not require a signature when the key is not marked for signing', async () => {
    const rawKey = uniqueKey('unsigned');
    stubKey(rawKey, { apiKeyId: '505', appId: '805', requiresSigning: false });

    const { nextCalled, req } = await invoke({ rawKey });

    expect(nextCalled).toBe(true);
    expect(req.nvSdk?.requiresSigning).toBe(false);
    invalidateApiKeyCache(rawKey);
  });

  it('honours skipSignatureValidation for signing-required keys', async () => {
    const rawKey = uniqueKey('skip');
    stubKey(rawKey, { apiKeyId: '506', appId: '806', requiresSigning: true });
    process.env.JRX_SDK_SECRET_506 = 'enterprise-secret-skip';
    secretEnvKeys.push('JRX_SDK_SECRET_506');

    const { nextCalled } = await invoke({ rawKey, skipSignatureValidation: true });

    expect(nextCalled).toBe(true);
    invalidateApiKeyCache(rawKey);
  });
});
