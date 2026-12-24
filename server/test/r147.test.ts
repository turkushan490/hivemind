// R147 (2026-12-22): "Try a different LoRa." ended with pictures made WITHOUT any LoRA — the model said it could not
// and asked, the supervisor pushed it twice, and nothing checked the call against the wish. Replayed with a fake model.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { supervisorMessages, supervisorPush } from '../src/agent/supervisor.js';
import { asksOnly, asksUser, falseClaims, loraNextStep, readWishes, unclearStyle, WishGuard } from '../src/agent/wishes.js';

describe('R147: wishes are read as data, with the user\'s own words', () => {
  it('"Try a different LoRa." is a wish for another LoRA', () => {
    expect(readWishes('Try a different LoRa.')).toEqual([{ kind: 'otherLora', words: 'Try a different LoRa.' }]);
  });
  it('count, "no X", a size, a named LoRA and "no LoRA"', () => {
    const w = readWishes('make 2 pictures of a fox, no hats, 512x768');
    expect(w).toEqual(expect.arrayContaining([{ kind: 'count', words: 'make 2 pictures', n: 2 }, { kind: 'not', words: 'no hats', value: 'hat' }, { kind: 'size', words: '512x768', w: 512, h: 768 }]));
    expect(readWishes('draw her with the snorlax_v2 lora').find((x) => x.kind === 'lora')?.value).toBe('snorlax_v2');
    expect(readWishes('make them without a LoRA').map((x) => x.kind)).toContain('noLora');
    expect(readWishes('no problem, make 3 pictures').some((x) => x.kind === 'not')).toBe(false);
    // Found by the older tests: no count in "a site with these 6 pictures", no LoRA named "his".
    expect(readWishes('Make a small website with these 6 pictures').some((x) => x.kind === 'count')).toBe(false);
    expect(readWishes("Add Sophocles holding Snorlax's hand, with his LoRAs").some((x) => x.kind === 'lora')).toBe(false);
    expect(readWishes('Oké I want you to make 4 images of nidoking').find((x) => x.kind === 'count')?.n).toBe(4);
  });
  it('the fallback of an earlier message stands until it is taken back', () => {
    const earlier = ['Oké I want you to make 4 images of nidoking do a online search for nidoking lora if we don\'t have one'];
    expect(readWishes('Try a different LoRa.', earlier).find((x) => x.kind === 'fallback')).toMatchObject({ standing: true, value: 'search online for a LoRA' });
    expect(readWishes('Try a different LoRa.', [...earlier, 'do not search online anymore']).some((x) => x.kind === 'fallback')).toBe(false);
  });
  it('an earlier "no hats" stands; naming hats again takes it back', () => {
    expect(readWishes('another one', ['make 2 pictures of a fox, no hats']).find((x) => x.kind === 'not')).toMatchObject({ value: 'hat', standing: true });
    expect(readWishes('now give him a red hat', ['make 2 pictures of a fox, no hats']).some((x) => x.kind === 'not')).toBe(false);
  });
  it('a question or "give me the prompt" asks only; a request phrased as a question does not', () => {
    for (const q of ['give me the prompt', 'wy is there food in back of image ? give me promp u made ?', 'why is there food in the picture?', 'what LoRAs do we have?']) expect(asksOnly(q), q).toBe(true);
    for (const q of ['Try a different LoRa.', 'can you make 2 more pictures?', 'how about another one with a hat?', 'give me the prompt and then make it']) expect(asksOnly(q), q).toBe(false);
  });
});

