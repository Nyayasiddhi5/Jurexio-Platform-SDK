/**
 * Canonical audit hash primitives (NV-AUDIT-HASH-SSoT).
 *
 * Writers and verifiers must recompute the same SHA-256 over a stable
 * payload and a normalised timestamp. Key-order drift or pg timestamptz
 * formatting would make a valid chain look tampered, or hide tampering.
 */
import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS_HASH,
  canonicalizePayload,
  computeAuditHash,
  normalizeAuditCreatedAt,
  stableStringify,
  verifyAuditRecordHash,
} from '../../src/services/jrx-audit-hash.js';

describe('stableStringify', () => {
  it('sorts object keys so jsonb round-trips hash identically', () => {
    expect(stableStringify({ b: 2, a: 1 })).toBe(stableStringify({ a: 1, b: 2 }));
    expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it('recurses into nested objects and arrays without reordering array items', () => {
    expect(stableStringify({ z: [{ b: 1, a: 2 }, 3] })).toBe('{"z":[{"a":2,"b":1},3]}');
  });

  it('serialises primitives with JSON.stringify', () => {
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(4)).toBe('4');
  });
});

describe('canonicalizePayload', () => {
  it('parses JSON strings before stabilising keys', () => {
    expect(canonicalizePayload('{"b":1,"a":2}')).toBe('{"a":2,"b":1}');
  });

  it('returns a non-JSON string unchanged', () => {
    expect(canonicalizePayload('not-json')).toBe('not-json');
  });
});

describe('normalizeAuditCreatedAt', () => {
  it('normalises Date and pg timestamptz strings to the same ISO UTC instant', () => {
    const iso = '2026-10-20T16:45:40.000Z';
    expect(normalizeAuditCreatedAt(new Date(iso))).toBe(iso);
    expect(normalizeAuditCreatedAt('2026-10-20 16:45:40+00')).toBe(iso);
  });
});

describe('computeAuditHash / verifyAuditRecordHash', () => {
  const createdAt = '2026-10-20T16:45:40.000Z';
  const payload = { route: '/api/jrx/chat', status: 200 };

  it('matches the documented SHA-256 formula', () => {
    const expected = createHash('sha256')
      .update(
        `evt-1\x00${AUDIT_GENESIS_HASH}\x00sdk.request\x00${stableStringify(payload)}\x00${createdAt}`,
      )
      .digest('hex');

    expect(
      computeAuditHash('evt-1', AUDIT_GENESIS_HASH, 'sdk.request', payload, createdAt),
    ).toBe(expected);
  });

  it('accepts a record whose stored hash matches the recomputed digest', () => {
    const record_hash = computeAuditHash(
      'evt-1',
      AUDIT_GENESIS_HASH,
      'sdk.request',
      payload,
      createdAt,
    );
    expect(
      verifyAuditRecordHash({
        id: 'evt-1',
        event_type: 'sdk.request',
        payload,
        previous_hash: AUDIT_GENESIS_HASH,
        record_hash,
        created_at: createdAt,
      }),
    ).toBe(true);
  });

  it('rejects a tampered payload even when other fields are unchanged', () => {
    const record_hash = computeAuditHash(
      'evt-1',
      AUDIT_GENESIS_HASH,
      'sdk.request',
      payload,
      createdAt,
    );
    expect(
      verifyAuditRecordHash({
        id: 'evt-1',
        event_type: 'sdk.request',
        payload: { route: '/api/jrx/chat', status: 500 },
        previous_hash: AUDIT_GENESIS_HASH,
        record_hash,
        created_at: createdAt,
      }),
    ).toBe(false);
  });

  it('treats a legacy row with no stored hash as unverifiable-but-pass', () => {
    expect(
      verifyAuditRecordHash({
        id: 'legacy',
        event_type: 'sdk.request',
        payload,
        previous_hash: AUDIT_GENESIS_HASH,
        record_hash: '',
        created_at: createdAt,
      }),
    ).toBe(true);
  });
});
