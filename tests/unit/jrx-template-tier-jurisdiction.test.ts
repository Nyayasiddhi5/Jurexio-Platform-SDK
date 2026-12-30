/**
 * Shared request gates: template mode, subscription tier, jurisdiction binding.
 *
 * GUIDED mode is Pro+, under-tier callers must be refused, and every AI
 * request needs a jurisdiction profile so drafts do not mix currencies,
 * courts, or statutes.
 */
import { describe, expect, it } from 'vitest';
import {
  getTemplateModePromptClause,
  templateModeMiddleware,
  validateStrictModeOutput,
} from '../../src/middleware/jrx-template-mode-middleware.js';
import { tierGate } from '../../src/middleware/jrx-tier-gate.js';
import {
  buildJurisdictionSystemPromptClause,
  getJurisdictionProfile,
  jurisdictionBindingMiddleware,
} from '../../src/middleware/jrx-jurisdiction-binding-middleware.js';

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

describe('templateModeMiddleware', () => {
  it('defaults to STRICT when no mode is requested', () => {
    const req: any = { body: {}, user: { subscriptionTier: 'solo' } };
    templateModeMiddleware(req, {} as any, () => undefined);
    expect(req.templateMode).toBe('STRICT');
  });

  it('downgrades GUIDED to STRICT for ineligible tiers and allows Pro', () => {
    const solo: any = { body: { template_mode: 'guided' }, user: { subscriptionTier: 'solo' } };
    templateModeMiddleware(solo, {} as any, () => undefined);
    expect(solo.templateMode).toBe('STRICT');

    const pro: any = { body: { template_mode: 'GUIDED' }, user: { subscriptionTier: 'pro' } };
    templateModeMiddleware(pro, {} as any, () => undefined);
    expect(pro.templateMode).toBe('GUIDED');
  });

  it('allows MENTOR for every tier', () => {
    const req: any = { body: { template_mode: 'MENTOR' }, user: { subscriptionTier: 'alpha' } };
    templateModeMiddleware(req, {} as any, () => undefined);
    expect(req.templateMode).toBe('MENTOR');
  });
});

describe('validateStrictModeOutput', () => {
  it('flags restructuring language and leaves a filled template clean', () => {
    expect(validateStrictModeOutput('I have reorganized the clauses')).toEqual([
      'AI reorganized template (STRICT mode prohibits)',
    ]);
    expect(validateStrictModeOutput('Party A shall pay Party B within 15 days.')).toEqual([]);
    expect(getTemplateModePromptClause('STRICT')).toContain('TEMPLATE MODE: STRICT');
  });
});

describe('tierGate', () => {
  const gate = tierGate(['pro']);

  it('returns 401 when the request has no user', () => {
    const { res, captured } = mockRes();
    let nexted = false;
    gate({} as any, res as any, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(401);
  });

  it('returns 403 when the user is below the required tier', () => {
    const { res, captured } = mockRes();
    let nexted = false;
    gate({ user: { subscriptionTier: 'solo' } } as any, res as any, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(captured.statusCode).toBe(403);
    expect(captured.body).toMatchObject({ requiredTier: 'pro', currentTier: 'solo' });
  });

  it('allows enterprise users through a pro gate', () => {
    const { res } = mockRes();
    let nexted = false;
    gate({ user: { subscriptionTier: 'enterprise' } } as any, res as any, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
  });
});

describe('jurisdictionBindingMiddleware', () => {
  it('defaults to India when no jurisdiction is supplied', () => {
    const req: any = { body: {}, query: {}, headers: {} };
    jurisdictionBindingMiddleware(req, {} as any, () => undefined);
    expect(req.jurisdictionProfile).toMatchObject({ code: 'IN', currency: 'INR' });
  });

  it('prefers body jurisdiction over query and header, and accepts UK', () => {
    const req: any = {
      body: { jurisdiction: 'uk' },
      query: { jurisdiction: 'US' },
      headers: { 'x-jrx-jurisdiction': 'SG' },
    };
    jurisdictionBindingMiddleware(req, {} as any, () => undefined);
    expect(req.jurisdictionProfile.code).toBe('UK');
    expect(getJurisdictionProfile('UK').currency).toBe('GBP');
    expect(getJurisdictionProfile('UK').statutes.criminal).toBe(
      'Serious Crime Act 2007 / Criminal Justice Act 2003',
    );
  });

  it('injects the bound currency and statutes into the system prompt clause', () => {
    const clause = buildJurisdictionSystemPromptClause(getJurisdictionProfile('IN'));
    expect(clause).toContain('INR');
    expect(clause).toContain('Bharatiya Nyaya Sanhita');
    expect(clause).toContain('Supreme Court of India');
  });
});
