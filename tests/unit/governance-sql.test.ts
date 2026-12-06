/**
 * Governance SQL namespace (JRX-BOOTSTRAP-DEPLOY-PR6).
 *
 * Greenfield RDS writes `jrx_schema`. Legacy RDS stays on `nv_schema` only when
 * `JRX_PG_SCHEMA` says so. These helpers build raw identifiers, so a bad name
 * has to be rejected before it reaches Postgres, and a lookup value has to
 * stay a bound parameter.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_GOVERNANCE_PG_SCHEMA,
  LEGACY_GOVERNANCE_PG_SCHEMA,
  governancePgSchemasForRead,
  resolveGovernancePgSchemaName,
} from '../../shared/pg-governance-namespace.js';
import {
  governanceProtocolRegistryRef,
  governanceSelectOneIdByColumn,
  qualifiedGovernanceTable,
} from '../../src/db/governance-sql.js';

const ORIGINAL_SCHEMA = process.env.JRX_PG_SCHEMA;

afterEach(() => {
  if (ORIGINAL_SCHEMA === undefined) delete process.env.JRX_PG_SCHEMA;
  else process.env.JRX_PG_SCHEMA = ORIGINAL_SCHEMA;
});

interface MockSql {
  strings?: string[];
  values?: unknown[];
  raw?: string;
}

function rawIdentifiers(query: MockSql): string[] {
  return (query.values ?? [])
    .map((value) => (value && typeof value === 'object' && 'raw' in value ? String((value as { raw?: string }).raw ?? '') : ''))
    .filter((part) => part.length > 0);
}

function boundValues(query: MockSql): unknown[] {
  return (query.values ?? []).filter((value) => !(value && typeof value === 'object' && 'raw' in value));
}

describe('resolveGovernancePgSchemaName', () => {
  it('defaults a missing or blank override to jrx_schema', () => {
    delete process.env.JRX_PG_SCHEMA;
    expect(resolveGovernancePgSchemaName()).toBe(DEFAULT_GOVERNANCE_PG_SCHEMA);
    expect(DEFAULT_GOVERNANCE_PG_SCHEMA).toBe('jrx_schema');

    process.env.JRX_PG_SCHEMA = '   ';
    expect(resolveGovernancePgSchemaName()).toBe('jrx_schema');
  });

  it('trims an explicit override and keeps legacy nv_schema when that is the override', () => {
    process.env.JRX_PG_SCHEMA = '  nv_schema  ';
    expect(resolveGovernancePgSchemaName()).toBe(LEGACY_GOVERNANCE_PG_SCHEMA);
  });
});

describe('governancePgSchemasForRead', () => {
  it('probes the active schema first and the legacy schema second', () => {
    delete process.env.JRX_PG_SCHEMA;
    expect(governancePgSchemasForRead()).toEqual(['jrx_schema', 'nv_schema']);

    process.env.JRX_PG_SCHEMA = 'partner_schema';
    expect(governancePgSchemasForRead()).toEqual(['partner_schema', 'nv_schema']);
  });

  it('does not probe jrx_schema when the active schema is already nv_schema', () => {
    process.env.JRX_PG_SCHEMA = 'nv_schema';
    expect(governancePgSchemasForRead()).toEqual(['nv_schema']);
  });
});

describe('qualifiedGovernanceTable', () => {
  it('qualifies the default registry as jrx_schema.protocol_registry', () => {
    delete process.env.JRX_PG_SCHEMA;
    expect(qualifiedGovernanceTable('protocol_registry')).toBe('jrx_schema.protocol_registry');
    expect(governanceProtocolRegistryRef()).toEqual({ raw: 'jrx_schema.protocol_registry' });
  });

  it('follows JRX_PG_SCHEMA for the write target', () => {
    process.env.JRX_PG_SCHEMA = 'nv_schema';
    expect(qualifiedGovernanceTable('protocol_registry')).toBe('nv_schema.protocol_registry');
  });

  it('rejects a schema or table name that is not a single identifier', () => {
    const hostile = [
      'jrx_schema;DROP TABLE protocol_registry',
      'jrx_schema.protocol_registry',
      'jrx-schema',
      '1schema',
      'jrx schema',
      '"jrx_schema"',
    ];
    for (const schema of hostile) {
      process.env.JRX_PG_SCHEMA = schema;
      expect(() => qualifiedGovernanceTable('protocol_registry')).toThrow(/invalid schema name/);
    }

    delete process.env.JRX_PG_SCHEMA;
    for (const table of ['protocol_registry;drop', 'protocol registry', 'protocol-registry', '1table', '']) {
      expect(() => qualifiedGovernanceTable(table)).toThrow(/invalid table name/);
    }
  });
});

describe('governanceSelectOneIdByColumn', () => {
  it('returns an id from the active schema and binds the lookup value', async () => {
    delete process.env.JRX_PG_SCHEMA;
    const payload = "CAP_chat'; DROP TABLE protocol_registry;--";
    let calls = 0;
    const id = await governanceSelectOneIdByColumn(
      async (query) => {
        calls += 1;
        const mocked = query as unknown as MockSql;
        expect(rawIdentifiers(mocked)).toEqual(['jrx_schema.protocol_registry', 'protocol_name']);
        expect(boundValues(mocked)).toEqual([payload]);
        expect((mocked.strings ?? []).join('')).not.toContain(payload);
        expect((mocked.strings ?? []).join('')).toContain('LIMIT 1');
        return { rows: [{ id: 'primary-row' }] };
      },
      'protocol_registry',
      'protocol_name',
      payload,
    );
    expect(id).toBe('primary-row');
    expect(calls).toBe(1);
  });

  it('ignores an empty or non-string id on the active schema', async () => {
    process.env.JRX_PG_SCHEMA = 'nv_schema';
    for (const rows of [[{ id: '' }], [{ id: '   ' }], [{ id: 12 }], [{}], []]) {
      const id = await governanceSelectOneIdByColumn(
        async (query) => {
          expect(rawIdentifiers(query as unknown as MockSql)).toEqual([
            'nv_schema.protocol_registry',
            'protocol_name',
          ]);
          return { rows };
        },
        'protocol_registry',
        'protocol_name',
        'CAP_chat',
      );
      // A whitespace-only id is still a non-empty string, so it is returned.
      // Empty, numeric, and missing ids are not.
      if (rows[0] && (rows[0] as { id?: unknown }).id === '   ') {
        expect(id).toBe('   ');
      } else {
        expect(id).toBeNull();
      }
    }
  });

  it('does not query when the table or column is not a single identifier', async () => {
    delete process.env.JRX_PG_SCHEMA;
    const execute = async () => {
      throw new Error('execute should not run');
    };
    await expect(
      governanceSelectOneIdByColumn(execute, 'protocol_registry;drop', 'protocol_name', 'CAP_chat'),
    ).resolves.toBeNull();
    await expect(
      governanceSelectOneIdByColumn(execute, 'protocol_registry', 'protocol_name;drop', 'CAP_chat'),
    ).resolves.toBeNull();
  });

  it('does not splice a hostile schema override into the executed identifier', async () => {
    process.env.JRX_PG_SCHEMA = 'jrx_schema;DROP TABLE protocol_registry';
    const calls: MockSql[] = [];
    await governanceSelectOneIdByColumn(
      async (query) => {
        calls.push(query as unknown as MockSql);
        return { rows: [{ id: 'legacy-row' }] };
      },
      'protocol_registry',
      'protocol_name',
      'CAP_chat',
    );
    for (const query of calls) {
      const rendered = rawIdentifiers(query).join(' ');
      expect(rendered).not.toContain('DROP');
      expect(rendered).not.toContain(';');
    }
  });

  it('propagates a failure from the active schema instead of swallowing it', async () => {
    process.env.JRX_PG_SCHEMA = 'nv_schema';
    const missing = Object.assign(new Error('relation "nv_schema.protocol_registry" does not exist'), {
      code: '42P01',
    });
    await expect(
      governanceSelectOneIdByColumn(
        async () => {
          throw missing;
        },
        'protocol_registry',
        'protocol_name',
        'CAP_chat',
      ),
    ).rejects.toBe(missing);
  });
});
