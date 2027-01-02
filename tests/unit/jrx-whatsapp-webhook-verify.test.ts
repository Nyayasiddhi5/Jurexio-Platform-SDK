/**
 * WhatsApp Meta webhook verification and inbound payload parsing.
 * A mismatched verify token must fail closed and must not echo the challenge.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import {
  parseIncomingWebhook,
  verifyWebhook,
} from '../../src/services/jrx-whatsapp-service.js';

const ENV_KEYS = [
  'JRX_WHATSAPP_TOKEN',
  'JRX_WHATSAPP_PHONE_ID',
  'JRX_WHATSAPP_VERIFY_TOKEN',
] as const;

const savedEnv: Record<string, string | undefined> = {};

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

describe('verifyWebhook', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    delete process.env.JRX_WHATSAPP_TOKEN;
    delete process.env.JRX_WHATSAPP_PHONE_ID;
    delete process.env.JRX_WHATSAPP_VERIFY_TOKEN;
  });

  afterEach(() => {
    restoreEnv();
  });

  it('accepts subscribe mode with the default verify token and returns the challenge', () => {
    expect(verifyWebhook('subscribe', 'jrx-webhook-verify', 'challenge-123')).toEqual({
      valid: true,
      challenge: 'challenge-123',
    });
  });

  it('rejects a wrong verify token without echoing the challenge', () => {
    expect(verifyWebhook('subscribe', 'wrong-token', 'challenge-123')).toEqual({
      valid: false,
      challenge: '',
    });
  });

  it('rejects a non-subscribe hub.mode even when the token matches', () => {
    expect(verifyWebhook('unsubscribe', 'jrx-webhook-verify', 'challenge-123')).toEqual({
      valid: false,
      challenge: '',
    });
  });

  it('requires the configured verify token when WhatsApp credentials are present', () => {
    process.env.JRX_WHATSAPP_TOKEN = 'test-whatsapp-token';
    process.env.JRX_WHATSAPP_PHONE_ID = '100200300';
    process.env.JRX_WHATSAPP_VERIFY_TOKEN = 'custom-verify-token';

    expect(verifyWebhook('subscribe', 'custom-verify-token', 'ok')).toEqual({
      valid: true,
      challenge: 'ok',
    });
    expect(verifyWebhook('subscribe', 'jrx-webhook-verify', 'ok')).toEqual({
      valid: false,
      challenge: '',
    });
  });
});

describe('GET /webhook Meta challenge', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    delete process.env.JRX_WHATSAPP_TOKEN;
    delete process.env.JRX_WHATSAPP_PHONE_ID;
    delete process.env.JRX_WHATSAPP_VERIFY_TOKEN;

    const { default: whatsappRouter } = await import('../../src/routes/jrx-whatsapp-routes.js');
    const app = express();
    app.use('/api/jrx/channels/whatsapp', whatsappRouter);
    server = await new Promise<Server>((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    restoreEnv();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('returns the challenge as plain text when verification succeeds', async () => {
    const res = await fetch(
      `${baseUrl}/api/jrx/channels/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=jrx-webhook-verify&hub.challenge=meta-challenge`,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('meta-challenge');
  });

  it('returns 403 and does not echo the challenge when the token is wrong', async () => {
    const res = await fetch(
      `${baseUrl}/api/jrx/channels/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=meta-challenge`,
    );
    expect(res.status).toBe(403);
    const body = await res.json() as { error?: string };
    expect(body.error).toBe('Verification failed');
    expect(JSON.stringify(body)).not.toContain('meta-challenge');
  });
});

describe('parseIncomingWebhook', () => {
  it('extracts text messages from a Meta webhook payload', () => {
    const messages = parseIncomingWebhook({
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: '100200300' },
            messages: [{
              from: '919999000111',
              id: 'wamid.abc',
              type: 'text',
              text: { body: 'Need a hearing date' },
              timestamp: '1700000000',
            }],
          },
        }],
      }],
    });

    expect(messages).toEqual([{
      from: '919999000111',
      messageId: 'wamid.abc',
      type: 'text',
      text: 'Need a hearing date',
      timestamp: '1700000000',
      phoneNumberId: '100200300',
    }]);
  });

  it('returns an empty list for status-only or malformed payloads', () => {
    expect(parseIncomingWebhook({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.abc', status: 'delivered' }] } }] }],
    })).toEqual([]);
    expect(parseIncomingWebhook(null)).toEqual([]);
    expect(parseIncomingWebhook({})).toEqual([]);
  });
});
