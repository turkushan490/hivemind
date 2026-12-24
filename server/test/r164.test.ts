// R164: the live view — the user can follow what the AI types (a tool call's code as it streams, each job's and each
// helper's words), batched, joined and capped, and never in a model's messages or on a share page.
import { describe, expect, it } from 'vitest';
import { createStamper, LiveJoin, type Chat, type ChatAttachment, type ChatEvent, type ChatModelSettings, type ChatTurnMessage, type LiveEvent } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { ArgsDecoder, askedLine, LiveBatch, withoutLiveText } from '../src/agent/liveView.js';

const NORMAL: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
  supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
};
const chat = (): Chat => {
  const now = new Date().toISOString();
  return { id: 'c164', title: 'Live', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
};
const msg = (role: ChatTurnMessage['role'], text: string): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: new Date().toISOString() });
async function turn(text: string, d: Partial<ChatAgentDeps> & Pick<ChatAgentDeps, 'stream'>, o: { attachments?: ChatAttachment[]; history?: ChatTurnMessage[] } = {}): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: o.history ?? [], message: msg('user', text), attachments: o.attachments ?? NORMAL, signal: new AbortController().signal }, { settings: () => SETTINGS, ...d })) out.push(ev);
  return out;
}
const lives = (evs: ChatEvent[]) => evs.filter((e): e is LiveEvent => e.type === 'live');
const textOf = (evs: LiveEvent[]) => evs.map((e) => e.text).join('');

