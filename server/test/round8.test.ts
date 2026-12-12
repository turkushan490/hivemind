// R46 (v1.0.86): the "cannot call tools" list — dated entries, 24 h expiry, shown in Settings → Chat with a remove
// button; old plain names (OmniCoder 9B, colibri) from before v1.0.86 are not trusted.
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { bearer, testApp } from './helpers.js';
import { setSetting } from '../src/db/index.js';
import { NO_TOOLS, NO_TOOLS_INFO, NO_TOOLS_TTL_MS, expireNoTools, listNoTools, noCallReason, parseNoTools, probeToolCall } from '../src/agent/noTools.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';

let app: FastifyInstance | undefined;
afterAll(() => app?.close());
afterEach(() => {
  NO_TOOLS.clear();
  NO_TOOLS_INFO.clear();
});

describe('R46: the no-tools list', () => {
  it('keeps dated entries for 24 h, and splits off old plain names', () => {
    const now = 1_000_000_000_000;
    const { keep, legacy } = parseNoTools(['ollama/omnicoder', 'colibri/qwen', { model: 'a', at: now - 1000, why: 'w' }, { model: 'b', at: now - NO_TOOLS_TTL_MS, why: 'old' }, 42], now);
    expect(keep.map((e) => e.model)).toEqual(['a']);
    expect(legacy).toEqual(['ollama/omnicoder', 'colibri/qwen']);
    listNoTools('x', 'test failed', now - NO_TOOLS_TTL_MS - 1);
    listNoTools('y', 'test failed', now);
    expect(expireNoTools(now)).toEqual(['x']);
    expect([...NO_TOOLS]).toEqual(['y']);
  });

  it('the test call: a tool call back = can call tools; text = cannot; an error = unknown', async () => {
    const reqs: ChatRequest[] = [];
    const fake = (chunks: StreamChunk[] | Error) =>
      async function* (_o: string, _m: string, req: ChatRequest): AsyncIterable<StreamChunk> {
        reqs.push(req);
        if (chunks instanceof Error) throw chunks;
        yield* chunks;
      };
    expect(await probeToolCall(fake([{ type: 'tool_call', index: 0, id: '1', name: 'make_pictures', arguments: '{}' }, { type: 'done' }]), 'u1', 'p/9b')).toBe(true);
    expect(await probeToolCall(fake([{ type: 'token', text: '✅ Made your picture!' }, { type: 'done' }]), 'u1', 'p/9b', { think: true })).toBe(false);
    expect(await probeToolCall(fake(new Error('model not found')), 'u1', 'p/9b')).toBeUndefined();
    expect(reqs[0].tools?.[0].function.name).toBe('make_pictures');
    // The same window as a chat turn (no reload), and the turn's think setting.
    expect(reqs[0].numCtx).toBe(32768);
    expect(reqs[1].think).toBe(true);
  });

  it('names the real reason when the test call worked', () => {
    expect(noCallReason({ ctxUsed: 30000, ctxSize: 32768, thinkChars: 0, textChars: 100 })).toMatch(/92% full/);
    expect(noCallReason({ ctxUsed: 9000, ctxSize: 32768, thinkChars: 4000, textChars: 50 })).toMatch(/thinking ate the step/);
    expect(noCallReason({ ctxUsed: 9000, ctxSize: 32768, thinkChars: 0, textChars: 500 })).toMatch(/ignoring the rules/);
  });

  it('Settings → Chat shows the list and removes a model', async () => {
    ({ app } = await testApp('r8notools'));
    setSetting('chat.noToolsModels', JSON.stringify(['ollama/omnicoder', { model: 'colibri/qwen', at: Date.now(), why: 'its test call failed' }]));
    const list = (await app.inject({ method: 'GET', url: '/api/chat/no-tools', headers: bearer() })).json().entries as { model: string; at: number; why: string }[];
    expect(list.map((e) => e.model)).toEqual(['colibri/qwen', 'ollama/omnicoder']);
    expect(list[1].why).toMatch(/re-tested/);
    const after = (await app.inject({ method: 'DELETE', url: '/api/chat/no-tools?model=colibri%2Fqwen', headers: bearer() })).json().entries as { model: string }[];
    // The old plain name goes too (it is not trusted); the removed one is gone.
    expect(after).toEqual([]);
    // Loaded in memory (after a chat turn): removing works there too.
    listNoTools('p/9b', 'test failed');
    await app.inject({ method: 'DELETE', url: '/api/chat/no-tools?model=p%2F9b', headers: bearer() });
    expect(NO_TOOLS.has('p/9b')).toBe(false);
  });
});
