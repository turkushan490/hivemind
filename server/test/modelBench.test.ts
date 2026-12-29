import { describe, expect, it } from 'vitest';
import { avg, extractCode, judgeDecisions, judgeInstructions, judgePlan, longContext, nightlyBenchTick, planSteps, resetNightlyBench, runCodeTests, summarize, toolWhy, TOOL_TASKS, newerTest, nightKinds, type BenchResult, thinkRetryNeeded, levelAfter } from '../src/agent/modelBench.js';

describe('Model test', () => {
  it('R94: the overall score counts every text benchmark, so a vision-only model is not 100%', () => {
    const s = (pct: number) => ({ pct, ms: 1, note: '', sample: '' });
    expect(avg({ vision: s(100) })).toBe(9);
    expect(avg({ vision: s(100), privacy: s(0) })).toBe(9);
    const all = Object.fromEntries(['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax'].map((b) => [b, s(90)]));
    expect(avg(all)).toBe(90);
    expect(avg({ ...all, vision: s(100) })).toBe(91);
    expect(avg({ code: s(100) })).toBe(10);
    expect(avg({})).toBe(0);
  });

  it('runs the model code against the tests in a sandbox', () => {
    const good = extractCode('Here:\n```js\nexport function add(a, b) { return a + b; }\n```');
    expect(runCodeTests(good, 'add', [[[1, 2], 3], [[2, 2], 4]])).toEqual({ passed: 2, total: 2 });
    const bad = runCodeTests('function add(a, b) { return a - b; }', 'add', [[[1, 2], 3]]);
    expect(bad.passed).toBe(0);
    // No escape from the sandbox, and an endless loop is cut off.
    expect(runCodeTests('function f() { return typeof process; }', 'f', [[[], 'undefined']]).passed).toBe(1);
    expect(runCodeTests('function f() { while (true) {} }', 'f', [[[], 1]]).error).toMatch(/timed out/i);
  });

  it('puts the fact at the start of a long context of about the asked size', () => {
    const { text, code } = longContext(3000);
    expect(text.startsWith('Note for later')).toBe(true);
    expect(text).toContain(code);
    expect(text.length).toBeGreaterThan(11_000);
  });

  it('scores tool calls by the right tool and arguments', () => {
    expect(TOOL_TASKS.normal.check([{ name: 'read_file', args: { path: 'notes/todo.md' } }])).toBe(1);
    expect(TOOL_TASKS.normal.check([{ name: 'write_file', args: { path: 'notes/todo.md' } }])).toBe(0);
    expect(TOOL_TASKS.hard.check([
      { name: 'write_file', args: { path: 'src/a.js', content: 'export const a = 1;' } },
      { name: 'write_file', args: { path: 'src/b.js', content: 'export const b = 2;' } },
    ])).toBe(1);
  });

  it('R84: judges a step plan against its checklist, case by case', () => {
    const good = '1. Generate the 6 pictures\n2. Write index.html with a gallery of them\n3. Test that every picture loads (no 404)';
    expect(planSteps(good)).toHaveLength(3);
    expect(judgePlan('normal', good).every((c) => c.ok)).toBe(true);
    const bad = judgePlan('normal', '1. Write index.html\n2. Generate the pictures');
    expect(bad.find((c) => /before the page/.test(c.name))!.ok).toBe(false);
    expect(judgePlan('hard', 'no steps here').every((c) => !c.ok && /no numbered steps/.test(c.why))).toBe(true);
    const mig = '1. Make a backup of the database\n2. ALTER TABLE users ADD COLUMN email\n3. Check the row count matches\n4. If it fails, restore the backup (rollback)';
    expect(judgePlan('hard', mig).every((c) => c.ok)).toBe(true);
  });

  it('R84: decisions and instruction rules say which one was wrong and why', () => {
    const d = judgeDecisions('easy', '1. chat\n2. code\n3. search\n4. search');
    expect(d.map((c) => c.ok)).toEqual([true, true, false, true]);
    expect(d[2].why).toBe('said search');
    expect(judgeInstructions('easy', 'red green blue').every((c) => c.ok)).toBe(true);
    expect(judgeInstructions('easy', 'Red, green and blue.').filter((c) => !c.ok)).toHaveLength(3);
    expect(judgeInstructions('normal', '{"city": "Tokyo", "country": "Japan"}').every((c) => c.ok)).toBe(true);
    expect(judgeInstructions('normal', '```json\n{"city": "Tokyo"}\n```')[0].ok).toBe(false);
    expect(judgeInstructions('hard', '- Turn off the heating at night\n- Use a power strip\n- Wash at 30 degrees\n- Close the curtains\nDONE').every((c) => c.ok)).toBe(true);
  });

  it('R84: tool results say which tool was expected and what was called', () => {
    expect(toolWhy('hard', [{ name: 'write_file', args: { path: 'src/a.js', content: 'export const a = 1;' } }])).toMatch(/multi-tool: only 1 write_file call/);
    expect(toolWhy('normal', [{ name: 'read_file', args: { path: 'todo.md' } }])).toMatch(/wrong path/);
    expect(toolWhy('easy', [{ name: 'search_web', args: { query: 'x' } }])).toMatch(/expected write_file, called search_web/);
  });

  it('R84: strengths and weaknesses lines for the agent', () => {
    const r = summarize({
      tool: 'native',
      tps: 50,
      loadMs: 5000,
      scores: {
        memory: { pct: 100, ms: 1, note: '', sample: '' },
        tools: { pct: 75, ms: 1, note: '', sample: '', cases: [{ name: 't', ok: false, why: 'multi-tool: only 1 write_file call in one answer (wanted 2): x' }] },
        planning: { pct: 25, ms: 1, note: '', sample: '', cases: [{ name: 'p', ok: false, why: 'missing (2 steps)' }] },
      },
    });
    expect(r.strengths).toEqual(expect.arrayContaining(['strong at memory (earlier turns) (100%)', 'fast (50 tok/s)']));
    expect(r.weaknesses.join('|')).toMatch(/weak at planning \(25%\): missing/);
    expect(r.weaknesses).toContain('fails multi-tool calls (several calls in one answer)');
    expect(summarize({ tool: 'text', tps: 5, loadMs: null, scores: { tools: { pct: 20, ms: 1, note: '', sample: '' } } }).weaknesses).toEqual(expect.arrayContaining(['prints tool calls as text instead of calling them', 'slow (5 tok/s)']));
  });

  it('R84: the nightly run tests only what is new (R306: a changed model waits for a person), once a night, never while busy', async () => {
    const full = (model: string, stamp: string): BenchResult => ({ model, at: '2026-12-01', difficulty: 'normal', loadMs: null, firstMs: 1, tps: 10, totalMs: 1, pct: 80, stamp, scores: Object.fromEntries(['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax', 'privacy'].map((b) => [b, { pct: 80, ms: 1, note: '', sample: '' }])) });
    const results = [full('o/same', 's1'), full('o/changed', 'old')];
    expect(newerTest({ 'o/same': 's1', 'o/changed': 'new', 'o/new': 'x' }, results.map((r) => ({ ...r, v: 2 as const }))).map((x) => x.model)).toEqual(['o/changed']);
    expect(nightKinds('o/new', undefined, false)).toBe('all');
    expect(nightKinds('o/same', results[0], false)).toEqual([]);
    const started: string[][] = [];
    let busy = true;
    let open = true;
    const deps = {
      open: () => open,
      night: () => 'n1',
      busy: async () => busy,
      owner: () => ({ id: 'u1', username: 'a', role: 'admin' }) as never,
      models: async () => ({ 'o/x': 's' }),
      start: async (_u: unknown, o: { models?: string[] }) => void started.push(o.models ?? []),
    };
    resetNightlyBench();
    expect(await nightlyBenchTick(deps)).toEqual([]); // a chat / ComfyUI job runs
    busy = false;
    open = false;
    expect(await nightlyBenchTick(deps)).toEqual([]); // outside the window
    open = true;
    expect(await nightlyBenchTick(deps)).toEqual(['o/x']);
    expect(await nightlyBenchTick(deps)).toEqual([]); // once a night
    expect(started).toEqual([['o/x']]);
  });
});

