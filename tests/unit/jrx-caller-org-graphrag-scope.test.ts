import { describe, expect, it } from 'vitest';
import {
  filterGraphResultsByOwnedDocs,
  resolveCallerOrgId,
} from '../../src/utils/jrx-caller-org.js';

describe('resolveCallerOrgId', () => {
  it('prefers JWT organizationId over the baseline org fallback', () => {
    expect(resolveCallerOrgId({ organizationId: 42 })).toBe('42');
    expect(resolveCallerOrgId({ organizationId: '7', orgId: '1' })).toBe('7');
  });

  it('still accepts legacy orgId / org_id when organizationId is absent', () => {
    expect(resolveCallerOrgId({ orgId: 9 })).toBe('9');
    expect(resolveCallerOrgId({ org_id: '11' })).toBe('11');
  });

  it('falls back to org 1 only when no org claim is present', () => {
    expect(resolveCallerOrgId(undefined)).toBe('1');
    expect(resolveCallerOrgId({})).toBe('1');
    expect(resolveCallerOrgId({ organizationId: '' })).toBe('1');
  });
});

describe('filterGraphResultsByOwnedDocs', () => {
  it('drops GraphRAG hits whose documents belong to another caller', () => {
    const scoped = filterGraphResultsByOwnedDocs(
      [
        {
          entityValue: 'Acme Holdings Pvt Ltd',
          connectedDocIds: ['doc_victim_1'],
        },
        {
          entityValue: 'Caller Matter Party',
          connectedDocIds: ['doc_caller_1', 'doc_victim_1'],
        },
      ],
      new Set(['doc_caller_1']),
    );

    expect(scoped).toEqual([
      {
        entityValue: 'Caller Matter Party',
        connectedDocIds: ['doc_caller_1'],
      },
    ]);
  });

  it('returns no hits when the caller owns none of the connected documents', () => {
    expect(
      filterGraphResultsByOwnedDocs(
        [{ entityValue: 'Secret Counterparty', connectedDocIds: ['doc_other'] }],
        new Set(['doc_mine']),
      ),
    ).toEqual([]);
  });
});
