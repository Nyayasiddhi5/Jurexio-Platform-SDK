/**
 * Customer-org header parsing and synthetic fallback.
 *
 * Partner identity arrives as opaque headers. Unsafe charset or a missing
 * header must not crash the request, and must not mint an unbounded id
 * that later lands in logs, cache keys, or tenant filters.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { db } from '../../src/db/index.js';
import {
  resolveCustomerOrg,
  resolveCustomerSessionId,
} from '../../src/services/jrx-customer-org-service.js';

function mkReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

beforeEach(() => {
  vi.mocked(db.execute).mockReset();
  vi.mocked(db.execute).mockResolvedValue({ rows: [] } as never);
});

describe('resolveCustomerSessionId', () => {
  it('returns a trimmed safe session id', () => {
    expect(resolveCustomerSessionId(mkReq({ 'x-customer-session-id': '  thread-9  ' }))).toBe(
      'thread-9',
    );
  });

  it('rejects a missing, blank, or unsafe session id', () => {
    expect(resolveCustomerSessionId(mkReq())).toBeNull();
    expect(resolveCustomerSessionId(mkReq({ 'x-customer-session-id': '   ' }))).toBeNull();
    expect(
      resolveCustomerSessionId(mkReq({ 'x-customer-session-id': 'bad id with spaces' })),
    ).toBeNull();
    expect(
      resolveCustomerSessionId(mkReq({ 'x-customer-session-id': 'x'.repeat(129) })),
    ).toBeNull();
  });
});

describe('resolveCustomerOrg', () => {
  it('returns the synthetic platform default when X-Customer-Org-Id is absent', async () => {
    await expect(resolveCustomerOrg(4, mkReq())).resolves.toMatchObject({
      customerOrgId: 4_000_000,
      externalRef: '__default__',
      isSynthetic: true,
    });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('falls back to the synthetic default when the external ref charset is unsafe', async () => {
    await expect(
      resolveCustomerOrg(4, mkReq({ 'x-customer-org-id': 'org/../../etc' })),
    ).resolves.toMatchObject({
      customerOrgId: 4_000_000,
      externalRef: '__default__',
      isSynthetic: true,
    });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('returns the upserted row when the database accepts the header', async () => {
    vi.mocked(db.execute).mockResolvedValue({
      rows: [{ id: 88, display_name: 'Sharma & Co' }],
    } as never);

    await expect(
      resolveCustomerOrg(
        4,
        mkReq({
          'x-customer-org-id': 'sharma.co',
          'x-customer-org-name': 'Sharma & Co',
          'x-customer-user-id': 'u-1',
          'x-customer-user-email': 'a@example.test',
        }),
      ),
    ).resolves.toEqual({
      customerOrgId: 88,
      customerOrgName: 'Sharma & Co',
      externalRef: 'sharma.co',
      isSynthetic: false,
      customerUserId: 'u-1',
      customerUserEmail: 'a@example.test',
    });
  });

  it('falls back to a synthetic binding when the upsert throws', async () => {
    vi.mocked(db.execute).mockRejectedValue(new Error('relation missing'));

    await expect(
      resolveCustomerOrg(4, mkReq({ 'x-customer-org-id': 'sharma.co' })),
    ).resolves.toMatchObject({
      customerOrgId: 4_000_000,
      externalRef: 'sharma.co',
      isSynthetic: true,
    });
  });
});
