// Round 2 (v1.0.74): regression tests built from the real failing chats of 2026-12-11 (events/meta of those turns).
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { asksUser, turnUnfinished } from '@hivemind/shared';
import type { StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, continueFrom, loraDownloadAsk, loraFolders, imageModelList, smallSite, toolCallFromText, uncheckedPictures, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS, FAST_ANSWER_MODEL, normalizeChatModelSettings } from '../src/agent/chatModelSettings.js';
import { modelNamedIn, pictureCandidates, type LoraEntry } from '../src/agent/picturePlan.js';
import { judgeLocal, verdictLine } from '../src/agent/pictureVerdict.js';
import { holdHost, holdHostShared } from '../src/engine/run.js';
import { waitVramFree } from '../src/agent/chatAgentDeps.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: '', unlocked: '' },
};
const now = new Date().toISOString();
const chat: Chat = { id: 'c1', title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
const msg = (role: ChatTurnMessage['role'], text: string, extra: Partial<ChatTurnMessage> = {}): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: now, ...extra });

function deps(plan: string, over: Partial<ChatAgentDeps> = {}): ChatAgentDeps & { calls: string[] } {
  const calls: string[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    calls.push(modelId);
    const sys = String(req.messages[0]?.content ?? '');
    const text = sys.startsWith('You plan ONE turn') ? plan : sys.startsWith("You check an assistant's answer") ? '{"ok":true,"problems":[]}' : 'LoRAs are small add-on files.';
    yield { type: 'token', text } as StreamChunk;
    yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
  };
  return Object.assign({ settings: () => SETTINGS, stream, ...over } as ChatAgentDeps, { calls });
}
async function run(input: Parameters<typeof chatAgentTurn>[0], d: ChatAgentDeps) {
  const out: ChatEvent[] = [];
  for await (const e of chatAgentTurn(input, d)) out.push(e);
  return out;
}

describe('R1 — Continue of a turn stopped while "Reading your message…" (chat kShL4)', () => {
  it('is still a plain answer: easy level, never "continuing the previous answer" on normal', async () => {
    const user = msg('user', 'Explain how LoRAs work and what I can do with different LoRAs.');
    const stopped = msg('assistant', '', { meta: { level: 'normal', error: 'Stopped.', userStopped: true }, events: [{ type: 'agent', phase: 'planning' }, { type: 'error', message: 'Stopped.' }] } as Partial<ChatTurnMessage>);
    const d = deps('{"level":"normal","action":"answer","intents":["answer"],"why":"The user is asking for an explanation"}');
    const evs = await run({ ownerId: 'u1', chat, history: [user, stopped], message: msg('user', '▶ Continue', { meta: { continueFrom: stopped.id } } as Partial<ChatTurnMessage>), attachments: [{ kind: 'mode', id: 'auto', name: 'Auto' }], signal: new AbortController().signal, continueFrom: continueFrom(user, stopped) }, d);
    const model = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(model.reason).not.toMatch(/continuing the previous answer/);
    expect(model.level).toBe('easy');
  });
});

describe('R14 — a question with buttons waits (chat UQTr, turn 2)', () => {
  it('"GPU busy — wait, CPU or skip?" + a running job is NOT unfinished: no auto ▶ Continue', () => {
    const evs: ChatEvent[] = [
      { type: 'watch', level: 'warn', note: 'Not finished: job1 was still running — ▶ Continue picks it up' },
      { type: 'ask', question: 'GPU busy — wait, check on the CPU (slow), or skip the check?', buttons: ['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check'] } as ChatEvent,
    ];
    // ▶ Continue by hand still shows, but nothing auto-continues over the question.
    expect(asksUser({ events: evs })).toBe(true);
    expect(asksUser({ meta: { buttons: ['Wait for the GPU'], stuck: true } as ChatTurnMessage['meta'] })).toBe(true);
    expect(asksUser({ events: evs.slice(0, 1) })).toBe(false);
    expect(turnUnfinished({ role: 'assistant', text: 'x', events: evs.slice(0, 1) })).toMatch(/work left/);
  });
});