describe('R164 — tool call arguments become code as they stream', () => {
  it('decodes JSON strings progressively: real line breaks, escapes split over chunks, \\uXXXX', () => {
    const content = 'line 1\n\t"quoted" \\ back\nCafé ✓ — 😀\nend';
    const raw = JSON.stringify({ project: 'p', path: 'site/index.html', content });
    // Escape-heavy JSON (\u escapes too), cut at every possible point.
    const escaped = raw.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    for (const json of [raw, escaped])
      for (let size = 1; size <= 7; size++) {
        const d = new ArgsDecoder();
        let out = '';
        for (let i = 0; i < json.length; i += size) out += d.push(json.slice(i, i + size)).text;
        expect(out).toBe(`project: p\n${content}`);
        expect(d.file).toBe('site/index.html');
      }
  });
  it('a chunk that ends right after a backslash or inside \\u00 waits for the rest', () => {
    const d = new ArgsDecoder();
    expect(d.push('{"content":"a\\').text).toBe('a');
    expect(d.push('nb\\u00').text).toBe('\nb');
    expect(d.push('e9!"}').text).toBe('é!');
  });
  it('code fields as they are; nested edits keep their keys; arrays of strings belong to their key', () => {
    const d = new ArgsDecoder();
    const out = d.push(JSON.stringify({ path: 'a.js', edits: [{ old_text: 'x = 1', new_text: 'x = 2' }], tags: ['a', 'b'] })).text;
    expect(out).toBe('x = 1\nx = 2\ntags: ab');
  });
  it('says what a running step was asked in plain words, never a whole file', () => {
    const line = askedLine({ project: 'p', path: 'index.html', content: Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\n') });
    expect(line).toMatch(/^project: p · path: index\.html · content: 300 lines \(“row 0 row 1/);
    expect(line.length).toBeLessThanOrEqual(400);
  });
});

describe('R164 — batching, joining and the cap', () => {
  it('at most one event per stream every 200 ms; deltas in between are joined; flush sends the rest', () => {
    let t = 1000;
    const b = new LiveBatch(200, () => t);
    const out: LiveEvent[] = [];
    for (let i = 0; i < 100; i++) {
      out.push(...b.push({ stream: 'job1', kind: 'text', text: `${i},` }));
      out.push(...b.push({ stream: 'job2', kind: 'thinking', text: 'x' }));
      t += 10; // 100 deltas a second per stream
    }
    out.push(...b.flush());
    const j1 = out.filter((e) => e.stream === 'job1');
    expect(j1.length).toBeLessThanOrEqual(7); // 1 s → about 5, plus the first and the flush
    expect(textOf(j1)).toBe(Array.from({ length: 100 }, (_, i) => `${i},`).join(''));
    expect(textOf(out.filter((e) => e.stream === 'job2'))).toBe('x'.repeat(100));
  });
  it('another kind or file in the same stream sends what waited first (nothing mixed up)', () => {
    let t = 0;
    const b = new LiveBatch(200, () => t);
    const out = [...b.push({ stream: 'main', kind: 'code', file: 'a.js', text: 'A' })];
    t = 50;
    out.push(...b.push({ stream: 'main', kind: 'code', file: 'a.js', text: 'B' }), ...b.push({ stream: 'main', kind: 'code', file: 'b.js', text: 'C' }), ...b.flush());
    expect(out.map((e) => `${e.file}:${e.text}`)).toEqual(['a.js:AB', 'b.js:C']);
  });
  it('joins consecutive deltas of a stream and keeps only the newest part, saying it was cut', () => {
    const list: ChatEvent[] = [{ type: 'status', text: 'start' }];
    const j = new LiveJoin(list, 100);
    for (let i = 0; i < 50; i++) {
      j.add({ type: 'live', stream: 'job1', kind: 'text', text: `line ${i}\n`, at: i });
      if (i === 10) list.push({ type: 'tool', name: 'Job 2 · x', status: 'start' });
      j.add({ type: 'live', stream: 'job2', kind: 'code', file: 'g.js', text: 'y' });
    }
    const l1 = lives(list).filter((e) => e.stream === 'job1');
    expect(l1).toHaveLength(1);
    expect(l1[0].text.length).toBeLessThanOrEqual(100);
    expect(l1[0].text.endsWith('line 49\n')).toBe(true);
    expect(l1[0].text.startsWith('line ')).toBe(true); // cut at a line break
    expect(l1[0].cut).toBe(true);
    expect(l1[0].endedAt).toBe(49);
    const l2 = lives(list).filter((e) => e.stream === 'job2');
    expect(l2).toHaveLength(1);
    expect(l2[0].text).toBe('y'.repeat(50));
    expect(l2[0].cut).toBeUndefined();
  });
  it('an older piece of a stream that no longer fits is dropped whole', () => {
    const list: ChatEvent[] = [];
    const j = new LiveJoin(list, 10);
    j.add({ type: 'live', stream: 'main', kind: 'code', file: 'a', text: 'aaaaaa' });
    j.add({ type: 'live', stream: 'main', kind: 'code', file: 'b', text: 'bbbbbbbbbb' });
    expect(lives(list).map((e) => e.file)).toEqual(['b']);
    expect(lives(list)[0].cut).toBe(true);
  });
  it('the stamper gives live text a time but no step and no idle line', () => {
    const stamp = createStamper({ idleMs: 10 });
    stamp({ type: 'tool', name: 'x', status: 'done' }, 0);
    const ev: ChatEvent = { type: 'live', stream: 'job1', kind: 'text', text: 'hi' };
    expect(stamp(ev, 1000)).toEqual([]);
    expect(ev.at).toBe(1000);
    expect(ev.startedAt).toBeUndefined();
  });
});

describe('R164 — what each part types reaches the page with the right key', () => {
  it("a streamed tool call's arguments come as live code of its step and file, decoded", async () => {
    const reqs: ChatRequest[] = [];
    const code = '<h1>Hi</h1>\n<p class="x">ok</p>\n';
    const json = JSON.stringify({ project: 'p', path: 'index.html', content: code });
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      if (reqs.filter((r) => r.tools?.length).length === 1) {
        // OpenAI/Anthropic style: the name first, then the arguments in small pieces.
        yield { type: 'tool_call', index: 0, id: 'w1', name: 'write_file' } as StreamChunk;
        for (let i = 0; i < json.length; i += 5) yield { type: 'tool_call', index: 0, arguments: json.slice(i, i + 5) } as StreamChunk;
      } else yield { type: 'token', text: 'Wrote index.html.' };
      yield { type: 'done', outputTokens: 5 };
    };
    const tools: AgentTool[] = [
      {
        def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } },
        label: (a) => `Writing ${String(a.path)}`,
        run: async () => ({ text: 'Wrote it' }),
      },
    ];
    const evs = await turn('make a page', { stream, tools: () => tools });
    const code1 = lives(evs).filter((e) => e.kind === 'code');
    expect(code1.length).toBeGreaterThan(0);
    expect(code1.every((e) => e.stream === 'main' && e.tool === 'write_file' && e.step === 1)).toBe(true);
    expect(textOf(code1)).toBe(`project: p\n${code}`);
    expect(code1.at(-1)!.file).toBe('index.html');
    // The code comes before the step runs; the step says what it was asked.
    const start = evs.findIndex((e) => e.type === 'tool' && e.status === 'start');
    expect(evs.indexOf(code1.at(-1)!)).toBeLessThan(start);
    expect((evs[start] as Extract<ChatEvent, { type: 'tool' }>).asked).toMatch(/path: index\.html/);
  });

  it("each job's words come as its own stream (job1, job2), not dropped", async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      const sys = String(req.messages[0]?.content ?? '');
      const text = modelId === 'p/plan' && sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","tasks":["fix the menu scrolling","make the game work"]}' : req.messages.some((m) => String(m.content).includes('Your job (2 of 2)')) ? 'JOB-TWO words' : 'JOB-ONE words';
      yield { type: 'thinking', text: 'pondering ' } as StreamChunk;
      for (const part of text.match(/.{1,4}/gs) ?? []) yield { type: 'token', text: part } as StreamChunk;
      yield { type: 'done' };
    };
    const evs = await turn('fix the scrolling and the game', { stream, tools: () => [] });
    expect(evs.some((e) => e.type === 'job' && e.status === 'running')).toBe(true);
    const l = lives(evs);
    expect(textOf(l.filter((e) => e.stream === 'job1' && e.kind === 'text'))).toContain('JOB-ONE words');
    expect(textOf(l.filter((e) => e.stream === 'job2' && e.kind === 'text'))).toContain('JOB-TWO words');
    expect(l.some((e) => e.stream === 'job1' && e.kind === 'thinking')).toBe(true);
    // The jobs' words are no answer text of the turn: only the summary is.
    expect(evs.filter((e) => e.type === 'token').map((e) => (e as { text: string }).text).join('')).not.toMatch(/^JOB-ONE words/);
  });

  it("each helper's text comes as its own stream (helper1, helper2), not only a character count", async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      const sys = String(req.messages[0].content);
      const text = modelId === 'p/plan' ? '{"level":"hard","action":"answer"}' : sys.startsWith('Split the user') ? '{"parts":["layout","css"]}' : /one helper of several/.test(sys) ? `HELPER says ${String(req.messages.at(-1)!.content).split('YOUR PART: ')[1]}` : 'final';
      for (const part of text.match(/.{1,3}/gs) ?? []) yield { type: 'token', text: part } as StreamChunk;
      yield { type: 'done' };
    };
    const evs = await turn('build me a site', { stream }, { attachments: [{ kind: 'mode', id: 'ultra', name: 'Ultra' }] });
    expect(textOf(lives(evs).filter((e) => e.stream === 'helper1'))).toBe('HELPER says layout');
    expect(textOf(lives(evs).filter((e) => e.stream === 'helper2'))).toBe('HELPER says css');
    const start = evs.find((e) => e.type === 'tool' && e.status === 'start' && e.name.startsWith('Helper 1')) as Extract<ChatEvent, { type: 'tool' }>;
    expect(start.asked).toBe('its part: layout');
  });
});

