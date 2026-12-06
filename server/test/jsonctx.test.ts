import type { RunEvent } from '@hivemind/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGraph } from '../src/engine/run.js';
import { parseJson, parseJsonLoose } from '../src/nodes/index.js';
import { ollamaAdapter } from '../src/providers/ollama.js';
import { chatFrom } from '../src/services/openaiCompat.js';
import { chain, fakeProvider, node } from './helpers.js';

const M = { providerId: 'p', model: 'm' };
const run = async (graph: Parameters<typeof runGraph>[0], provider: ReturnType<typeof fakeProvider>, chat?: Parameters<typeof runGraph>[5]) => {
  const events: RunEvent[] = [];
  const result = await runGraph(graph, 'q', { resolve: async () => provider, emit: (e) => events.push(e as RunEvent) }, new AbortController().signal, {}, chat);
  return { result, events };
};

describe('JSON mode', () => {
  it('strips fences and normalises the JSON', async () => {
    const p = fakeProvider(() => '```json\n{ "a": 1 }\n```');
    const { result } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true, jsonSchema: '{a:number}' })), p);
    expect(result.final).toBe('{"a":1}');
    expect(p.calls[0].json).toBe(true);
    expect(p.calls[0].messages[0].content).toContain('{a:number}');
  });

  it('repairs bad JSON once', async () => {
    const p = fakeProvider((_, n) => (n === 1 ? '{a: oops' : '{"a":2}'));
    const { result } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true })), p);
    expect(result.final).toBe('{"a":2}');
    expect(p.calls).toHaveLength(2);
    expect(p.calls[1].messages.at(-1)!.content).toMatch(/not valid JSON/);
  });

  it('fails after two bad answers', async () => {
    const p = fakeProvider(() => 'nope');
    const { events } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true })), p);
    expect(events.find((e) => e.type === 'error')?.error).toMatch(/^Invalid JSON after repair/);
  });

  // Night "memory sort" (2026-12-06): the new index.md was longer than the block's 2000 tokens, the JSON was cut off,
  // and the "fix" call had the same 2000 tokens, so it was cut off at the same place: "Invalid JSON after repair".
  const cutter = (fullLength: number) => {
    const calls: { maxTokens?: number; messages: unknown[] }[] = [];
    const full = JSON.stringify({ path: 'index.md', text: 'x'.repeat(fullLength) });
    const p = {
      ...fakeProvider(),
      calls,
      adapter: {
        listModels: async () => [],
        async *stream(req: { maxTokens?: number; messages: unknown[] }) {
          calls.push(req);
          const room = req.maxTokens ?? Infinity;
          const cut = full.length > room;
          yield { type: 'token' as const, text: cut ? full.slice(0, room) : full };
          yield { type: 'done' as const, outputTokens: Math.min(full.length, room), ...(cut && { stopped: 'length' as const }) };
        },
      },
    };
    return p as unknown as ReturnType<typeof fakeProvider> & { calls: typeof calls };
  };

  it('a JSON answer cut off at the token limit is asked again with more room, not "fixed" with the same limit', async () => {
    const p = cutter(3000);
    const { result, events } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true, maxTokens: 2000 })), p);
    expect(JSON.parse(result.final!).path).toBe('index.md');
    expect(p.calls.map((c) => c.maxTokens)).toEqual([2000, 4000]);
    // The cut-off answer is not sent back to be "fixed".
    expect(JSON.stringify(p.calls[1].messages)).not.toMatch(/not valid JSON/);
    expect(events.some((e) => e.type === 'node_progress' && /cut off at the 2000-token limit/.test(e.note ?? ''))).toBe(true);
  });

  it('tries 4x the room, then says plainly that the answer is longer than the limit', async () => {
    const p = cutter(50_000);
    const { events } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true, maxTokens: 2000 })), p);
    expect(p.calls.map((c) => c.maxTokens)).toEqual([2000, 4000, 8000]);
    expect(events.find((e) => e.type === 'error')?.error).toMatch(/longer than the block's token limit \(2000, also tried 8000\).*Max tokens/);
  });

  it('mends thinking text, a sentence around the JSON and trailing commas without asking again', async () => {
    const p = fakeProvider(() => '<think>let me see</think>Sure! Here it is: {"a": [1, 2,], "b": "c",} hope that helps');
    const { result } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true })), p);
    expect(result.final).toBe('{"a":[1,2],"b":"c"}');
    expect(p.calls).toHaveLength(1);
    expect(() => parseJsonLoose('{"path":"index.md","text":"# Mem')).toThrow();
  });

  it('asks once without JSON mode when the model loops in it', async () => {
    const p = fakeProvider((req) => {
      if (req.json) throw new Error('Ollama: prediction aborted, token repeat limit reached');
      return '{"a":3}';
    });
    const { result } = await run(chain(node('i', 'input'), node('l', 'llm', { model: M, json: true })), p);
    expect(result.final).toBe('{"a":3}');
    expect(p.calls.map((c) => !!c.json)).toEqual([true, false]);
  });

  it('parses plain and fenced text', () => {
    expect(parseJson(' {"x":[1]} ')).toEqual({ x: [1] });
    expect(parseJson('Here:\n```\n{"y":true}\n```')).toEqual({ y: true });
  });
});

