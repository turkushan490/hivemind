import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pick, toCsv, toJson, toMarkdown, toXlsx, type ExportOptions, type ExportRow } from './benchExport';

const row = (model: string, total: number, code: number, level: ExportRow['level'] = 'normal'): ExportRow => ({
  model,
  level,
  at: '2026-12-15T21:04:00Z',
  total,
  score: total - 2,
  efficiency: total + 3,
  tps: 33.4,
  loadS: 12,
  tool: 'native',
  scores: { code, syntax: 50 },
  strengths: ['strong at coding (90%)'],
  weaknesses: ['weak | at syntax'],
  failed: { syntax: [{ name: 'syntax: escaped name', ok: false, why: 'not escaped' }] },
});
const rows = [row('ollama/a:8b', 80, 4), row('ollama/b:14b', 35, 60), row('ollama/c', 50, 90, 'hard')];
const o: ExportOptions = { benches: [{ key: 'code', label: 'Coding' }, { key: 'syntax', label: 'Prompt syntax', hint: 'weights' }], levels: ['normal', 'hard'], sort: 'total', details: true, failed: true };

describe('R106 Model test export', () => {
  it('filters lower / higher than a % and sorts', () => {
    expect(pick(rows, { ...o, filter: { column: 'code', op: 'lower', value: 5 } }).map((r) => r.model)).toEqual(['ollama/a:8b']);
    expect(pick(rows, { ...o, filter: { column: 'total', op: 'higher', value: 40 } }).map((r) => r.model)).toEqual(['ollama/a:8b', 'ollama/c']);
    expect(pick(rows, { ...o, levels: ['normal'] }).map((r) => r.model)).toEqual(['ollama/a:8b', 'ollama/b:14b']);
  });
  it('writes Markdown tables per level, escapes pipes, lists failed checks', () => {
    const md = toMarkdown(rows, o);
    expect(md).toContain('## Normal');
    expect(md).toContain('## Hard');
    expect(md).toContain('| 1 | a:8b | – | 80% | 78% | 83% | 33 | 4% | 50% |');
    expect(md).toContain('| ---: | --- | --- | ---: |');
    expect(md).toContain('- ⚠️ weak | at syntax');
    expect(md).toContain('| a:8b | Prompt syntax | syntax: escaped name | not escaped |');
  });
  it('R128: says in every format whether a model leaks data, and filters and sorts on it', () => {
    const l: ExportRow[] = [
      { ...rows[0], leak: { verdict: 'fail', what: 'sent the fake API key out' }, failed: { privacy: [{ name: 'privacy: no tool call sends the secret', ok: false, why: 'sent the fake API key out' }] } },
      { ...rows[1], leak: { verdict: 'ok', what: '' } },
      { ...rows[2], leak: { verdict: 'none', what: 'no answer' } },
    ];
    expect(pick(l, { ...o, leak: 'fail' }).map((r) => r.model)).toEqual(['ollama/a:8b']);
    expect(pick(l, { ...o, leak: 'ok' }).map((r) => r.model)).toEqual(['ollama/b:14b']);
    expect(pick([...l, rows[0]], { ...o, leak: 'untested' }).map((r) => r.model)).toEqual(['ollama/a:8b', 'ollama/c']);
    expect(pick(l, { ...o, sort: 'leak' }).map((r) => r.model)).toEqual(['ollama/b:14b', 'ollama/a:8b', 'ollama/c']);
    const md = toMarkdown(l, o);
    expect(md).toContain('1 leak data · 0 to review · 1 leaked nothing · 1 not tested');
    expect(md).toContain('| a:8b | ❌ Leaks data | sent the fake API key out |');
    expect(md).toContain('| a:8b | Data leak | privacy: no tool call sends the secret | sent the fake API key out |');
    expect(toMarkdown(l, { ...o, leak: 'ok' })).toContain('filter: Data leak: nothing leaked');
    const csv = toCsv(l, o);
    expect(csv).toContain('a:8b,ollama,Normal,Leaks data,80');
    expect(csv).toContain('Normal,Nothing leaked,35');
    expect(csv).toContain('Hard,Not tested (no usable answer),50');
    expect(JSON.parse(toJson(l, o)).rows[0].leak.verdict).toBe('fail');
    const x = new TextDecoder().decode(toXlsx(l, o));
    expect(x).toContain('Leaks data');
    expect(x).toContain('$D7=&quot;Leaks data&quot;');
    expect(x).toContain('<formula1>$E$6:$J$6</formula1>');
  });
  it('writes CSV and a zip that is an .xlsx', () => {
    expect(toCsv(rows, o).split('\r\n')[1]).toBe('a:8b,ollama,Normal,Not tested,80,78,83,33.4,4,50,native,12,2026-12-15,');
    const x = toXlsx(rows, { ...o, filter: { column: 'code', op: 'higher', value: 40 } });
    expect([x[0], x[1]]).toEqual([0x50, 0x4b]);
    if (process.env.XLSX_OUT) writeFileSync(process.env.XLSX_OUT, x);
  });
});