describe('R98: thinking models get room to think', () => {
  const base = { calls: [], timeout: false, stalled: false };
  it('tries again only when it thought until the token limit', () => {
    expect(thinkRetryNeeded({ ...base, thought: 900, hitLimit: true }, { maxTokens: 200 })).toBe(true);
    expect(thinkRetryNeeded({ ...base, thought: 0, hitLimit: true }, { maxTokens: 200 })).toBe(false);
    expect(thinkRetryNeeded({ ...base, thought: 900, hitLimit: false }, { maxTokens: 200 })).toBe(false);
    expect(thinkRetryNeeded({ ...base, thought: 900, hitLimit: true }, { maxTokens: 200, think: false })).toBe(false);
    expect(thinkRetryNeeded({ ...base, timeout: true, thought: 900, hitLimit: true }, { maxTokens: 200 })).toBe(false);
    expect(thinkRetryNeeded({ ...base, calls: [{ name: 'x', args: '' }], thought: 900, hitLimit: true }, { maxTokens: 200 })).toBe(false);
  });
});

describe('R98: results per difficulty', () => {
  it('keeps each difficulty apart and merges benchmarks run later at the same level', () => {
    const s = (pct: number) => ({ pct, ms: 1, note: '', sample: '' });
    const hard = levelAfter(undefined, { code: s(50), chat: s(100) }, 't1', 20);
    expect(hard.scores).toEqual({ code: 50, chat: 100 });
    expect(hard.pct).toBe(15); // (50 + 100) / 10 text benchmarks
    const later = levelAfter(hard, { code: s(100) }, 't2', null);
    expect(later.scores).toEqual({ code: 100, chat: 100 });
    expect(later.tps).toBe(20);
    expect(later.at).toBe('t2');
  });
});