describe('R147: every tool call is checked against the wishes before it runs', () => {
  const used = ['HiveMind/glow_style.safetensors'];
  it('another LoRA: none, or only the old one, is refused with what is possible', () => {
    const g = new WishGuard(readWishes('Try a different LoRa.'), { usedLoras: used });
    expect(g.check('make_pictures', { prompts: ['nidoking'] })).toMatch(/Not run — the user asked "Try a different LoRa\.", but this call has no LoRA.*used before: glow_style.*ask_user/s);
    expect(g.check('make_pictures', { prompts: ['x'], model: 'ill', loras: [{ name: 'glow_style.safetensors' }] })).toMatch(/only the LoRA used before/);
    expect(g.check('make_pictures', { prompts: ['x'], loras: ['HiveMind/nidoking'] })).toMatch(/without "model" the LoRAs are not used/);
    expect(g.check('make_pictures', { prompts: ['x'], model: 'ill', loras: [{ name: 'HiveMind/nidoking.safetensors' }] })).toBeUndefined();
  });
  it('with a fallback, the refusal says to search online first', () => {
    const g = new WishGuard(readWishes('Try a different LoRa.', ['search online for a lora if we don\'t have one']), { usedLoras: used, canSearchOnline: true });
    expect(g.check('make_pictures', { prompts: ['x'] })).toMatch(/do that first \(find_lora, then install_lora\)/);
  });
  it('exactly N pictures over the whole turn; "no hats"; the size', () => {
    const g = new WishGuard(readWishes('make 2 pictures of a fox, no hats, 512x768'));
    expect(g.check('make_pictures', { prompts: ['fox', 'fox', 'fox'] })).toMatch(/exactly 2 pictures.*this call has 3 prompts/);
    expect(g.check('make_pictures', { prompts: ['fox', 'fox with a red hat'] })).toMatch(/"no hats", but prompt 2 has "hat"/);
    expect(g.check('make_pictures', { prompts: ['fox, no hat', 'fox'], width: 1024 })).toMatch(/512x768/);
    const ok = { prompts: ['fox, no hat', 'fox'], width: 512, height: 768 };
    expect(g.check('make_pictures', ok)).toBeUndefined();
    g.ran('make_pictures', ok);
    expect(g.check('make_pictures', { prompts: ['fox'] })).toMatch(/2 were already started\. Give exactly 0/);
    expect(g.check('make_pictures', { prompts: ['fox'], redo: 2 })).toBeUndefined();
  });
  it('a question never runs a tool that makes something', () => {
    const g = new WishGuard(readWishes('give me the prompt'));
    expect(g.check('make_pictures', { prompts: ['x'] })).toMatch(/only asked something/);
    expect(g.check('list_image_models', {})).toBeUndefined();
  });
});

describe('R147: tool results, honest stops and claims', () => {
  it('a locked chat hears that unlocking may help — never which or how many LoRAs are locked — and what to do next', () => {
    const t = loraNextStep({ search: 'Nidoking', matched: 0, visible: 2, hidden: 513 }, readWishes('Try a different LoRa.'), true);
    expect(t).toMatch(/This chat may use 2 LoRAs; an unlocked chat may use others/);
    expect(t).not.toMatch(/513/);
    expect(t).toMatch(/Do not say that none exists/);
    expect(t).toMatch(/do NOT make pictures without a LoRA/i);
    const fb = loraNextStep({ search: 'Nidoking', matched: 0, visible: 2, hidden: 0 }, readWishes('Try a different LoRa.', ['online search for a lora if we dont have one']), true);
    expect(fb).toMatch(/do that now: find_lora/);
    expect(fb).not.toMatch(/unlocked chat/);
  });
  it('a question to the user is seen', () => {
    expect(asksUser('No Nidoking LoRA is here. I can switch model or stop, which would you like?')).toBe(true);
    expect(asksUser('Made 4 pictures.')).toBe(false);
  });
  it('claims the tools do not back up', () => {
    const ran = () => 0;
    expect(falseClaims('I will proceed by calling make_pictures, including all LoRAs and settings.', { pictures: 0, jobsRunning: false, ran })).toEqual(['make_pictures was not run.']);
    expect(falseClaims('Here are the new pictures!', { pictures: 0, jobsRunning: false, ran })).toEqual(['No picture was made in this turn.']);
    expect(falseClaims('Here are the new pictures!', { pictures: 2, jobsRunning: false, ran })).toEqual([]);
  });
  it('an unknown style word is asked about once, with its likely meaning', () => {
    const q = unclearStyle('make Nidoking in a cloarpainting style');
    expect(q?.question).toBe('I don\'t know "cloarpainting". Do you mean color painting or watercolor?');
    expect(q?.buttons).toEqual(['Color painting', 'Watercolor', 'Something else']);
    expect(unclearStyle('make Nidoking in a cloarpainting style', [q!.question])).toBeUndefined();
    expect(unclearStyle('make it in watercolor style')).toBeUndefined();
    expect(unclearStyle('make it in a ghibli style')).toBeUndefined();
  });
  it('the supervisor sees the wishes, and its push restates them', () => {
    const m = supervisorMessages({ goal: 'Try a different LoRa.', plan: [], todo: [], did: [], wishes: ['"Try a different LoRa.": another LoRA'] });
    expect(String(m[1].content)).toMatch(/WISHES: "Try a different LoRa\."/);
    expect(String(m[0].content)).toMatch(/never tell the agent to skip, change or break one/);
    expect(supervisorPush({ done: false, missing: ['x'], next: 'y' }, 1, ['"Try a different LoRa.": another LoRA'])).toMatch(/closest match.*wishes still hold.*ask_user/s);
  });
});