describe('context size', () => {
  afterEach(() => vi.unstubAllGlobals());

  const capture = async (numCtx?: number) => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/ps')) return new Response(JSON.stringify({ models: [] }));
      bodies.push(JSON.parse(String(init!.body)));
      return new Response('{"message":{"content":"hi"},"done":true}\n');
    });
    for await (const _ of ollamaAdapter({ id: 'o', kind: 'ollama', preset: 'ollama', baseUrl: 'http://x' }).stream({ model: 'm', messages: [{ role: 'user', content: 'q' }], numCtx }, new AbortController().signal));
    return bodies[0].options as Record<string, unknown>;
  };

  it('sends num_ctx only when set', async () => {
    expect((await capture(32768)).num_ctx).toBe(32768);
    expect(await capture()).not.toHaveProperty('num_ctx');
  });

  it('drops an "ollama.com/" prefix from the model name and explains a missing model', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/ps')) return new Response(JSON.stringify({ models: [] }));
      const body = JSON.parse(String(init!.body));
      bodies.push(body);
      if (body.model === 'nope:latest') return new Response(JSON.stringify({ error: "model 'nope:latest' not found" }), { status: 404 });
      return new Response('{"message":{"content":"hi"},"done":true}\n');
    });
    const ollama = ollamaAdapter({ id: 'o', kind: 'ollama', preset: 'ollama', baseUrl: 'http://x' });
    const run = async (model: string) => {
      for await (const _ of ollama.stream({ model, messages: [{ role: 'user', content: 'q' }] }, new AbortController().signal));
    };
    await run('ollama.com/zfujicute/OmniCoder:latest');
    expect(bodies[0].model).toBe('zfujicute/OmniCoder:latest');
    await expect(run('nope:latest')).rejects.toThrow(/Ollama has no model "nope:latest"/);
  });

  it('clamps the block setting', async () => {
    const p = fakeProvider();
    await run(chain(node('i', 'input'), node('l', 'llm', { model: M, numCtx: 999999 })), p);
    expect(p.calls[0].numCtx).toBe(131072);
  });
});

describe('chat history', () => {
  const messages = [
    { role: 'system', content: 'Be brief' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'How are you?' },
  ];

  it('splits system, history and the question', () => {
    expect(chatFrom(messages)).toEqual({ question: 'How are you?', system: 'Be brief', history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] });
  });

  it('fills {{history}} and {{system}}', async () => {
    const c = chatFrom(messages);
    const { result } = await run(chain(node('i', 'input'), node('t', 'template', { prompt: '{{system}}|{{history}}|{{question}}' })), fakeProvider(), c);
    expect(result.final).toBe('Be brief|User: Hi\n\nAssistant: Hello|q');
  });

  it('sends real messages with useMessages', async () => {
    const p = fakeProvider();
    const c = chatFrom(messages);
    await run(chain(node('i', 'input'), node('l', 'llm', { model: M, useMessages: true })), p, c);
    expect(p.calls[0].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });
});
