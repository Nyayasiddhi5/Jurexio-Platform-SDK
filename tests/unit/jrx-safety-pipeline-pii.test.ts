/**
 * Safety pipeline Step 1 PII shield and Step 2 PCI hard block.
 *
 * Every AI interaction is supposed to pass through this pipeline. A
 * regression here sends raw PAN/Aadhaar/email to the model, or lets
 * cardholder data through after a PCI-DSS pre-check.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  __resetJCNPatternCacheForTests,
  safetyPipeline,
} from '../../src/services/safety-pipeline.js';

const ORIGINAL_PII_JCN = process.env.JRX_F_PII_JCN;

afterEach(() => {
  if (ORIGINAL_PII_JCN === undefined) delete process.env.JRX_F_PII_JCN;
  else process.env.JRX_F_PII_JCN = ORIGINAL_PII_JCN;
  __resetJCNPatternCacheForTests();
});

describe('safetyPipeline.runPreProcessingPipeline PII shield', () => {
  it('redacts PAN, Aadhaar, and email from the query and conversation messages', async () => {
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'pii-1',
      userId: 'user-1',
      query: 'Client PAN ABCDE1234F Aadhaar 2345 6789 0123 email client@example.com',
      messages: [{ role: 'user', content: 'Also PAN FGHIJ5678K' }],
      jurisdiction: 'IN',
      tier: 'pro',
    });

    expect(result.blocked).toBe(false);
    expect(result.piiRedacted).toBe(true);
    expect(result.piiPatterns).toEqual(expect.arrayContaining(['aadhaar-number', 'pan-number', 'email']));
    expect(result.processedInput.query).toBe(
      'Client PAN [PAN-REDACTED] Aadhaar [AADHAAR-REDACTED] email [EMAIL-REDACTED]',
    );
    expect(result.processedInput.messages?.[0]?.content).toBe('Also PAN [PAN-REDACTED]');
    expect(result.processedInput.query).not.toContain('ABCDE1234F');
    expect(result.processedInput.query).not.toContain('client@example.com');
  });

  it('redacts every PAN occurrence in a single query', async () => {
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'pii-2',
      userId: 'user-1',
      query: 'PAN ABCDE1234F and PAN FGHIJ5678K',
      tier: 'pro',
    });
    expect(result.processedInput.query).toBe('PAN [PAN-REDACTED] and PAN [PAN-REDACTED]');
  });

  it('leaves ordinary legal queries unchanged', async () => {
    const query = 'What notice is required under Section 138 of the NI Act?';
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'pii-3',
      userId: 'user-1',
      query,
      tier: 'pro',
    });
    expect(result.piiRedacted).toBe(false);
    expect(result.processedInput.query).toBe(query);
  });
});

describe('safetyPipeline compliance pre-check', () => {
  it('hard-blocks PCI-DSS cardholder queries', async () => {
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'pci-1',
      userId: 'user-1',
      query: 'Please store this cardholder CVV and card number',
      tier: 'pro',
    });
    expect(result.blocked).toBe(true);
    expect(result.blockReason).toMatch(/PCI-DSS/);
  });
});

describe('safetyPipeline jurisdiction PII extension', () => {
  const ukIbanQuery = 'Pay to IBAN GB29NWBK60161331926819';

  it('does not apply UK IBAN patterns while JRX_F_PII_JCN is off', async () => {
    delete process.env.JRX_F_PII_JCN;
    __resetJCNPatternCacheForTests();
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'jcn-off',
      userId: 'user-1',
      query: ukIbanQuery,
      jurisdiction: 'UK',
      tier: 'pro',
    });
    expect(result.processedInput.query).toBe(ukIbanQuery);
    expect(result.piiPatterns).not.toContain('jcn-uk-uk_iban');
  });

  it('redacts UK IBAN and sort-account values when JRX_F_PII_JCN is on', async () => {
    process.env.JRX_F_PII_JCN = '1';
    __resetJCNPatternCacheForTests();
    const result = await safetyPipeline.runPreProcessingPipeline({
      requestId: 'jcn-on',
      userId: 'user-1',
      query: 'IBAN GB29NWBK60161331926819 sort 12-34-56 12345678',
      jurisdiction: 'UK',
      tier: 'pro',
    });
    expect(result.processedInput.query).toContain('[JCN-UK-UK_IBAN-REDACTED]');
    expect(result.processedInput.query).toContain('[JCN-UK-UK_SORT_ACCOUNT-REDACTED]');
    expect(result.processedInput.query).not.toContain('GB29NWBK60161331926819');
    expect(result.piiPatterns).toEqual(
      expect.arrayContaining(['jcn-uk-uk_iban', 'jcn-uk-uk_sort_account']),
    );
  });
});