// ---- the real turn, replayed ----

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/9b', normal: 'p/9b', hard: 'p/9b' },
  unlocked: { easy: 'p/9b', normal: 'p/9b', hard: 'p/9b' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: '', unlocked: '' },
};
const at = new Date().toISOString();
const chat = (): Chat => ({ id: 'c147', title: 'Nidoking', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const RECIPE = { model: 'ill.safetensors', loras: [{ name: 'HiveMind/glow_style.safetensors', strength: 0.8 }] };
const history = (ask: string): ChatTurnMessage[] =>
  [
    { id: 'u0', role: 'user', text: ask, createdAt: at },
    { id: 'a0', role: 'assistant', text: 'Made 1 picture.', createdAt: at, images: ['chats/c147/picture-1.png'], events: [{ type: 'image', path: 'chats/c147/picture-1.png', name: 'picture-1.png', prompt: 'nidoking, purple', recipe: RECIPE }] },
  ] as ChatTurnMessage[];

type Step = { tool: string; args: Record<string, unknown> } | { text: string };
const NOT_DONE = '{"done":false,"missing":["Generate new pictures with a different LoRA"],"next":"Generate new pictures with a different LoRA"}';

function fake(script: Step[], o: { supervisor?: string; loras?: string[]; prompts?: string } = {}) {
  const calls = { agent: 0, sup: 0 };
  const agentReqs: ChatRequest[] = [];
  const ran: { name: string; args: Record<string, unknown> }[] = [];
  const made: { prompts: string[]; loras: string[] }[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, model, req) {
    if (model === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["pictures"],"steps":["Select a different LoRA","Generate"],"why":"pictures"}' };
    else if (model.startsWith('ollama-cpu/')) {
      calls.sup++;
      yield { type: 'token', text: o.supervisor ?? NOT_DONE };
    } else if (req.tools?.length) {
      agentReqs.push(req);
      const s = script[Math.min(calls.agent++, script.length - 1)];
      if ('tool' in s) yield { type: 'tool_call', index: 0, id: `t${calls.agent}`, name: s.tool, arguments: JSON.stringify(s.args) };
      else yield { type: 'token', text: s.text };
    } else if (req.json) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
    // The "images" path: the prompts are written as text, the pictures are made in code.
    else yield { type: 'token', text: o.prompts ?? 'Done.' };
    yield { type: 'done' };
  };
  const visible = o.loras ?? ['HiveMind/detail_tweaker.safetensors', 'HiveMind/glow_style.safetensors'];
  const web = (name: string): AgentTool => ({
    def: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } },
    label: () => name,
    run: async (a) => {
      ran.push({ name, args: a });
      return { text: name === 'find_lora' ? 'No results for a Nidoking LoRA.' : 'Nothing installed.' };
    },
  });
  const deps: Partial<ChatAgentDeps> = {
    settings: () => SETTINGS,
    stream,
    supervisorTimeoutMs: 300,
    pollMs: 5,
    tools: () => [web('find_lora'), web('install_lora')],
    imageModels: async (_u, hidden) => ({ checkpoints: ['ill.safetensors'], loras: hidden ? [...visible, ...Array.from({ length: 513 }, (_, i) => `other/l${i}.safetensors`)] : visible }),
    makeImages: async (m) => {
      made.push({ prompts: [...m.prompts], loras: (m.style?.loras ?? []).map((l) => l.name) });
      m.prompts.forEach((p, i) => m.onImage({ path: `chats/c147/picture-${(m.firstNumber ?? 2) + i}.png`, name: `picture-${(m.firstNumber ?? 2) + i}.png`, prompt: p }));
    },
  };
  return { deps, calls, agentReqs, ran, made };
}

