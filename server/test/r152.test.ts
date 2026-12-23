// R152 (2026-12-23): a 9B model wrote the same two-line "Step 1 (Done) … Step 2 (Doing): Calling make_pictures" block
// about 165 times (34 KB, 30 minutes) and nothing stopped it. The loop guard now knows blocks of lines and long periods,
// a stopped text keeps one copy, a tool turn that only talks about the tool ends fast and honestly, old looped answers go
// back to the model collapsed, and a lost GPU is said once.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { LoopGuard, collapseRepeats, oneCopy } from '../src/providers/loopGuard.js';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { GPU_GONE_LINE, gpuGoneWhy, noteGpuGone, resetGpuHealth, smiFault } from '../src/services/gpuHealth.js';

const BLOCK =
  '**Step 1 (Done):** Analyzed why the ice cream cone keeps appearing.\n' +
  '**Step 2 (Doing):** Calling `make_pictures` with a strict negative prompt to remove the ice cream and force the male character.\n' +
  '\n' +
  '---\n' +
  '\n';

/** Cut a text into chunks of `size` characters ('word' = at spaces, 'line' = at line ends). */
function chunks(text: string, size: number | 'word' | 'line'): string[] {
  if (size === 'word') return text.split(/(?<= )/);
  if (size === 'line') return text.split(/(?<=\n)/);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Feed until the guard stops it; returns how many characters went in (Infinity = never stopped). */
function stopsAfter(text: string, size: number | 'word' | 'line'): { at: number; note?: string } {
  const g = new LoopGuard();
  let at = 0;
  for (const c of chunks(text, size)) {
    at += c.length;
    const v = g.push(c);
    if (v.loop) return { at, note: v.note };
  }
  return { at: Infinity };
}

const flagged = (text: string, size: number | 'word' | 'line' = 'word') => stopsAfter(text, size).at !== Infinity;

describe('R152: the loop guard stops a repeated block of lines', () => {
  for (const size of [1, 3, 7, 50, 'word', 'line'] as const) {
    it(`the event's block is stopped within 3 copies (chunks: ${size})`, () => {
      const r = stopsAfter(BLOCK.repeat(10), size);
      expect(r.at).toBeLessThanOrEqual(BLOCK.length * 3 + 50);
      expect(r.note).toMatch(/repeated/);
    });
  }
  it('a passage of ~1000 characters repeated 3× (one long line, no terminators in common) is stopped', () => {
    const para = Array.from({ length: 40 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}x stays`).join(' ') + ' and then; ';
    expect(para.length).toBeGreaterThan(400);
    expect(flagged(para.repeat(4), 13)).toBe(true);
    expect(stopsAfter(para.repeat(4), 13).at).toBeLessThanOrEqual(para.length * 3 + 64);
  });
  it('the block with an intro before it is still stopped, and twice is not a loop', () => {
    expect(flagged('Here is my plan.\n\n' + BLOCK.repeat(3), 'line')).toBe(true);
    expect(flagged('Here is my plan.\n\n' + BLOCK.repeat(2), 'line')).toBe(false);
  });
});

describe('R152: no false alarms', () => {
  it('a table with fixed columns and different rows', () => {
    const rows = ['| Name | Age | City |', '|------|-----|------|', ...Array.from({ length: 12 }, (_, i) => `| Person ${String.fromCharCode(65 + i)} | ${20 + i} | Town ${i % 3} |`)];
    expect(flagged(rows.join('\n') + '\n', 'line')).toBe(false);
    expect(flagged(rows.join('\n') + '\n', 1)).toBe(false);
  });
  it('a table where some rows are the same', () => {
    const rows = ['| Check | Result |', '|---|---|', '| Eyes open | yes |', '| Eyes open | yes |', '| Eyes open | yes |', '| Teeth | fine |'];
    expect(flagged(rows.join('\n') + '\n', 'line')).toBe(false);
  });
  it('code with repeated lines', () => {
    const code = '```js\nfunction draw(ctx) {\n  ctx.beginPath();\n  ctx.fill();\n  ctx.fill();\n  ctx.fill();\n  ctx.stroke();\n}\nfor (let i = 0; i < 3; i++) {\n  total += value;\n  total += value;\n  total += value;\n}\n```\nThat draws it.\n';
    expect(flagged(code, 'line')).toBe(false);
    expect(flagged(code, 1)).toBe(false);
  });
  it('code with a repeated block of lines (switch cases)', () => {
    const code = '```ts\nswitch (kind) {\n' + ['  case "a":\n    result.push(item);\n    break;\n', '  case "b":\n    result.push(item);\n    break;\n', '  case "c":\n    result.push(item);\n    break;\n'].join('') + '}\n```\n';
    expect(flagged(code, 'line')).toBe(false);
  });
  it('a list with a fixed format and different content', () => {
    const list = Array.from({ length: 10 }, (_, i) => `- **Picture ${i + 1}:** a ${['red', 'blue', 'green', 'pink', 'grey'][i % 5]} dragon in the ${['forest', 'snow', 'desert'][i % 3]}, checked ✓\n`).join('');
    expect(flagged(list, 'line')).toBe(false);
    expect(flagged(list, 1)).toBe(false);
  });
  it('a refrain twice', () => {
    const song = 'Verse one goes here today.\nWe sing along the road tonight,\nunder the stars so bright.\nWe sing along the road tonight,\nunder the stars so bright.\nVerse two is different now.\n';
    expect(flagged(song, 'line')).toBe(false);
    expect(flagged(song, 1)).toBe(false);
  });
  it('JSON', () => {
    const json = JSON.stringify({ items: Array.from({ length: 12 }, (_, i) => ({ type: 'picture', status: 'done', score: 0.8, name: `picture-${i + 1}.png` })) }, null, 2);
    expect(flagged(json, 'line')).toBe(false);
    expect(flagged(json, 5)).toBe(false);
  });
  it('a long normal answer', () => {
    const prose = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} explains point number ${i * 7 % 13} about the ${['castle', 'river', 'forest', 'village'][i % 4]} and why it matters for ${['Anna', 'the team', 'the town'][i % 3]}.\n\n`).join('');
    expect(flagged(prose, 'word')).toBe(false);
  });
});

describe('R152: one copy of the repeated part', () => {
  it('three copies (and a cut fourth) become one', () => {
    const text = 'I will make it now.\n\n' + BLOCK.repeat(3) + BLOCK.slice(0, 40);
    const one = oneCopy(text);
    expect(one.split('Step 1 (Done)').length - 1).toBe(1);
    expect(one).toContain('I will make it now.');
    expect(one).toContain('force the male character');
  });
  it('a normal text comes back unchanged', () => {
    const t = 'A short answer.\n\nWith two paragraphs that are different.\n';
    expect(oneCopy(t)).toBe(t);
    expect(oneCopy('ok')).toBe('ok');
  });
  it('old answers: a repeated block goes back once with "(repeated)"', () => {
    const c = collapseRepeats('Sure.\n\n' + BLOCK.repeat(165));
    expect(c.length).toBeLessThan(400);
    expect(c.split('Step 1 (Done)').length - 1).toBe(1);
    expect(c).toContain('(repeated)');
    const plain = 'Line one is here.\nLine two is there.\nLine three ends it.';
    expect(collapseRepeats(plain)).toBe(plain);
  });
});

// ---- the agent turn ----

// Own model names: a model listed as "cannot call tools" stays listed for the whole test file.
const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'r152/a4b', normal: 'r152/a4b', hard: 'r152/b9b' },
  unlocked: { easy: 'r152/a4b', normal: 'r152/a4b', hard: 'r152/b9b' },
  pictureReader: { locked: 'r152/eye', unlocked: 'r152/eye' },
  pictureChecker: { locked: 'r152/eye', unlocked: 'r152/eye' },
  planner: { locked: 'r152/plan', unlocked: 'r152/plan' },
  fastStep: { locked: 'r152/fast', unlocked: 'r152/fast' },
};
const at = new Date().toISOString();
const chat = (id: string): Chat => ({ id, title: 'Fake picture chat', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const PLAN = '{"level":"normal","action":"answer","intents":["answer"],"why":"a correction of the prompt and a new image generation without the ice cream"}';
const someTools = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) },
];
const pictures: ChatAgentDeps['pictures'] = (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' }));
async function run(text: string, d: ChatAgentDeps, h: ChatTurnMessage[], chatId: string): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(chatId), history: h, message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
/** One fake picture as the last answer (with `text` as its answer), so the next ask is a picture follow-up (R80). */
function afterPicture(id: string, text = 'Here it is.'): ChatTurnMessage[] {
  const events: ChatEvent[] = [{ type: 'image', path: `chats/${id}/picture-1.png`, name: 'picture-1.png', prompt: '1boy, park, ice cream cone' }];
  return [
    user('Make an anime picture of the boy in a park.'),
    { id: `a-${id}`, role: 'assistant', text, images: [`chats/${id}/picture-1.png`], createdAt: at, meta: { model: 'r152/b9b', level: 'normal' }, events } as ChatTurnMessage,
  ];
}
const ASK = 'Now the boy again but take away the ice cream cone';
const said = (evs: ChatEvent[]) => evs.map((e) => (e.type === 'token' ? e.text : '')).join('');
const doneOf = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
/** A stream that writes the event's block on and on (word by word) for every request with tools. */
function looping(log: { model: string; req: ChatRequest }[]): ChatAgentDeps['stream'] {
  return async function* (_o, modelId, req: ChatRequest) {
    if (modelId === 'r152/plan') yield { type: 'token', text: PLAN };
    else if (req.tools?.length) {
      log.push({ model: modelId, req });
      for (let i = 0; i < 200; i++) for (const w of BLOCK.split(/(?<= )/)) yield { type: 'token', text: w };
    } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
    yield { type: 'done' };
  };
}

describe('R152: a picture turn where two models only write about calling make_pictures', () => {
  it('A loops, is asked once more (tool use forced), loops again; B loops: the turn ends fast with one honest line', async () => {
    const log: { model: string; req: ChatRequest }[] = [];
    const rendered: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => void rendered.push(...o.prompts);
    // An earlier answer that looped and was stored like that (before R152).
    const old = afterPicture('r152a', 'Working on it.\n\n' + BLOCK.repeat(40));
    const t0 = Date.now();
    const evs = await run(ASK, { settings: () => SETTINGS, stream: looping(log), tools: someTools, makeImages, pictures, pollMs: 5, probeTools: async () => false }, old, 'r152a');
    expect(Date.now() - t0).toBeLessThan(10_000);
    // A, A once more, B — never a third long run.
    expect(log.map((l) => l.model)).toEqual(['r152/a4b', 'r152/a4b', 'r152/b9b']);
    expect(log[1].req.toolChoice).toBe('required');
    // The looped text never goes back to a model: not the old stored one (collapsed), not this turn's.
    const firstAsk = JSON.stringify(log[0].req.messages);
    expect(firstAsk.split('Step 1 (Done)').length - 1).toBe(1);
    expect(firstAsk).toContain('(repeated)');
    for (const l of log.slice(1)) expect(JSON.stringify(l.req.messages).split('Step 1 (Done)').length - 1).toBe(1);
    const end = doneOf(evs);
    expect(end.message.text).toBe('I could not start the pictures: two models only wrote about it. Press Try again or pick another model.');
    expect(end.message.meta?.error).toBeUndefined();
    expect(evs.some((e) => e.type === 'ask' && e.buttons.length > 0)).toBe(true);
    expect(rendered).toEqual([]);
    // Every stop was a loop stop, well before the 80 KB cap.
    expect(evs.filter((e) => e.type === 'loop').every((e) => !/KB/.test((e as { note: string }).note))).toBe(true);
  });

  it('a looped text that does hold a picture prompt: code makes the picture instead of asking again', async () => {
    const rendered: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      o.prompts.forEach((pr, i) => {
        rendered.push(pr);
        o.onImage({ path: `chats/r152b/picture-${i + 1}.png`, name: `picture-${i + 1}.png`, prompt: pr });
      });
    };
    const LOOP = 'Calling make_pictures now.\nPrompt: 1boy, short hair, park, smiling, no ice cream\n\n';
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'r152/plan') yield { type: 'token', text: PLAN };
      else if (req.tools?.length) {
        if (n++ === 0) for (let i = 0; i < 50; i++) yield { type: 'token', text: LOOP };
        else yield { type: 'token', text: 'Here is the picture.' };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const evs = await run(ASK, { settings: () => SETTINGS, stream, tools: someTools, makeImages, pictures, pollMs: 5 }, afterPicture('r152b'), 'r152b');
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toMatch(/1boy, short hair, park/);
    expect(said(evs)).not.toMatch(/could not start the pictures/);
  });
});