describe('R164 — live text never reaches a model or a share', () => {
  it("a stored turn's live text is never put into the next turn's messages", async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"answer"}' : 'ok' };
      yield { type: 'done' };
    };
    const prev: ChatTurnMessage = {
      ...msg('assistant', 'Made your site.'),
      events: [
        { type: 'live', stream: 'job1', kind: 'text', text: 'LIVE-SECRET-TEXT' },
        { type: 'live', stream: 'main', kind: 'code', file: 'index.html', text: 'LIVE-SECRET-CODE' },
        { type: 'tool', name: 'Writing index.html', status: 'done' },
      ],
    } as ChatTurnMessage;
    const evs = await turn('change the title please', { stream }, { history: [msg('user', 'make a site'), prev] });
    expect(reqs.length).toBeGreaterThan(0);
    expect(JSON.stringify(reqs)).not.toMatch(/LIVE-SECRET/);
    expect(JSON.stringify(evs)).not.toMatch(/LIVE-SECRET/);
  });
  it('a share gets the messages without live text (also in earlier versions)', () => {
    const m = {
      id: 'a',
      role: 'assistant',
      text: 'hi',
      events: [
        { type: 'thinking', text: 'think' },
        { type: 'live', stream: 'job1', kind: 'text', text: 'SECRET' },
        { type: 'token', text: 'hi' },
      ],
      meta: { versions: [{ text: 'old', messages: [{ id: 'b', events: [{ type: 'live', stream: 'main', kind: 'code', text: 'SECRET2' }] }] }] },
    };
    const out = withoutLiveText(m);
    expect(JSON.stringify(out)).not.toMatch(/SECRET/);
    expect(out.events!.map((e) => e.type)).toEqual(['thinking', 'token']);
    expect(m.events).toHaveLength(3); // the stored message itself is left alone
  });
});
