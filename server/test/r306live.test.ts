// R306: what the Model test does this second, and Skip.
import { describe, expect, it, vi } from 'vitest';
import { Live } from '../src/agent/benchLive.js';
import { ladderLengths } from '../src/agent/benchCtx.js';
import { runModel } from '../src/agent/benchRun.js';
import type { BenchItem } from '../src/agent/benchItems.js';

const hooks = vi.hoisted(() => ({ calls: [] as string[], hang: '' }));
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, model: string, _req: unknown, signal: AbortSignal) {
    hooks.calls.push(model);
    yield { type: 'loading' };
    yield { type: 'token', text: 'const x = 1;' };
    if (model === hooks.hang) await new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    yield { type: 'done', outputTokens: 4, genMs: 400 };
  },
  freeGpu: async () => true,
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'fake306', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake.invalid' }],
  allowedModelsOf: async () => ['alpha', 'beta'].map((model) => ({ model, sizeBytes: 1e9, modifiedAt: '2026-12-01' })),
}));
vi.mock('../src/services/routerStatus.js', async (orig) => ({ ...(await orig<typeof import('../src/services/routerStatus.js')>()), routerStatus: async () => null }));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({ ...(await orig<typeof import('../src/services/modelTypeTags.js')>()), onlineInfo: () => ({}), typeTagsOf: () => [] }));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

describe('live activity', () => {
  it('follows one call: turn, loading, thinking, writing, checking; and how long nothing was heard', () => {
    let t = 0;
    const l = new Live('o/a', { sizeBytes: 5e9 }, () => t);
    l.question({ bench: 'build3d', nr: 14, of: 31 });
    l.on({ type: 'call', limitMs: 300_000 });
    expect(l.view()).toMatchObject({ doing: 'waiting', limitMs: 300_000 });
    l.on({ type: 'loading' });
    t = 70_000;
    expect(l.view()).toMatchObject({ doing: 'loading', doingMs: 70_000, quietMs: 70_000 });
    l.on({ type: 'thinking', text: 'hmm '.repeat(10) });
    t = 72_000;
    l.on({ type: 'token', text: 'a\nb\nc\nd\ne\nf' });
    expect(l.view()).toMatchObject({ doing: 'writing', tail: 'b\nc\nd\ne\nf', quietMs: 0, tokens: 13, tps: 6.5, question: { nr: 14, of: 31, ms: 72_000 } });
    l.answered();
    expect(l.view().doing).toBe('building');
  });

  it('numbers every question, long texts too', async () => {
    const item = (id: string): BenchItem => ({ id, bench: 'chat', level: 'easy', asked: id, expected: '', run: async (ask) => (await ask({ maxTokens: 1, messages: [] }), { points: 1, max: 1, why: '' }), ref: async () => ({ text: '', calls: [] }) });
    const seen: string[] = [];
    await runModel([item('a'), item('b')], { ask: async () => ({ text: '', calls: [] }), now: () => 0, stop: () => false, question: (q) => seen.push(`${q.bench} ${q.nr}/${q.of}`), ctx: { maxCtx: 4096, fits: async () => true } });
    const of = 2 + ladderLengths(4096, {}).length;
    expect(seen.slice(0, 3)).toEqual([`chat 1/${of}`, `chat 2/${of}`, `long 3/${of}`]);
  });

  it('shows the running question, and Skip goes on with the next model', async () => {
    const { db } = await import('../src/db/index.js');
    db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u306', 'bench306', 'x', 'admin')").run();
    const m = await import('../src/agent/modelBench.js');
    hooks.hang = 'fake306/alpha';
    await m.startBench({ id: 'u306', username: 'bench306', role: 'admin' } as never, { benchmarks: ['instructions'] });
    await vi.waitFor(() => expect(m.benchLive().lanes[0]).toMatchObject({ model: 'fake306/alpha', doing: 'writing', tail: 'const x = 1;', question: { nr: 1 } }));
    m.skipBenchModel(0);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(m.getBench().results.map((r) => r.model)).toContain('fake306/beta');
    expect(m.getBench().results.map((r) => r.model)).not.toContain('fake306/alpha');
    expect(hooks.calls.filter((c) => c === 'fake306/alpha')).toHaveLength(1);
    expect(m.benchLive().lanes).toEqual([]);
  });
});