describe('R102: skill prompt + editing it later', () => {
  it('scores keeping the skill and editing the FIRST prompt', async () => {
    const { judgePrompts } = await import('../src/agent/modelBench.js');
    const first = 'PROMPT: masterpiece, best quality, young woman, red hair, reading a book, rainy paris café, night, warm lamps';
    const good = judgePrompts('hard', first, 'PROMPT: masterpiece, best quality, cat, red fur, reading a book, rainy paris café, night, warm lamps');
    expect(good.every((c) => c.ok)).toBe(true);
    const wrong = judgePrompts('hard', first, 'PROMPT: masterpiece, best quality, cat on an old lighthouse, storm at sea, night');
    expect(wrong.find((c) => c.name.includes('lighthouse'))!.ok).toBe(false);
    expect(wrong.find((c) => c.name.includes('kept the rest'))!.ok).toBe(false);
    const kept = judgePrompts('normal', 'Sure! Here it is:\nPROMPT: woman', 'PROMPT: woman, cat');
    expect(kept.find((c) => c.name.includes('one "PROMPT:"'))!.ok).toBe(false);
    expect(kept.find((c) => c.name.includes('now a cat'))!.ok).toBe(false);
  });
});

describe('R104 prompt syntax benchmark', () => {
  it('scores real ComfyUI syntax and catches unescaped names, wrong weights and leaked negatives', async () => {
    const { judgeSyntax } = await import('../src/agent/modelBench.js');
    const good =
      'POSITIVE: masterpiece, best quality, amazing quality, 1girl, solo, lucy \\(cyberpunk\\), edgerunners style, (blue eyes:1.3), neon city, rooftop, night, (crowd:0.7), <lora:cyberpunk_edgerunners:0.8>\nNEGATIVE: lowres, bad hands, text';
    const edit =
      'POSITIVE: masterpiece, best quality, amazing quality, 1girl, solo, lucy \\(cyberpunk\\), edgerunners style, (blue eyes:1.5), neon city, rooftop, night, <lora:cyberpunk_edgerunners:0.6>\nNEGATIVE: lowres, bad hands, text, watermark';
    expect(judgeSyntax('hard', good, edit).every((c) => c.ok)).toBe(true);
    const bad = 'POSITIVE: masterpiece, best quality, amazing quality, a girl is standing, lucy (cyberpunk), ((blue eyes)), lowres, <lora:cyberpunk_edgerunners:0.8>, night\nNEGATIVE: bad hands';
    const failed = judgeSyntax('normal', bad).filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(expect.arrayContaining(['syntax: tags, not sentences', 'syntax: weight syntax (blue eyes:1.3)', 'syntax: brackets balanced, not stacked, weights 0.1–2', 'syntax: escaped name lucy \\(cyberpunk\\)', 'syntax: LoRA tag <lora:cyberpunk_edgerunners:0.8> at the end']));
  });
});
