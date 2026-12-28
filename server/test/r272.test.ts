// R272: a joined sword remembers its handle, ball/disc take on=part, a second pair of eyes is said, and the watch note
// names what really holds the graphics card. (The helpers themselves are tried in Blender by hand.)
import type { Chat, ChatEvent } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import { testApp } from './helpers.js';

let blender: typeof import('../src/services/blender.js');
let deps: typeof import('../src/agent/chatAgentDeps.js');
let agent: typeof import('../src/agent/chatAgent.js');
let run: typeof import('../src/engine/run.js');
let settings: typeof import('../src/agent/chatModelSettings.js');
let hostKey = '';

beforeAll(async () => {
  const { db } = await testApp('r272');
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ol', 'ollama', 'ollama', 'Ollama', 'http://127.0.0.1:9', 1)").run();
  blender = await import('../src/services/blender.js');
  deps = await import('../src/agent/chatAgentDeps.js');
  agent = await import('../src/agent/chatAgent.js');
  run = await import('../src/engine/run.js');
  settings = await import('../src/agent/chatModelSettings.js');
  const user = db.prepare("SELECT * FROM users WHERE id = 'u1'").get() as unknown as import('../src/api/auth.js').User;
  hostKey = (await (await import('../src/api/providers.js')).resolverFor(user)('ol')).hostKey;
}, 30_000);

const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8').replace(/\r\n/g, '\n');
/** The source of one top-level function, up to the next one. */
const def = (name: string) => new RegExp(`^def ${name}\\([\\s\\S]*?(?=\\n\\n\\n)`, 'm').exec(py)![0];
/** Names of the arguments, without what stands in brackets or quotes. */
const names = (sig: string) => {
  let s = sig.replace(/"[^"]*"|'[^']*'/g, '');
  while (/[([][^()[\]]*[)\]]/.test(s)) s = s.replace(/[([][^()[\]]*[)\]]/g, '');
  return s.split(',').map((x) => /\*?\w+/.exec(x)?.[0] ?? '').filter(Boolean);
};
const real = (name: string) => names(/^def \w+\((.*)\):$/m.exec(def(name))![1]);