describe('R152: the time guard', () => {
  /** Ten different long lines (a period past what the guard looks for), slowly, forever. */
  const LINES = Array.from({ length: 10 }, (_, i) => `Line ${'abcdefghij'[i]}: I am still thinking about how to call the picture tool with the ${['red', 'blue', 'green', 'pink', 'grey', 'gold', 'teal', 'navy', 'lime', 'plum'][i]} background and every detail of it, slowly and carefully.\n`);
  it('plain text in a tool turn with nothing new for minutes is stopped as a loop', async () => {
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'r152/plan') yield { type: 'token', text: PLAN };
      else if (req.tools?.length) {
        calls++;
        for (let k = 0; k < 400; k++) {
          await new Promise((r) => setTimeout(r, 1));
          yield { type: 'token', text: LINES[k % LINES.length] };
        }
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const evs = await run(ASK, { settings: () => SETTINGS, stream, tools: someTools, makeImages: async () => {}, pictures, pollMs: 5, textLoopMs: 60, probeTools: async () => false }, afterPicture('r152c'), 'r152c');
    expect(evs.some((e) => e.type === 'loop' && /without calling a tool and without anything new/.test(e.note))).toBe(true);
    expect(calls).toBeLessThanOrEqual(3);
  });
  it('a long real answer (always something new) keeps going', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'r152/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["answer"],"why":"build the site"}' };
      else if (req.tools?.length) {
        for (let k = 0; k < 150; k++) {
          await new Promise((r) => setTimeout(r, 1));
          const w = (list: string[], f: number) => list[(k * f + Math.floor(k / list.length)) % list.length];
          yield { type: 'token', text: `${w(['The castle', 'A river', 'Old Tom', 'The queen', 'Her brother', 'The village', 'A storm'], 3)} ${w(['meets', 'fears', 'remembers', 'builds', 'loses', 'finds', 'paints', 'leaves'], 5)} ${w(['the bridge', 'a letter', 'the garden', 'a dragon', 'the market', 'his sword', 'the north road', 'a secret'], 7)} ${w(['at dawn', 'in winter', 'after the war', 'before the feast', 'by accident', 'with joy', 'too late', 'in silence', 'for the last time'], 2)}.\n` };
        }
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const evs = await run('Build a website that lists many points about the book', { settings: () => SETTINGS, stream, tools: someTools, pictures, pollMs: 5, textLoopMs: 60 }, [], 'r152d');
    expect(evs.some((e) => e.type === 'loop')).toBe(false);
    expect(said(evs).split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(150);
  });
});

