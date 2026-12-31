import { describe, expect, it } from 'vitest';
import { argsText, connectedLine, duration, mergeRows, refreshFrom, type ExternRow } from './ExternChats';

const row = (id: number, more: Partial<ExternRow> = {}): ExternRow => ({ id, role: 'assistant', text: '', status: 'done', at: 0, ...more });

describe('External tab', () => {
  it('says who is connected, with the numbers of the newest answer', () => {
    expect(connectedLine('Claude Code', [row(1, { model: 'old' }), row(2, { model: 'qwen3.6:35b-a3b-coding', tokensPerSec: 58.2, ms: 147_000 }), row(3, { role: 'tool' })])).toBe(
      'Connected from outside: Claude Code · qwen3.6:35b-a3b-coding · 58 tokens/s · 2 min 27 s',
    );
    expect(connectedLine('Game', [])).toBe('Connected from outside: Game');
    expect([duration(900), duration(3_720_000)]).toEqual(['1 s', '1 h 2 min']);
  });
  it('refreshes from the first running answer and keeps the rest', () => {
    const old = [row(1), row(2, { status: 'running' }), row(3)];
    expect(refreshFrom(old)).toBe(2);
    expect(refreshFrom([row(1), row(4)])).toBe(4);
    expect(refreshFrom([])).toBe(0);
    const next = mergeRows(old, 2, [row(2, { text: 'x' }), row(3), row(5)]);
    expect(next.map((r) => r.id)).toEqual([1, 2, 3, 5]);
    expect(next[0]).toBe(old[0]);
  });
  it('shows what a tool wrote as lines', () => {
    expect(argsText('{"path":"a.txt","content":"x\\ny","n":2}')).toBe('path: a.txt\ncontent: x\ny\nn: 2');
    expect(argsText('{"cut')).toBe('{"cut');
  });
});