describe('helpers', () => {
  it('the hints of the basic shapes are the real signatures', () => {
    for (const h of ['box', 'ball', 'cylinder', 'disc', 'cone']) expect([h, ...names(blender.BLENDER_HELPERS[h])]).toEqual([h, ...real(h)]);
    for (const a of names(blender.BLENDER_HELPERS.limb)) expect(real('limb')).toContain(a);
  });

  it('on= works for ball and disc; the others answer with a call that uses their real arguments', () => {
    for (const h of ['ball', 'disc']) {
      expect(real(h)).toContain('on');
      expect(def(h)).toContain('put_on(on, at)');
    }
    expect(def('put_on')).toMatch(/\bon\(o, v, start\)/);
    for (const h of ['box', 'cylinder', 'cone', 'limb']) {
      expect(real(h)).not.toContain('on');
      const shown = new RegExp(`^@no_on\\('(.*)'\\)\\ndef ${h}\\(`, 'm').exec(py)![1];
      expect(shown).toMatch(new RegExp(`^${h}\\("name", .*\\bp\\b`));
    }
    expect(blender.blenderGuide()).toContain('on=part (only ball and disc have it)');
  });

  it('join and blend remember the grip, everything that moves a part carries it, and equip reads it', () => {
    for (const h of ['join', 'blend']) {
      expect(def(h)).toContain('grip = grip_of(');
      expect(def(h)).toContain('remember_grip(');
    }
    for (const h of ['move', 'turned', 'scale', 'mirror', 'attach', 'lift_along']) {
      expect(def(h)).toContain('place(');
      expect(def(h)).not.toContain('data.transform(');
    }
    expect(def('bake')).toContain('carry_grip(o, o.matrix_world)');
    expect(def('copy')).toContain('hm_grip');
    expect(def('equip')).toContain('grip_of(xs)');
    expect(blender.blenderGuide()).toContain('Name the part it is held by "handle", "hilt" or "grip"');
  });

  it('eyes of its own next to those of a creature are said, not removed', () => {
    const rx = new RegExp(/^EYE_NAMES = r'(.*)'$/m.exec(py)![1]);
    for (const n of ['eye', 'left_eye', 'eye_l', 'eyes', 'pupil_left', 'right_pupil', 'eyeball', 'eye2', 'lefteye']) expect([n, rx.test(n)]).toEqual([n, true]);
    for (const n of ['eyebrow', 'eye_brow', 'eyelid', 'eye_patch', 'eye_socket', 'body', 'keyed', 'eye.001']) expect([n, rx.test(n)]).toEqual([n, false]);
    const f = def('double_eyes');
    expect(f).toMatch(/say\(.*already has eyes.*eyes=.*eyes=0 first/);
    expect(f).not.toMatch(/drop\(|remove\(/);
    // The program keeps 300 characters of a note: the advice at the end has to fit.
    const advice = /(: creature\(\) already.*)'\)$/m.exec(f)![1];
    expect(`HM-NOTE left_eyeball, right_eyeball, left_pupil and more${advice}`.length).toBeLessThan(300);
    expect(blender.blenderGuide()).toContain('never add eye or pupil parts');
  });
});

describe('what holds the graphics card', () => {
  const busy = () => deps.defaultChatDeps().gpuBusy!('u1', 'ol/gemma:12b');
  /** What gpuBusy says while this job has the turn. */
  const during = async (job: { label?: string; model?: string }) => {
    const release = await run.holdHost(hostKey, job);
    try {
      return await busy();
    } finally {
      release();
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  it('pictures only while ComfyUI has the turn, else the model or the job by name', async () => {
    expect(await busy()).toBe(false);
    expect(await during({ label: 'Chat', model: 'chat:ol/qwen3.6:35b-a3b-coding' })).toBe('another chat uses qwen3.6:35b-a3b-coding');
    expect(await during({ label: 'Chat pictures', model: 'comfyui' })).toBe('ComfyUI makes pictures');
    expect(await during({ label: 'Chat 3D model', model: 'comfyui' })).toBe('ComfyUI makes a 3D model');
    expect(await during({ label: 'Picture check', model: 'checker:ol/eye:9b' })).toBe('the picture check uses eye:9b');
    expect(await during({ label: 'Training: my model' })).toBe('Training: my model is using it');
    expect(await during({})).toBe('another job is using it');
  });

  it('the watch note gives that reason', async () => {
    const now = new Date().toISOString();
    const chat: Chat = { id: 'c1', title: 'Test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
    const d: ChatAgentDeps = {
      settings: () => ({ ...settings.DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/m', normal: 'p/m', hard: 'p/m' }, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...settings.DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false } }),
      stream: async function* (_o, _m, req) {
        yield { type: 'token', text: /You plan ONE turn/.test(req.messages[0]?.content ?? '') ? '{"level":"normal","action":"answer"}' : 'Done.' };
        yield { type: 'done' };
      },
      gpuBusy: async () => 'another chat uses qwen3.6:35b-a3b-coding',
    };
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'u1', chat, history: [], message: { id: 'm1', role: 'user', text: 'fix the website', createdAt: now }, attachments: [{ kind: 'mode', id: 'normal', name: 'Normal' }], signal: new AbortController().signal }, d)) evs.push(e);
    const note = evs.flatMap((e) => (e.type === 'watch' && /Director/.test(e.note) ? [e.note] : []))[0];
    expect(note).toContain('the GPU is busy (another chat uses qwen3.6:35b-a3b-coding)');
    expect(note).not.toContain('pictures');
  });
});

it('R274: left and right drawn by hand plus "mirror" gives no double parts', async () => {
  const { expandMirror } = await import('../src/agent/blocks3d.js');
  const foot = (name: string, x: [number, number]) => ({ name, shape: 'box' as const, x, y: [0, 20] as [number, number], z: [0, 5] as [number, number] });
  const both = expandMirror({ parts: [foot('left', [-40, -30]), foot('right', [30, 40])], cuts: [], holes: [], mirror: 'x' } as any);
  expect(both.parts.map((p) => p.name)).toEqual(['left', 'right']);
  const one = expandMirror({ parts: [foot('left', [-40, -30])], cuts: [], holes: [], mirror: 'x' } as any);
  expect(one.parts.map((p) => p.name)).toEqual(['left', 'left_mirror']);
});
