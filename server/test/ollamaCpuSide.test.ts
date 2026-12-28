import { afterEach, describe, expect, it, vi } from 'vitest';
import { ollamaAdapter } from '../src/providers/ollama.js';

const tags = { models: [{ name: 'big:latest' }, { name: 'small:latest' }, { name: 'hivemind-desk-cpu:latest' }, { name: 'jev:latest', capabilities: ['decision'] }] };
afterEach(() => vi.unstubAllGlobals());

describe('one Ollama in HiveMind, CPU side', () => {
  it('offers only the ticked models and the desk model, each marked "CPU only"', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    const list = await ollamaAdapter({ id: 'ollama-cpu', kind: 'ollama', preset: 'ollama', baseUrl: 'http://127.0.0.1:11434', cpuOnly: true, cpuModels: ['small:latest'] }).listModels();
    expect(list.map((m) => m.model)).toEqual(['small:latest', 'hivemind-desk-cpu:latest']);
    expect(list.every((m) => m.name.endsWith('· CPU only'))).toBe(true);
  });
  it('the GPU side offers every chat model, without the desk model or the CPU label', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    const list = await ollamaAdapter({ id: 'ollama', kind: 'ollama', preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }).listModels();
    expect(list.map((m) => m.name)).toEqual(['big:latest', 'small:latest']);
  });
});

describe('R303: a model that cannot think', () => {
  it('is asked again without the think field, and never gets it again', async () => {
    const thinks: boolean[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith('/api/chat')) return new Response('{}');
      const has = 'think' in JSON.parse(String(init?.body));
      thinks.push(has);
      if (has) return new Response(JSON.stringify({ error: '"plain:latest" does not support thinking' }), { status: 400 });
      return new Response(`${JSON.stringify({ message: { role: 'assistant', content: 'hello' }, done: false })}\n${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true })}\n`);
    });
    const ask = async () => {
      let text = '';
      const a = ollamaAdapter({ id: 'ollama', kind: 'ollama', preset: 'ollama', baseUrl: 'http://127.0.0.1:11999' });
      for await (const c of a.stream({ model: 'plain:latest', messages: [{ role: 'user', content: 'hi' }], think: true }, new AbortController().signal)) if (c.type === 'token') text += c.text;
      return text;
    };
    expect(await ask()).toBe('hello');
    expect(await ask()).toBe('hello');
    expect(thinks).toEqual([true, false, false]);
  });
});
