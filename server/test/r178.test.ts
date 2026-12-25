import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LiveSpeech, SentenceCutter, speakRequestOf } from '../src/services/liveSpeech.js';
import { bearer, testApp } from './helpers.js';

/**
 * R178: V2 speech while the answer is streamed (hivemind_speak), V1a Piper voices ("piper:<name>") on the CPU.
 * The provider and the Piper process are stand-ins (fetch), so nothing here needs Python or a model.
 */

let app: FastifyInstance;
let piper: typeof import('../src/services/piper.js');
const spoken: string[] = [];

const TOKENS = ['Hello there', '. How are', ' you today? I ', 'am FAIL fine. Thanks', ' a lot for asking!'];

function stubFetch() {
  const real = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith('http://cloud.test')) {
        if (u.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'talk-1', context_length: 32000 }] }), { headers: { 'content-type': 'application/json' } });
        const sse = TOKENS.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('');
        return new Response(`${sse}data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 9 } })}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (u.startsWith('http://127.0.0.1:18990')) {
        if (u.endsWith('/health')) return new Response('{"ok":true}');
        if (u.endsWith('/load')) return new Response('{"ok":true}');
        const b = JSON.parse(String(init?.body)) as { voice: string; text: string; lengthScale?: number };
        if (b.text.includes('FAIL')) return new Response('{"error":"boom"}', { status: 500 });
        spoken.push(`${b.voice}:${b.text}:${b.lengthScale ?? '-'}`);
        return new Response(`WAV:${b.voice}:${b.text}`, { headers: { 'content-type': 'audio/wav', 'x-piper-ms': '5' } });
      }
      return real(url, init);
    }),
  );
}

beforeAll(async () => {
  ({ app } = await testApp('r178', [['u1', 'admin']]));
  const { db } = await import('../src/db/index.js');
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('cloud', 'custom', 'openai', 'Cloud', 'http://cloud.test/v1', 0)").run();
  // A canvas without models: the template block answers.
  const graph = {
    nodes: [
      { id: 'q', type: 'input', position: { x: 0, y: 0 }, config: {} },
      { id: 't', type: 'template', position: { x: 0, y: 0 }, config: { prompt: 'You said: {{question}}. Have a good evening, sir.' } },
      { id: 'out', type: 'output', position: { x: 0, y: 0 }, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'q', target: 't' },
      { id: 'e2', source: 't', target: 'out' },
    ],
  };
  db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('c1', 'u1', 'Echo', ?)").run(JSON.stringify(graph));
  piper = await import('../src/services/piper.js');
  const dir = mkdtempSync(join(tmpdir(), 'hm-piper-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'jarvis.onnx'), 'x');
  writeFileSync(join(dir, 'jarvis.onnx.json'), JSON.stringify({ audio: { sample_rate: 22050, quality: 'medium' }, espeak: { voice: 'en-gb-x-rp' }, inference: { length_scale: 1.2 }, phoneme_id_map: { _: [0] } }));
  // A process that only stays alive: its HTTP answers come from the fetch stand-in.
  piper.configurePiper({ dir, port: 18990, launch: () => ({ cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }) });
  stubFetch();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await piper?.stopPiper();
  await app?.close();
});

const events = (body: string) =>
  body
    .split('\n\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)) as Record<string, any>);

describe('V2: hivemind_speak on a streamed answer', () => {
  it('sends audio per sentence in order next to the text; a failed sentence does not stop the rest', async () => {
    spoken.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: bearer(),
      payload: { model: 'cloud/talk-1', stream: true, messages: [{ role: 'user', content: 'hi' }], hivemind_speak: { voice: 'piper:jarvis' } },
    });
    expect(res.statusCode).toBe(200);
    const evs = events(res.body);
    const text = evs.flatMap((e) => e.choices?.[0]?.delta?.content ?? '').join('');
    expect(text).toBe(TOKENS.join(''));
    const audio = evs.filter((e) => e.type === 'audio' || e.type === 'audio_error');
    expect(audio.map((e) => [e.type, e.seq])).toEqual([
      ['audio', 0],
      ['audio_error', 1],
      ['audio', 2],
    ]);
    expect(Buffer.from(audio[0].audio_base64, 'base64').toString()).toBe('WAV:jarvis:Hello there.');
    expect(audio[0]).toMatchObject({ format: 'wav', mime: 'audio/wav', text: 'Hello there.' });
    expect(audio[1].text).toBe('How are you today? I am FAIL fine.');
    expect(audio[2].text).toBe('Thanks a lot for asking!');
    expect(evs.find((e) => e.type === 'audio_done')).toMatchObject({ count: 2, failed: 1 });
    // Text first: the first words are in the stream before any audio.
    expect(evs.findIndex((e) => e.choices?.[0]?.delta?.content)).toBeLessThan(evs.findIndex((e) => e.type === 'audio'));
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('works for a canvas too (its answer comes in one piece at the end)', async () => {
    spoken.length = 0;
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'c1', stream: true, messages: [{ role: 'user', content: 'hello' }], hivemind_speak: { voice: 'jarvis' } } });
    const evs = events(res.body);
    expect(evs.filter((e) => e.type === 'audio').map((e) => e.text)).toEqual(['You said: hello.', 'Have a good evening, sir.']);
    expect(evs.find((e) => e.type === 'audio_done')).toMatchObject({ count: 2, failed: 0 });
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('changes nothing for clients that do not ask for it', async () => {
    spoken.length = 0;
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'cloud/talk-1', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    expect(events(res.body).some((e) => String(e.type ?? '').startsWith('audio'))).toBe(false);
    expect(spoken).toEqual([]);
  });

  it('refuses hivemind_speak without streaming, and a bad value', async () => {
    const a = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'cloud/talk-1', messages: [{ role: 'user', content: 'hi' }], hivemind_speak: { voice: 'x' } } });
    expect(a.statusCode).toBe(400);
    const b = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'cloud/talk-1', stream: true, messages: [{ role: 'user', content: 'hi' }], hivemind_speak: { format: 'ogg' } } });
    expect(b.statusCode).toBe(400);
    expect(speakRequestOf(undefined)).toBeUndefined();
    expect(speakRequestOf({ voice: 'jarvis', speed: 9 })).toEqual({ voice: 'jarvis', format: 'wav', speed: 4 });
  });
});

describe('sentence cutting', () => {
  const cut = (parts: string[]) => {
    const c = new SentenceCutter();
    return [...parts.flatMap((p) => c.push(p)), ...c.flush()].map((s) => s.trim());
  };
  it('waits for the end of a sentence, and keeps abbreviations, numbers and list numbers whole', () => {
    expect(cut(['Mr. Smith paid 3.5 euro', ' for it. Then he left the shop quietly.'])).toEqual(['Mr. Smith paid 3.5 euro for it.', 'Then he left the shop quietly.']);
    expect(cut(['Steps:\n1. Open the box and look inside.\n2. Take it out.'])).toEqual(['Steps:', '1. Open the box and look inside.', '2. Take it out.']);
  });
  it('cuts a long first sentence at a comma so the first audio comes quickly', () => {
    const first = cut(['Well, after looking at all of the options that you gave me this morning, I think the second one is clearly the best choice'])[0];
    expect(first.endsWith(',')).toBe(true);
    expect(first.length).toBeLessThan(160);
  });
  it('never cuts inside a code block', () => {
    const out = cut(['Here it is.\n```js\nconst a = 1. ', 'b;\n```\nDone and dusted, that is all.']);
    expect(out[0]).toBe('Here it is.');
    expect(out[1]).toMatch(/^```js[\s\S]*```$/);
  });
});

describe('LiveSpeech', () => {
  it('stops at once when the client leaves: nothing more is spoken or written', async () => {
    const written: string[] = [];
    const said: string[] = [];
    let release: () => void = () => {};
    const s = new LiveSpeech({
      write: (c) => written.push(c),
      speak: async (text) => {
        said.push(text);
        await new Promise<void>((r) => (release = r));
        return { audio: Buffer.from('a'), type: 'audio/wav' };
      },
    });
    s.push('First sentence is here. Second sentence follows now. Third one comes last. ');
    await new Promise((r) => setTimeout(r, 10));
    s.stop();
    release();
    await s.end();
    await new Promise((r) => setTimeout(r, 10));
    expect(said).toEqual(['First sentence is here.']);
    expect(written).toEqual([]);
  });
});

describe('V1a: Piper voices', () => {
  it('speaks piper:<name>, and a character name with a Piper voice of its own uses it (not the clone engine)', async () => {
    spoken.length = 0;
    const a = await app.inject({ method: 'POST', url: '/api/voice/speak', headers: bearer(), payload: { text: 'Good evening.', voice: 'piper:jarvis', format: 'wav' } });
    expect(a.statusCode).toBe(200);
    expect(a.body).toBe('WAV:jarvis:Good evening.');
    const b = await app.inject({ method: 'POST', url: '/api/voice/speak', headers: bearer(), payload: { text: 'Sir.', voice: 'Jarvis', format: 'wav' } });
    expect(b.body).toBe('WAV:jarvis:Sir.');
  });

  it('is in the voices list and in appVoices; speed and the saved per-voice setting reach Piper', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/voice/voices', headers: bearer() });
    expect(list.json().piper).toEqual([expect.objectContaining({ id: 'piper:jarvis', name: 'jarvis', quality: 'medium' })]);
    await app.inject({ method: 'PUT', url: '/api/settings/voice', headers: bearer(), payload: { appVoices: { butler: 'piper:jarvis' } } });
    spoken.length = 0;
    await app.inject({ method: 'POST', url: '/api/voice/speak', headers: bearer(), payload: { text: 'Hi.', voice: 'butler', speed: 2 } });
    expect(spoken).toEqual(['jarvis:Hi.:0.6']); // its own length_scale 1.2, twice as fast
    const put = await app.inject({ method: 'PUT', url: '/api/voice/piper/jarvis', headers: bearer(), payload: { lengthScale: 0.9, noiseScale: 9 } });
    expect(put.json()).toEqual({ lengthScale: 0.9, noiseScale: 1.5 });
    spoken.length = 0;
    await app.inject({ method: 'POST', url: '/api/voice/speak', headers: bearer(), payload: { text: 'Hi.', voice: 'piper:jarvis' } });
    expect(spoken).toEqual(['jarvis:Hi.:0.9']);
  });

  it('voice names are safe file names', async () => {
    expect(() => piper.piperName('../etc/passwd')).toThrow();
    expect(() => piper.piperName('a b')).toThrow();
    expect(piper.piperName('piper:Jarvis_2')).toBe('jarvis_2');
    const bad = await app.inject({ method: 'PUT', url: '/api/voice/piper/..%2Fx', headers: bearer(), payload: { lengthScale: 1 } });
    expect(bad.statusCode).toBe(400);
  });
});
