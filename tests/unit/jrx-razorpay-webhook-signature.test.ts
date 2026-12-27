/**
 * Razorpay webhook HMAC verification.
 *
 * Payment routes trust this check before mutating billing state. A missing
 * secret, a truncated signature, or a body mismatch must fail closed
 * without throwing out of the verifier.
 */
import { createHmac } from 'crypto';
import { describe, expect, it } from 'vitest';
import { RazorpayPaymentService } from '../../src/services/razorpay-payment-service.js';

const SECRET = 'whsec_test_only_not_production';
const BODY = '{"event":"payment.captured","payload":{"id":"pay_1"}}';

function sign(body: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

describe('RazorpayPaymentService.verifyWebhookSignature', () => {
  const service = new RazorpayPaymentService();

  it('accepts a matching HMAC-SHA256 hex signature', () => {
    expect(service.verifyWebhookSignature(BODY, sign(BODY), SECRET)).toBe(true);
  });

  it('rejects a signature computed with a different secret', () => {
    expect(service.verifyWebhookSignature(BODY, sign(BODY, 'other-secret'), SECRET)).toBe(
      false,
    );
  });

  it('rejects a signature for a different body', () => {
    expect(service.verifyWebhookSignature(BODY, sign('{"event":"other"}'), SECRET)).toBe(
      false,
    );
  });

  it('fails closed when no webhook secret is configured', () => {
    expect(service.verifyWebhookSignature(BODY, sign(BODY), '')).toBe(false);
  });

  it('returns false instead of throwing on a truncated or non-hex signature', () => {
    expect(service.verifyWebhookSignature(BODY, 'abcd', SECRET)).toBe(false);
    expect(service.verifyWebhookSignature(BODY, 'not-hex', SECRET)).toBe(false);
    expect(service.verifyWebhookSignature(BODY, '', SECRET)).toBe(false);
  });
});