describe('R152: a graphics card that dropped out', () => {
  it('nvidia-smi errors are read; a GPU row with one unreadable sensor is not one', () => {
    expect(smiFault('Unable to determine the device handle for GPU0000:01:00.0: Unknown Error')).toMatch(/device handle/);
    expect(smiFault('0, GPU-abc, 16384, 100, 40, 16, Tesla T4\n')).toBeUndefined();
    expect(smiFault('0, GPU-abc, 16384, 100, [Unknown Error], 16, Tesla T4\n')).toBeUndefined();
    expect(smiFault('Unable to determine the device handle for gpu 0000:05:00.0: GPU is lost.  Reboot the system to recover this GPU')).toBeTruthy();
  });
  it('a GPU model on the processor counts; a desk/CPU model, a busy GPU or a model too big for any GPU does not', () => {
    const loaded = { sizeBytes: 6e9, vramBytes: 0 };
    expect(gpuGoneWhy({ gpuModel: true, loaded })).toMatch(/size_vram 0/);
    expect(gpuGoneWhy({ gpuModel: false, loaded, smi: 'GPU is lost' })).toBe('');
    expect(gpuGoneWhy({ gpuModel: true, loaded, hostBusy: true })).toBe('');
    expect(gpuGoneWhy({ gpuModel: true, loaded: { sizeBytes: 6e9, vramBytes: 6e9 } })).toBe('');
    const router = (free: number) => ({ idleMove: true, moves: [], routes: [{ option: 0, name: 'GPU 0 (Tesla T4)', cpu: false, freeBytes: free, busy: false, models: [] }] });
    expect(gpuGoneWhy({ gpuModel: true, loaded, router: router(2e9) })).toBe('');
    expect(gpuGoneWhy({ gpuModel: true, loaded, router: router(15e9) })).toMatch(/size_vram 0/);
  });
  it('logged once per event, not per turn; again after it was over', () => {
    resetGpuHealth();
    const logs: string[] = [];
    const log = (m: string) => void logs.push(m);
    expect(noteGpuGone('nvidia-smi: GPU is lost', log)).toBe(GPU_GONE_LINE);
    expect(noteGpuGone('nvidia-smi: GPU is lost', log)).toBe(GPU_GONE_LINE);
    expect(logs).toHaveLength(1);
    expect(noteGpuGone('', log)).toBe('');
    noteGpuGone('nvidia-smi: GPU is lost', log);
    expect(logs).toHaveLength(2);
  });
  it('the chat says it in one line at the start of the turn', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'r152/plan' ? '{"level":"normal","action":"answer","intents":["answer"],"why":"a greeting"}' : 'Hello!' };
      yield { type: 'done' };
    };
    // R154: one warning card (a 'gpu' event that names the card) instead of a say + watch line.
    const evs = await run('Hi', { settings: () => SETTINGS, stream, tools: someTools, pictures, gpuTrouble: async () => ({ level: 'gone' as const, card: 'Tesla T4' }) }, [], 'r152e');
    const says = evs.filter((e) => e.type === 'gpu' && e.card === 'Tesla T4');
    expect(says).toHaveLength(1);
    expect(evs.some((e) => (e.type === 'say' && e.text === GPU_GONE_LINE) || (e.type === 'watch' && e.note === GPU_GONE_LINE))).toBe(false);
    const firstToken = evs.findIndex((e) => e.type === 'token');
    expect(evs.indexOf(says[0])).toBeLessThan(firstToken);
  });
});
