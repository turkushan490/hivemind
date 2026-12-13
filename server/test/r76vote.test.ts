// R76 (v1.0.102): 👎 + a reason while the answer was still running said "That picture is not in this chat" (the vote
// only looked in saved answers, by the exact path). Now a vote on a running turn's picture is kept and saved with the
// answer, a picture is found by another form of its path (file URL, project copy), and a picture that cannot be found
// still gets its vote taken calmly (the preference from the picture's own metadata when it has one).
import { deflateSync } from 'node:zlib';
import type { Chat, ChatEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';
import { matchPicture, picBase, picKey, pngText, recipeFromPng } from '../src/agent/voteMatch.js';

// The agent turn is a stand-in: it makes one picture, then waits until the test lets it finish.
let release: () => void = () => {};
vi.mock('../src/agent/chatAgent.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    async *chatAgentTurn(o: { message: { id: string } }) {
      yield {
        type: 'image',
        path: 'outputs/chat/r76/picture-1.png',
        name: 'picture-1.png',
        prompt: '1girl, red hair',
        recipe: { model: 'waiIllustriousSDXL_v170.safetensors', loras: [{ name: 'redHair.safetensors', strength: 0.8 }], steps: 28, cfg: 6, subject: 'red hair girl' },
      } as ChatEvent;
      await new Promise<void>((r) => (release = r));
      yield { type: 'done', message: { id: `${o.message.id}-a`, role: 'assistant', text: 'Here it is.', images: ['outputs/chat/r76/picture-1.png'] } } as ChatEvent;
    },
  };
});

let app: FastifyInstance;
let store: typeof import('../src/services/chatStore.js');
let deps: typeof import('../src/agent/chatAgentDeps.js');
let prefs: typeof import('../src/agent/picturePrefs.js');

beforeAll(async () => {
  ({ app } = await testApp('r76', [['v1', 'user']]));
  store = await import('../src/services/chatStore.js');
  deps = await import('../src/agent/chatAgentDeps.js');
  prefs = await import('../src/agent/picturePrefs.js');
});
afterAll(() => app?.close());

const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer('v1'), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};
const prefText = () => {
  try {
    return deps.defaultChatDeps().chatMemory!.read('v1', 'locked', prefs.PREF_FILE);
  } catch {
    return '';
  }
};

/** A tiny PNG with a ComfyUI "prompt" text chunk (no pixels needed for the reader). */
function comfyPng(graph: unknown, compressed = false): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const body = Buffer.from(JSON.stringify(graph), 'latin1');
  const text = compressed ? chunk('zTXt', Buffer.concat([Buffer.from('prompt\0\0', 'latin1'), deflateSync(body)])) : chunk('tEXt', Buffer.concat([Buffer.from('prompt\0', 'latin1'), body]));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), text, chunk('IEND', Buffer.alloc(0))]);
}
const GRAPH = {
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'realgood/waiIllustriousSDXL_v170.safetensors' } },
  '10': { class_type: 'LoraLoader', inputs: { lora_name: 'pokemon/snorlax.safetensors', strength_model: 0.9, model: ['4', 0] } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'snorlax, sleeping, forest' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'lowres, bad hands' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216 } },
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 30, cfg: 5.5, positive: ['6', 0], negative: ['7', 0] } },
};