async function turn(text: string, f: ReturnType<typeof fake>, ask = 'Oké I want you to make 4 images of nidoking'): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  const message: ChatTurnMessage = { id: 'u1', role: 'user', text, createdAt: at };
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: history(ask), message, attachments: [], signal: new AbortController().signal }, f.deps as ChatAgentDeps)) out.push(ev);
  return out;
}
const asks = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask');
const doneText = (evs: ChatEvent[]) => (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text;
const pushes = (f: ReturnType<typeof fake>) => [...new Set(f.agentReqs.flatMap((r) => r.messages.map((m) => String(m.content ?? ''))).filter((t) => t.startsWith('Supervisor:')))];

describe('R147: the real turn, replayed with a fake model', () => {
  it('"Try a different LoRa." with none available: an honest question with choices, no pictures, no supervisor push', async () => {
    const f = fake([
      { tool: 'list_image_models', args: { search: 'Nidoking' } },
      { tool: 'make_pictures', args: { prompts: ['nidoking, purple, horn'] } },
      { text: 'There is no Nidoking LoRA at all. Shall I switch model, or stop — which would you like?' },
      { text: 'I made the pictures without a LoRA.' },
    ]);
    const evs = await turn('Try a different LoRa.', f);
    expect(f.made).toEqual([]);
    expect(f.calls.sup).toBe(0);
    expect(pushes(f)).toEqual([]);
    const a = asks(evs).pop();
    expect(a?.buttons).toEqual(['Search online for a LoRA', 'Make them without a LoRA', 'Stop here']);
    const t = doneText(evs);
    expect(t).toMatch(/I can't do "Try a different LoRa\." yet: this chat may use 2 LoRAs, and none of them fits "Nidoking"; an unlocked chat may use others/);
    expect(t).not.toMatch(/513/);
    expect(t).not.toMatch(/no Nidoking LoRA at all/);
    // The model heard the wish in its refusal, and that the lock keeps some out (never how many).
    const tools = f.agentReqs.flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)));
    expect(tools.join('\n')).toMatch(/Not run — the user asked "Try a different LoRa\.", but this call has no LoRA/);
    expect(tools.join('\n')).toMatch(/an unlocked chat may use others/);
    expect(tools.join('\n')).not.toMatch(/513/);
    expect(tools.join('\n')).not.toMatch(/other\/l\d+/);
    expect(evs.some((e) => e.type === 'supervisor' && /waiting for you/.test(e.note))).toBe(true);
  });

  it('with one available, that one is really in the make_pictures call', async () => {
    const f = fake(
      [
        { tool: 'make_pictures', args: { prompts: ['nidoking, purple, horn'] } },
        { tool: 'list_image_models', args: { search: 'Nidoking' } },
        { tool: 'make_pictures', args: { prompts: ['nidoking, purple, horn'], model: 'ill.safetensors', loras: [{ name: 'HiveMind/nidoking_pkmn.safetensors', strength: 0.8 }] } },
        { text: 'Made the picture with the nidoking_pkmn LoRA.' },
      ],
      { supervisor: '{"done":true,"missing":[],"next":""}', loras: ['HiveMind/glow_style.safetensors', 'HiveMind/nidoking_pkmn.safetensors'] },
    );
    const evs = await turn('Try a different LoRa.', f);
    expect(f.made.length).toBeGreaterThan(0);
    for (const m of f.made) expect(m.loras).toContain('HiveMind/nidoking_pkmn.safetensors');
    expect(evs.some((e) => e.type === 'watch' && /✋ make_pictures not run/.test(e.note))).toBe(true);
  });

  it('with a fallback given earlier, the online search runs first', async () => {
    const f = fake([
      { tool: 'list_image_models', args: { search: 'Nidoking' } },
      { text: 'There is no Nidoking LoRA. Do you want me to stop?' },
      { tool: 'find_lora', args: { query: 'nidoking lora civitai' } },
      { text: 'The search found nothing.' },
    ]);
    const evs = await turn('Try a different LoRa.', f, 'Oké I want you to make 4 images of nidoking do a online search for nidoking lora if we don\'t have one');
    expect(f.ran.map((r) => r.name)).toContain('find_lora');
    expect(f.made).toEqual([]);
    expect(asks(evs).pop()?.buttons).toEqual(['Make them without a LoRA', 'Stop here']);
    expect(doneText(evs)).toMatch(/The online search found nothing I could install/);
  });

  it('a question never starts make_pictures', async () => {
    const f = fake([{ tool: 'make_pictures', args: { prompts: ['nidoking'] } }, { text: 'The food came from reference pictures of the wrong thing.' }], { supervisor: '{"done":true,"missing":[],"next":""}' });
    const evs = await turn('why is there food in the back of the picture?', f);
    expect(f.made).toEqual([]);
    expect(evs.some((e) => e.type === 'tool' && /picture\(s\) in the background/.test(e.name))).toBe(false);
  });

  it('"make 2 pictures, no hats" makes exactly 2, without hats (written prompts, made in code)', async () => {
    // The model writes 3 prompts, one with a hat: 2 are made, and the hat part is left out.
    const f = fake([{ text: '-' }], { prompts: '```prompt\nnidoking standing on a hill, purple\n```\n```prompt\nnidoking roaring, wearing a hat\n```\n```prompt\nnidoking sleeping\n```' });
    const evs = await turn('make 2 pictures of nidoking, no hats', f);
    const prompts = f.made.flatMap((m) => m.prompts);
    expect(prompts).toHaveLength(2);
    expect(prompts.join(' ')).not.toMatch(/\bhats?\b/);
    expect(prompts[1]).toMatch(/nidoking roaring/);
    expect(evs.some((e) => e.type === 'watch' && /Left out of the prompt: hat — you said no to it/.test(e.note))).toBe(true);
  });
});
