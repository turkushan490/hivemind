import type { Problem } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { groupRows, rowIds } from './pages/problemGroups';
import { chunkAddress, decideReload, isStaleChunk } from './staleChunk';

/** R219: notices in a row are one card; a stale page file after an update reloads the page once, never in a loop. */
const p = (id: number, message: string, level?: 'notice' | 'problem', source: Problem['source'] = 'provider'): Problem => ({
  id,
  at: `2026-12-27 10:00:${String(id).padStart(2, '0')}`,
  source,
  message,
  seen: false,
  ...(level && { level }),
});

describe('R219 grouping', () => {
  it('the same notice in a row (same source and text) is one group with first and last time; problems never group', () => {
    // Newest first, as the server sends it.
    const list = [p(9, 'GPU priority: Moved a', 'notice'), p(8, 'GPU priority: Moved a', 'notice'), p(7, 'GPU priority: Moved a', 'notice'), p(6, 'broke'), p(5, 'broke'), p(4, 'GPU priority: Moved a', 'notice')];
    const rows = groupRows(list);
    expect(rows.map((r) => r.kind)).toEqual(['group', 'one', 'one', 'one']);
    const g = rows[0];
    if (g.kind !== 'group') throw new Error('group expected');
    expect(g.items.map((x) => x.id)).toEqual([9, 8, 7]);
    expect(g.first).toBe(list[2].at);
    expect(g.last).toBe(list[0].at);
    expect(rowIds(g)).toEqual([9, 8, 7]);
    // Nothing goes missing.
    expect(rows.flatMap(rowIds)).toEqual(list.map((x) => x.id));
  });

  it('another source, another text or a missing level splits a run', () => {
    const rows = groupRows([p(5, 'same', 'notice'), p(4, 'same', 'notice', 'server'), p(3, 'other', 'notice'), p(2, 'same'), p(1, 'same')]);
    expect(rows.map((r) => r.kind)).toEqual(['one', 'one', 'one', 'one', 'one']);
    const two = groupRows([p(2, 'x', 'notice'), p(1, 'x', 'notice')]);
    expect(two).toHaveLength(1);
    expect(two[0].kind === 'group' && two[0].items.length).toBe(2);
  });
});

describe('R219 reload once after an update', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  const err = new TypeError('Failed to fetch dynamically imported module: https://hive.test/assets/Model3dViewer-AbC123.js');

  it('knows a stale page file and its address', () => {
    expect(isStaleChunk(err)).toBe(true);
    expect(isStaleChunk(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isStaleChunk(new Error('Importing a module script failed.'))).toBe(true);
    expect(isStaleChunk(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(chunkAddress(err)).toBe('https://hive.test/assets/Model3dViewer-AbC123.js');
  });

  it('reloads once per failing address; the same address again is never another reload', () => {
    const s = store();
    const a = chunkAddress(err);
    expect(decideReload(a, s, undefined)).toBe('reload');
    expect(decideReload(a, s, undefined)).toBe('again');
    expect(decideReload(a, s, undefined)).toBe('again');
    // A later update with another file may reload once more.
    expect(decideReload('https://hive.test/assets/Model3dViewer-Other.js', s, undefined)).toBe('reload');
  });

  it('never while a recording or an upload runs (and that does not use up the one reload)', () => {
    const s = store();
    expect(decideReload('/assets/x.js', s, 'a recording')).toBe('busy');
    expect(decideReload('/assets/x.js', s, 'an upload')).toBe('busy');
    expect(decideReload('/assets/x.js', s, undefined)).toBe('reload');
  });

  it('a storage that cannot remember means no reload (it could loop)', () => {
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(decideReload('/assets/x.js', broken, undefined)).toBe('again');
  });
});
