/**
 * Quickstart routes added with the 5.0.0 frontend SDK.
 *
 * The webhook receiver verifies HMAC over the raw body and a 5 minute window,
 * including numeric timestamps the SDK helper rejects. The proxy must inject
 * the server key and must not forward caller credentials.
 */

import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as webhookPost } from '../../../../examples/nsp-web-quickstart/src/app/api/jrx-webhook/route.ts';
import {
  DELETE,
  GET,
  OPTIONS,
  PATCH,
  POST,
  PUT,
} from '../../../../examples/nsp-web-quickstart/src/app/api/jrx-proxy/[...path]/route.ts';

const SECRET = 'jrx_wh_test_secret';
const API_KEY = 'jrx_test_proxy_key';
const BASE = 'https://gateway.jurexio.test/';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const FIVE_MINUTES_MS = 5 * 60 * 1000;

const ORIGINAL_SECRET = process.env.JRX_WEBHOOK_SECRET;
const ORIGINAL_KEY = process.env.JRX_API_KEY;
const ORIGINAL_BASE = process.env.NEXT_PUBLIC_JRX_BASE_URL;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function webhookRequest(headers: Record<string, string>, body: string, onRead?: () => void) {
  return {
    headers: {
      get(name: string) {
        return headers[name.toLowerCase()] ?? null;
      },
    },
    text: async () => {
      onRead?.();
      return body;
    },
  };
}

function proxyRequest(
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  search = '?jurisdiction=IN&jurisdiction=UK',
) {
  let readBody = false;
  return {
    request: {
      method,
      headers: {
        get(name: string) {
          return headers[name.toLowerCase()] ?? null;
        },
      },
      nextUrl: new URL(`http://localhost/api/jrx-proxy/api/jrx/orchestrate${search}`),
      arrayBuffer: async () => {
        readBody = true;
        const bytes = new TextEncoder().encode(body ?? '');
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    },
    wasBodyRead: () => readBody,
  };
}

const PROXY_CTX = { params: { path: ['api', 'jrx', 'orchestrate'] } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreEnv('JRX_WEBHOOK_SECRET', ORIGINAL_SECRET);
  restoreEnv('JRX_API_KEY', ORIGINAL_KEY);
  restoreEnv('NEXT_PUBLIC_JRX_BASE_URL', ORIGINAL_BASE);
});

