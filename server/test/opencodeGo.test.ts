import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { PROVIDER_PRESETS } from '@hivemind/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openaiAdapter, sessionId } from '../src/providers/openai.js';

// A stand-in for opencode.ai/inference/go (fake key, fake models): records what HiveMind sends.
let server: Server;
let base = '';
const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      if (req.headers.authorization !== 'Bearer oc_sk_fake') {
        res.writeHead(401);
        return res.end('{"error":"invalid key"}');
      }
      if (req.url === '/inference/go/v1/models') return res.end(JSON.stringify({ data: [{ id: 'kimi-k3' }, { id: 'deepseek-v4.1-flash' }] }));
      if (req.url === '/inference/go/openai/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/inference/go/openai/v1`;
});
afterAll(() => server.close());

const cfg = (apiKey = 'oc_sk_fake') => ({ id: 'p1', kind: 'openai' as const, preset: 'opencode-go', baseUrl: base, apiKey });

describe('OpenCode Go provider', () => {
  it('has a preset with the documented base URL and the steps to get a key', () => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'opencode-go')!;
    expect(p).toMatchObject({ kind: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1', needsKey: true, keyUrl: 'https://opencode.ai/console' });
    expect(p.steps!.join(' ')).toMatch(/Personal API keys/);
  });

  it('lists models from /inference/go/v1/models with its own User-Agent', async () => {
    const models = await openaiAdapter(cfg() as never).listModels();
    expect(models.map((m) => m.model)).toEqual(['kimi-k3', 'deepseek-v4.1-flash']);
    expect(seen.at(-1)!.headers['user-agent']).toMatch(/^HiveMind\//);
  });

  it('chats over Chat Completions with a stable x-opencode-session per conversation', async () => {
    const req = { model: 'kimi-k3', messages: [{ role: 'user' as const, content: 'hello' }] };
    const out: string[] = [];
    for await (const c of openaiAdapter(cfg() as never).stream(req, new AbortController().signal)) if (c.type === 'token') out.push(c.text);
    expect(out.join('')).toBe('hi');
    const call = seen.at(-1)!;
    expect(call.headers['x-opencode-session']).toBe(sessionId(req));
    expect(sessionId(req)).toBe(sessionId({ ...req, messages: [...req.messages, { role: 'assistant' as const, content: 'x' }, { role: 'user' as const, content: 'more' }] }));
    expect(sessionId(req)).not.toBe(sessionId({ ...req, messages: [{ role: 'user' as const, content: 'another chat' }] }));
  });

  it('says so when the key is wrong', async () => {
    await expect(openaiAdapter(cfg('oc_sk_wrong') as never).listModels()).rejects.toThrow(/401/);
  });
});
