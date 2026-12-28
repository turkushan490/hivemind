import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentEvalTry } from '@hivemind/shared';
import { AgentModels, ChatNow, numbersOf, RunCard } from './AgentTest';

const t = (o: Partial<AgentEvalTry> = {}): AgentEvalTry => ({ ok: true, calls: 2, promptTokens: 1000, firstMs: 2000, ms: 4000, lines: 3, toolCalls: 1, badCalls: 0, ...o });
const tasks = [{ id: 1, title: 'A short question', say: 'x' }, { id: 4, title: 'Another LoRA', say: 'y' }, { id: 6, title: 'Sprites', say: 'z' }];
const run = { model: 'p/some-model', version: 'v1', startedAt: '2026-01-01T03:00:00Z', tasks: { 1: [t(), t()], 4: [t({ ok: false, why: 'the same LoRAs as before' }), t()], 6: [t({ ok: false, notRun: true, why: 'ComfyUI is not reachable' })] }, changes: ['task 4: pass -> 1 of 2'] };

describe('the Agent tab', () => {
  it('the numbers of a task are the average of its tries', () => {
    expect(numbersOf([t(), t({ calls: 3, promptTokens: 2000, toolCalls: 2, badCalls: 1 })])).toBe('2.5 model calls · 1,500 prompt tokens · first words 2.0 s · 4.0 s in total · 3 lines shown · 2 of 3 tool calls well-formed');
    expect(numbersOf([t({ notRun: true })])).toBe('');
  });
  it('a run shows what passed, what changed, and why a task failed', () => {
    const closed = renderToStaticMarkup(<RunCard run={run} tasks={tasks} open={false} onToggle={() => {}} />);
    expect(closed).toContain('1 of 2 passed');
    expect(closed).toContain('task 4: pass → 1 of 2');
    expect(closed).not.toContain('the same LoRAs as before');
    const open = renderToStaticMarkup(<RunCard run={run} tasks={tasks} open onToggle={() => {}} />);
    expect(open).toContain('The same LoRAs as before');
    expect(open).toContain('ComfyUI is not reachable');
    expect(open).toContain('not run');
  });
  it('says why a job failed in simple words, with what the model said', () => {
    const r = { ...run, tasks: { 1: [t({ ok: false, why: 'no picture was asked for', instead: 'talked', toolCalls: 0, offered: 50, said: 'I will do it.' })] } };
    const out = renderToStaticMarkup(<RunCard run={r} tasks={tasks} open onToggle={() => {}} />);
    expect(out).toContain('No picture was asked for: it only talked about it and used no tool');
    expect(out).toContain('I will do it.');
  });
  it('shows the chat models, the best one, and a tick per model', () => {
    const m = { easy: 'o/small', normal: 'o/mid', hard: 'o/mid' };
    const scores = { 'o/mid': { pct: 70, passed: 13, asked: 20, at: '2026-12-27' } };
    const now = renderToStaticMarkup(<ChatNow st={{ chat: { locked: m, unlocked: m }, scores, useBest: false, best: { id: 'o/mid', pct: 70 } }} onUseBest={() => {}} />);
    expect(now).toContain('70% of the jobs right');
    expect(now).toContain('not tested as agent');
    expect(now).not.toContain('In unlocked chats');
    const list = renderToStaticMarkup(<AgentModels st={{ choices: ['o/small', 'o/mid'], all: false, models: ['o/mid'], scores, status: 'idle' }} isAdmin onTick={() => {}} onTest={() => {}} />);
    expect(list).toContain('All 2 models that can call tools');
    expect(list.match(/Test now/g)).toHaveLength(2);
    expect(list.match(/checked=""/g)).toHaveLength(1);
  });
});
