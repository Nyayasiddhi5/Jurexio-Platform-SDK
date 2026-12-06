/**
 * Calendar events and email classifications must not be readable without
 * the authenticated owner's user id. A missing owner previously selected
 * every tenant's rows; a matter id or tenant id alone did the same.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/services/jrx-client.js', () => ({
  callJurexio: vi.fn(),
  callJurexioSimple: vi.fn(),
}));

import { db } from '../../../src/db/index.js';
import {
  nvCalendarExtractionService,
  nvEmailClassificationService,
} from '../../../src/services/jrx-orchestration-services.js';

function sqlText(query: { strings?: TemplateStringsArray; values?: unknown[] } | undefined): string {
  if (!query?.strings) return '';
  return query.strings.join('?');
}

describe('calendar and email list ownership', () => {
  beforeEach(() => {
    (db!.execute as ReturnType<typeof import('vitest').vi.fn>).mockClear();
  });

  it('does not query calendar events when the caller id is missing', async () => {
    await expect(nvCalendarExtractionService.getEvents({})).resolves.toEqual([]);
    await expect(nvCalendarExtractionService.getEvents({ matterId: 'matter-9' })).resolves.toEqual([]);
    await expect(nvCalendarExtractionService.getEvents({ tenantId: 'tenant-b', userId: '   ' })).resolves.toEqual([]);
    expect(db!.execute).not.toHaveBeenCalled();
  });

  it('binds calendar reads to the owner and only narrows by matter or tenant', async () => {
    (db!.execute as ReturnType<typeof import('vitest').vi.fn>).mockResolvedValueOnce({ rows: [{ id: 'ev-1' }] });
    const rows = await nvCalendarExtractionService.getEvents({
      userId: 'user-a',
      matterId: 'matter-9',
      tenantId: 'tenant-a',
    });
    expect(rows).toEqual([{ id: 'ev-1' }]);
    const query = (db!.execute as ReturnType<typeof import('vitest').vi.fn>).mock.calls[0][0];
    const text = sqlText(query);
    expect(text).toContain('user_id = ?');
    expect(text).not.toMatch(/WHERE\s+matter_id = \?/i);
    expect(text).not.toMatch(/WHERE\s+tenant_id = \?/i);
    expect(text).not.toMatch(/WHERE\s+status = 'active'\s+ORDER/i);
    expect(query.values).toEqual(['user-a', 'matter-9', 'matter-9', 'tenant-a', 'tenant-a']);
  });

  it('does not query email classifications for another tenant when the caller id is missing', async () => {
    await expect(nvEmailClassificationService.getClassifications()).resolves.toEqual([]);
    await expect(
      nvEmailClassificationService.getClassifications({ tenantId: 'tenant-b', status: 'classified' }),
    ).resolves.toEqual([]);
    expect(db!.execute).not.toHaveBeenCalled();
  });

  it('binds email classification reads to the owner', async () => {
    (db!.execute as ReturnType<typeof import('vitest').vi.fn>).mockResolvedValueOnce({ rows: [] });
    await nvEmailClassificationService.getClassifications({
      userId: 'user-a',
      tenantId: 'tenant-a',
      status: 'classified',
    });
    const query = (db!.execute as ReturnType<typeof import('vitest').vi.fn>).mock.calls[0][0];
    const text = sqlText(query);
    expect(text).toContain('FROM nv_schema.email_classifications');
    expect(text).toContain('user_id = ?');
    expect(text).not.toMatch(/WHERE\s+tenant_id = \?/i);
    expect(query.values).toEqual(['user-a', 'tenant-a', 'tenant-a', 'classified', 'classified']);
  });
});