describe('R16 — the GPU-question button resumes the check in code', () => {
  it('"Wait for the GPU" checks the unchecked pictures, no planner and no model turn', async () => {
    const pic = 'chats/c1/picture-6.png';
    const prev = msg('assistant', 'GPU busy', {
      images: [pic],
      meta: { level: 'easy', buttons: ['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check'] },
      events: [{ type: 'image', path: pic, name: 'picture-6.png', prompt: 'gengar' }, { type: 'verdict', n: 1, path: pic, problems: [], next: 'not checked (GPU busy) — you are asked what to do' }],
    } as unknown as Partial<ChatTurnMessage>);
    const checked: string[][] = [];
    const d = deps('{}', {
      pictureCheck: {
        ready: () => true,
        check: async (_o, b) => {
          checked.push(b.pictures);
          return { results: [{ clipText: 0.3 }], timing: { device: 'cuda', loadS: 1, perPictureS: [1], unloadS: 0 } };
        },
      },
    });
    const evs = await run({ ownerId: 'u1', chat, history: [msg('user', 'make them anime'), prev], message: msg('user', 'Wait for the GPU'), attachments: [], signal: new AbortController().signal }, d);
    expect(d.calls).toEqual([]);
    expect(checked.length).toBe(1);
    expect((evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text).toMatch(/Picture \d+: no reference pictures to compare with — not a pass/);
  });
  it('finds the unchecked pictures from verdict events and "? NOT checked" notes', () => {
    const pics = [1, 6, 7].map((n) => ({ n, path: `p${n}.png` }));
    const last = { events: [{ type: 'verdict', n: 6, path: 'p6.png', problems: [], next: 'not checked (GPU busy)' }, { type: 'watch', level: 'info', note: 'Picture check by JEV — picture 7: ? NOT checked — the GPU stayed busy' }] as ChatEvent[] };
    expect(uncheckedPictures(last, pics).map((p) => p.n)).toEqual([6, 7]);
  });
});

describe('R12 — the GPU lock: parallel Ollama calls never run next to the picture check', () => {
  it('a shared turn waits for an exclusive holder, and an exclusive waits for shared holders', async () => {
    const key = 'gpu-test-r12';
    const order: string[] = [];
    const releaseCheck = await holdHost(key, { label: 'Picture check' });
    const vision = holdHostShared(key).then((rel) => {
      order.push('vision');
      return rel;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]); // test_site's vision model waits for the check
    order.push('check done');
    releaseCheck();
    const relVision = await vision;
    const second = await holdHostShared(key); // shared holders run side by side
    let comfyGot = false;
    const comfy = holdHost(key, { label: 'ComfyUI' }).then((rel) => ((comfyGot = true), rel));
    await new Promise((r) => setTimeout(r, 20));
    expect(comfyGot).toBe(false);
    relVision();
    second();
    (await comfy)();
    expect(comfyGot).toBe(true);
    expect(order).toEqual(['check done', 'vision']);
  });
  it('after ComfyUI /free it waits until the VRAM is really free', async () => {
    const seen = [2e9, 4e9, 12e9];
    const free = await waitVramFree({ vramFree: async () => seen.shift() ?? 12e9 }, 10e9, { stepMs: 1 });
    expect(free).toBe(12e9);
  });
});

describe('R2 — easy answers on the GPU fast model', () => {
  it('the live setting "ollama-cpu/hivebot-desk:latest" as easy becomes the GPU fast model', () => {
    const s = normalizeChatModelSettings({ locked: { easy: 'ollama-cpu/hivebot-desk:latest', normal: 'ollama/x', hard: 'ollama/y' } });
    expect(s.locked.easy).toBe(FAST_ANSWER_MODEL);
    expect(DEFAULT_CHAT_MODEL_SETTINGS.locked.easy).toBe(FAST_ANSWER_MODEL);
  });
});

describe('R11 — the Gengar site', () => {
  const CK = ['waiIllustriousSDXL_v170.safetensors', 'talesOfDigitalDesireSFW_v22.safetensors'];
  it('"Digital artwork of Gengar" does not name talesOfDigitalDesire; "wai" still names WAI', () => {
    expect(modelNamedIn('Digital artwork of Gengar, a purple ghost pokemon, front view', CK)).toBeUndefined();
    expect(modelNamedIn('make it 512 by 512 by using wai', CK)).toBe(CK[0]);
    expect(modelNamedIn('use tales of digital desire', CK)).toBe(CK[1]);
  });
  it('no NSFW or off-subject LoRA as the fallback for Gengar', () => {
    const loras: LoraEntry[] = [
      { name: 'Gengar_Pokemon-000006.safetensors', family: 'sdxl', triggers: ['gengar'] },
      { name: 'View_Between_Legs_Fellatio.safetensors', family: 'sdxl', triggers: ['view', 'between legs', 'pokemon'] },
    ];
    const c = pictureCandidates({ request: 'Gengar pokemon, front view', checkpoints: CK, loras, preferred: 'waiIllustriousSDXL_v170', named: 'Gengar' });
    expect(c.list.some((s) => s.loras?.some((l) => /Fellatio/.test(l.name)))).toBe(false);
  });
  it('"100% alike" and "100% matches" are never said without references (R24)', () => {
    const v = judgeLocal({ clipText: 0.4, caption: 'Gengar' }, {});
    expect(verdictLine(1, v)).toMatch(/no reference pictures to compare with — not a pass/);
    expect(verdictLine(1, v)).not.toMatch(/alike|\d+%/);
  });
  it('a small site with pictures is not "a coding task needs the strong model"', () => {
    expect(smallSite('Make a small site with 6 Gengar pictures.')).toBe(true);
    expect(smallSite('Fix the login bug in the shop site')).toBe(false);
  });
  it('a tool call written as text (```tool write_file …) runs as a real call', () => {
    const t = '```tool\nwrite_file\npath: index.html\ncontent: <html>\n<img src="gengar1.png" alt="Gengar 1">\n</html>\n```';
    const call = toolCallFromText(t, new Set(['write_file']));
    expect(call?.name).toBe('write_file');
    expect(JSON.parse(call!.arguments)).toMatchObject({ path: 'index.html' });
    expect(JSON.parse(call!.arguments).content).toMatch(/gengar1\.png/);
  });
});

describe('R6 / R4 — LoRA download and lists', () => {
  it('"Find a Nidoking LoRA, give me the link and download it" is a LoRA download, not a picture job', () => {
    expect(loraDownloadAsk('Find a Nidoking LoRA, give me the link and download it.')).toBe(true);
    expect(loraDownloadAsk('Make a picture of Gengar with the Gengar LoRA')).toBe(false);
  });
  it('the LoRA overview lists folders with counts, never "none found" for 509 LoRAs', () => {
    const loras = ['char/Snorlax.safetensors', 'char/good/Empoleon_Pokemon.safetensors', 'char/Gengar_Pokemon.safetensors', 'style/Light.safetensors'];
    const out = imageModelList({ checkpoints: ['wai.safetensors'], loras }, '');
    expect(out).toMatch(/char \(2\): Snorlax, Gengar_Pokemon/);
    expect(out).not.toMatch(/none found/);
    expect(loraFolders([])).toMatch(/none installed/);
  });
});