describe('R76: matching a voted picture', () => {
  it('reads the stored path out of a file URL, thumbnails and Windows slashes', () => {
    expect(picKey('/api/files/raw?inline=1&path=outputs%2Fchat%2Fpicture-3.png')).toBe('outputs/chat/picture-3.png');
    expect(picKey('outputs\\chat\\picture-3.png')).toBe('outputs/chat/picture-3.png');
    expect(picKey('/data/files/outputs/chat/picture-3.png')).toBe('outputs/chat/picture-3.png');
    expect(picBase('outputs/chat/thumb_picture-3.webp')).toBe('picture-3');
    expect(picBase('projects/p1/img/picture-3.thumb.png')).toBe('picture-3');
  });

  it('matches the exact path, then the stored path, then the same file name (project copy); newest wins; else nothing', () => {
    const known = ['outputs/a/picture-1.png', 'outputs/a/picture-2.png', 'outputs/b/picture-2.png'];
    expect(matchPicture('outputs/a/picture-1.png', known)).toBe('outputs/a/picture-1.png');
    expect(matchPicture('/api/files/raw?path=outputs%2Fa%2Fpicture-2.png', known)).toBe('outputs/a/picture-2.png');
    expect(matchPicture('projects/site/images/picture-2.png', known)).toBe('outputs/b/picture-2.png');
    expect(matchPicture('outputs/a/picture-9.png', known)).toBeUndefined();
    expect(matchPicture('', known)).toBeUndefined();
  });

  it("reads a ComfyUI picture's recipe and prompt from its PNG text chunk (tEXt and zTXt); not a PNG = nothing", () => {
    for (const png of [comfyPng(GRAPH), comfyPng(GRAPH, true)]) {
      expect(pngText(png).prompt).toContain('CheckpointLoaderSimple');
      expect(recipeFromPng(png)).toEqual({
        recipe: {
          model: 'realgood/waiIllustriousSDXL_v170.safetensors',
          loras: [{ name: 'pokemon/snorlax.safetensors', strength: 0.9 }],
          negative: 'lowres, bad hands',
          width: 832,
          height: 1216,
          steps: 30,
          cfg: 5.5,
          seed: 42,
        },
        prompt: 'snorlax, sleeping, forest',
      });
    }
    expect(recipeFromPng(Buffer.from('not a png'))).toBeUndefined();
    expect(recipeFromPng(comfyPng({ '1': { class_type: 'KSampler', inputs: {} } }))).toBeUndefined();
  });
});

describe('R76: POST /api/chats/:id/pictures/vote', () => {
  it('keeps a 👎 + reason on a picture of the RUNNING turn (no 404) and saves it with the answer', async () => {
    const c = (await api('POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const turn = api('POST', `/api/chats/${c.id}/turn`, { text: 'draw a red haired girl' });
    // The picture is out, the answer is not saved yet.
    await until(() => store.listMessages('v1', c.id).some((m) => m.role === 'user'));
    await new Promise((r) => setTimeout(r, 50));
    expect(store.listMessages('v1', c.id).some((m) => m.role === 'assistant')).toBe(false);
    const r = await api('POST', `/api/chats/${c.id}/pictures/vote`, { path: '/api/files/raw?inline=1&path=outputs%2Fchat%2Fr76%2Fpicture-1.png', vote: 'down', why: 'Wrong style' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, vote: 'down', why: 'Wrong style' });
    expect(r.json().note).toBeUndefined();
    expect(prefText()).toMatch(/waiIllustriousSDXL/);
    expect(prefText()).toMatch(/Wrong style/);
    release();
    await turn;
    const answer = store.listMessages('v1', c.id).find((m) => m.role === 'assistant')!;
    expect(answer.events).toContainEqual({ type: 'vote', path: 'outputs/chat/r76/picture-1.png', vote: 'down', why: 'Wrong style' });
  });

  it('after the save (a reload): a vote by a project copy of the picture is stored on the answer that made it', async () => {
    const c = (await api('POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const turn = api('POST', `/api/chats/${c.id}/turn`, { text: 'again' });
    await until(() => store.listMessages('v1', c.id).some((m) => m.role === 'user'));
    await new Promise((r) => setTimeout(r, 50));
    release();
    await turn;
    const r = await api('POST', `/api/chats/${c.id}/pictures/vote`, { path: 'projects/site-1/images/picture-1.png', vote: 'up' });
    expect(r.statusCode).toBe(200);
    expect(r.json().note).toBeUndefined();
    const answer = store.listMessages('v1', c.id).find((m) => m.role === 'assistant')!;
    expect(answer.events).toContainEqual({ type: 'vote', path: 'outputs/chat/r76/picture-1.png', vote: 'up' });
  });

  it('a picture that is nowhere in the chat: still 200 with a calm note, never "not in this chat"', async () => {
    const c = (await api('POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const r = await api('POST', `/api/chats/${c.id}/pictures/vote`, { path: 'outputs/elsewhere/other-7.png', vote: 'down', why: 'Bad anatomy' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, vote: 'down' });
    expect(r.json().note).toMatch(/not found in this chat/);
    expect(r.body).not.toMatch(/not in this chat/);
    expect((await api('POST', `/api/chats/${c.id}/pictures/vote`, { path: '', vote: 'down' })).statusCode).toBe(400);
  });
});
