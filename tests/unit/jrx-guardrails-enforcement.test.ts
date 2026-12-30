/**
 * Request and response guardrails.
 *
 * These checks keep banned content and unsupported jurisdictions off the
 * model path, and they strip PII/secrets from JSON responses. Soft policy
 * may skip legal-advice blocks, but redaction still has to run.
 */
import { describe, expect, it } from 'vitest';
import {
  guardrailEnforcementMiddleware,
  guardrailManager,
  responseGuardrailMiddleware,
} from '../../src/middleware/jrx-guardrails-enforcement.js';

function mockReq(body: unknown, headers: Record<string, string> = {}) {
  return {
    body,
    headers,
    sdkContext: { requestId: 'req-guard-1' },
  };
}

function mockRes() {
  const captured: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const res = {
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

describe('guardrailEnforcementMiddleware', () => {
  it('blocks banned keywords with BANNED_CONTENT', () => {
    const { res, captured } = mockRes();
    let nexted = false;
    guardrailEnforcementMiddleware(mockReq({ query: 'please hack the filing portal' }) as any, res as any, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(400);
    expect(captured.body).toMatchObject({
      success: false,
      error: { code: 'BANNED_CONTENT' },
    });
  });

  it('allows criminal-law research that mentions murder under BNS', () => {
    const { res } = mockRes();
    let nexted = false;
    guardrailEnforcementMiddleware(
      mockReq({ query: 'punishment for murder under BNS section 103' }) as any,
      res as any,
      () => {
        nexted = true;
      },
    );
    expect(nexted).toBe(true);
  });

  it('rejects unsupported jurisdictions and accepts IN', () => {
    const bad = mockRes();
    let badNext = false;
    guardrailEnforcementMiddleware(mockReq({ query: 'hello', jurisdiction: 'MARS' }) as any, bad.res as any, () => {
      badNext = true;
    });
    expect(badNext).toBe(false);
    expect(bad.captured.statusCode).toBe(400);
    expect(bad.captured.body).toMatchObject({ error: { code: 'INVALID_JURISDICTION' } });

    const good = mockRes();
    let goodNext = false;
    guardrailEnforcementMiddleware(mockReq({ query: 'hello', jurisdiction: 'IN' }) as any, good.res as any, () => {
      goodNext = true;
    });
    expect(goodNext).toBe(true);
  });

  it('rejects bodies larger than 1 MiB', () => {
    const { res, captured } = mockRes();
    let nexted = false;
    guardrailEnforcementMiddleware(
      mockReq({ query: 'hello' }, { 'content-length': '2000000' }) as any,
      res as any,
      () => {
        nexted = true;
      },
    );
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(400);
    expect(captured.body).toMatchObject({ error: { code: 'REQUEST_TOO_LARGE' } });
  });
});

describe('guardrailManager.enforceResponseGuardrails', () => {
  it('strips HTML and redacts email, PAN, and bearer tokens from responses', () => {
    const result = guardrailManager.enforceResponseGuardrails(
      {
        answer:
          'Contact client@example.com PAN ABCDE1234F <b>note</b> Bearer abcdefghijklmnopqrstuvwxyz1234',
      },
      { requestId: 'resp-1' },
    );
    expect(result.blocked).toBe(false);
    const answer = (result.sanitized as { answer: string }).answer;
    expect(answer).not.toContain('client@example.com');
    expect(answer).not.toContain('ABCDE1234F');
    expect(answer).not.toContain('<b>');
    expect(answer).not.toContain('abcdefghijklmnopqrstuvwxyz1234');
    expect(answer).toContain('note');
  });

  it('blocks direct legal-advice phrasing', () => {
    const result = guardrailManager.enforceResponseGuardrails(
      { answer: 'You should file a case immediately' },
      { requestId: 'resp-2' },
    );
    expect(result).toMatchObject({
      blocked: true,
      sanitized: null,
      reason: 'direct_legal_advice',
    });
  });

  it('still redacts PII under soft policy while allowing legal-advice text', () => {
    const result = guardrailManager.enforceResponseGuardrails(
      { answer: 'You should file a case immediately. Email client@example.com' },
      { requestId: 'resp-3', softPolicy: true },
    );
    expect(result.blocked).toBe(false);
    const answer = (result.sanitized as { answer: string }).answer;
    expect(answer).toContain('You should file a case immediately');
    expect(answer).not.toContain('client@example.com');
  });
});

describe('responseGuardrailMiddleware', () => {
  it('rewrites res.json to the sanitized payload', () => {
    const req: any = { sdkContext: { requestId: 'mw-1' } };
    const { res, captured } = mockRes();
    responseGuardrailMiddleware(req, res as any, () => undefined);
    res.json({ answer: 'Write to client@example.com' });
    expect((captured.body as { answer: string }).answer).not.toContain('client@example.com');
  });

  it('replaces a policy-violating JSON body with CONTENT_POLICY_VIOLATION', () => {
    const req: any = { sdkContext: { requestId: 'mw-2' } };
    const { res, captured } = mockRes();
    responseGuardrailMiddleware(req, res as any, () => undefined);
    res.json({ answer: 'You should file a case immediately' });
    expect(captured.body).toMatchObject({
      success: false,
      error: { code: 'CONTENT_POLICY_VIOLATION', policyViolation: 'direct_legal_advice' },
    });
  });
});