describe('quickstart webhook receiver', () => {
  beforeEach(() => {
    process.env.JRX_WEBHOOK_SECRET = SECRET;
  });

  it('returns 500 when the secret is missing and does not read the body', async () => {
    delete process.env.JRX_WEBHOOK_SECRET;
    let read = false;

    const res = await webhookPost(webhookRequest({}, '{}', () => {
      read = true;
    }) as never);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'JRX_WEBHOOK_SECRET not configured' });
    expect(read).toBe(false);
  });

  it('returns 400 when the signature or timestamp header is missing', async () => {
    let read = false;
    const res = await webhookPost(webhookRequest({ 'x-jrx-timestamp': NOW.toISOString() }, '{}', () => {
      read = true;
    }) as never);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'missing sig/ts headers' });
    expect(read).toBe(false);
  });

  it('accepts a raw-body HMAC at the 5 minute boundary for ISO and numeric timestamps', async () => {
    const body = '{"event":"orchestration.completed","appId":"app-1","payload":{"orchestrationId":"orch-9"}}';
    const boundary = new Date(NOW.getTime() - FIVE_MINUTES_MS).toISOString();
    const numeric = String(NOW.getTime());
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const iso = await webhookPost(webhookRequest({
      'x-jrx-timestamp': boundary,
      'x-jrx-signature': sign(SECRET, boundary, body),
    }, body) as never);
    const millis = await webhookPost(webhookRequest({
      'x-jrx-timestamp': numeric,
      'x-jrx-signature': sign(SECRET, numeric, body),
    }, body) as never);

    expect(iso.status).toBe(200);
    expect(await iso.json()).toEqual({ ok: true });
    expect(millis.status).toBe(200);
    expect(log).toHaveBeenCalledWith('[jrx-webhook] orchestration.completed:', {
      appId: 'app-1',
      orchestrationId: 'orch-9',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });

  it('rejects a timestamp one millisecond outside the window, including a future one', async () => {
    const body = '{"event":"ping"}';
    const past = new Date(NOW.getTime() - FIVE_MINUTES_MS - 1).toISOString();
    const future = new Date(NOW.getTime() + FIVE_MINUTES_MS + 1).toISOString();

    const pastRes = await webhookPost(webhookRequest({
      'x-jrx-timestamp': past,
      'x-jrx-signature': sign(SECRET, past, body),
    }, body) as never);
    const futureRes = await webhookPost(webhookRequest({
      'x-jrx-timestamp': future,
      'x-jrx-signature': sign(SECRET, future, body),
    }, body) as never);

    expect(pastRes.status).toBe(400);
    expect(await pastRes.json()).toEqual({ error: 'stale timestamp' });
    expect(futureRes.status).toBe(400);
    expect(await futureRes.json()).toEqual({ error: 'stale timestamp' });
  });

  it('rejects unix seconds, an unparseable timestamp, and a signature bound to a different timestamp', async () => {
    const body = '{"event":"ping"}';
    const seconds = String(Math.floor(NOW.getTime() / 1000));
    const fresh = NOW.toISOString();
    const other = new Date(NOW.getTime() - 1000).toISOString();

    const secondsRes = await webhookPost(webhookRequest({
      'x-jrx-timestamp': seconds,
      'x-jrx-signature': sign(SECRET, seconds, body),
    }, body) as never);
    const garbageRes = await webhookPost(webhookRequest({
      'x-jrx-timestamp': 'not-a-time',
      'x-jrx-signature': sign(SECRET, 'not-a-time', body),
    }, body) as never);
    const reboundRes = await webhookPost(webhookRequest({
      'x-jrx-timestamp': fresh,
      'x-jrx-signature': sign(SECRET, other, body),
    }, body) as never);

    expect(secondsRes.status).toBe(400);
    expect(garbageRes.status).toBe(400);
    expect(reboundRes.status).toBe(401);
    expect(await reboundRes.json()).toEqual({ error: 'invalid signature' });
  });

  it('rejects a tampered body, a bare hex digest, and a different-length signature without throwing', async () => {
    const body = '{"event":"ping"}';
    const timestamp = NOW.toISOString();
    const signature = sign(SECRET, timestamp, body);

    const tampered = await webhookPost(webhookRequest({
      'x-jrx-timestamp': timestamp,
      'x-jrx-signature': signature,
    }, `${body} `) as never);
    const bare = await webhookPost(webhookRequest({
      'x-jrx-timestamp': timestamp,
      'x-jrx-signature': signature.slice('sha256='.length),
    }, body) as never);
    const short = await webhookPost(webhookRequest({
      'x-jrx-timestamp': timestamp,
      'x-jrx-signature': 'sha256=abc',
    }, body) as never);

    expect(tampered.status).toBe(401);
    expect(bare.status).toBe(401);
    expect(short.status).toBe(401);
    expect(await short.json()).toEqual({ error: 'invalid signature' });
  });

  it('accepts a signed non-JSON body and does not turn a bad signature into success', async () => {
    const body = 'not-json';
    const timestamp = NOW.toISOString();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const accepted = await webhookPost(webhookRequest({
      'x-jrx-timestamp': timestamp,
      'x-jrx-signature': sign(SECRET, timestamp, body),
    }, body) as never);
    const rejected = await webhookPost(webhookRequest({
      'x-jrx-timestamp': timestamp,
      'x-jrx-signature': `sha256=${'ab'.repeat(32)}`,
    }, body) as never);

    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true });
    expect(log).toHaveBeenCalledWith('[jrx-webhook] event:', undefined);
    expect(rejected.status).toBe(401);
  });
});

describe('quickstart API proxy', () => {
  beforeEach(() => {
    process.env.JRX_API_KEY = API_KEY;
    process.env.NEXT_PUBLIC_JRX_BASE_URL = BASE;
  });

  it('uses one handler for every method', () => {
    expect(GET).toBe(POST);
    expect(PUT).toBe(POST);
    expect(PATCH).toBe(POST);
    expect(DELETE).toBe(POST);
    expect(OPTIONS).toBe(POST);
  });

  it('fails closed when the server key is missing and does not call upstream', async () => {
    delete process.env.JRX_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { request } = proxyRequest('POST', { authorization: 'Bearer attacker' }, '{}');

    const res = await POST(request as never, PROXY_CTX);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'JRX_API_KEY missing on server' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('injects the server key and drops caller credentials and non-allowlisted headers', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { request } = proxyRequest('POST', {
      authorization: 'Bearer attacker',
      cookie: 'session=1',
      'x-api-key': 'attacker-key',
      host: 'evil.example',
      'content-type': 'application/json',
      'x-jrx-correlation-id': 'corr-1',
      'x-jrx-platform': 'jurexio-citizen',
    }, '{"prompt":"bail"}');

    const res = await POST(request as never, PROXY_CTX);

    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.jurexio.test/api/jrx/orchestrate?jurisdiction=IN&jurisdiction=UK');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('x-api-key')).toBe(API_KEY);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-jrx-correlation-id')).toBe('corr-1');
    expect(headers.get('x-jrx-platform')).toBe('jurexio-citizen');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('host')).toBeNull();
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"prompt":"bail"}');
  });

  it('omits the body on GET and strips transport encoding from the upstream response', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 207,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': '99',
        'transfer-encoding': 'chunked',
        'x-jrx-trace-id': 'trace-1',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { request, wasBodyRead } = proxyRequest('GET', { accept: 'text/event-stream' }, undefined, '');

    const res = await GET(request as never, { params: { path: ['api', 'jrx', 'health'] } });

    expect(wasBodyRead()).toBe(false);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get('accept')).toBe('text/event-stream');
    expect(res.status).toBe(207);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('transfer-encoding')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-jrx-trace-id')).toBe('trace-1');
  });
});
