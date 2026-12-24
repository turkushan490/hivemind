// R168: a LoRA is offered (name, site, size) before it is downloaded; "not sure" is not "not checked".
import { describe, expect, it } from 'vitest';
import { galleryText, pictureGallery, type Chat, type ChatEvent, type ChatModelSettings, type ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, doneCheck, falseCheckClaim, pictureSummary, verdictEvent, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { chatTools } from '../src/agent/chatTools.js';
import { downloadAsked, mayDownload, NO_LORA_BUTTON, offerAnswer, type FoundLora } from '../src/agent/loraFind.js';
import { closingFacts, factsText, shownPictures } from '../src/agent/pictureClosing.js';

const at = '2026-12-24T10:00:00.000Z';
const set = { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' };
const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: set, unlocked: set, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
const msg = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const lora = (n: number, title: string): FoundLora => ({ source: 'civitai', page: `https://civitai.com/models/${n}`, url: `u${n}`, title, file: `${n}.safetensors`, family: 'illustrious', triggers: ['nidoking'], score: 9, sizeBytes: 200 * 1024 ** 2, modelId: n, versionId: n * 10, id: `c${n}`, fits: true });
const LIST = [lora(1, 'Nidoking (Pokemon)'), lora(2, 'Nidoking Old Style')];
const WAI = 'waiIllustriousSDXL_v170.safetensors';
const ASK = 'Make a picture of Nidoking, the pokemon, on a beach, anime style';

function studio(o: { action?: 'images' | 'answer'; fail?: boolean } = {}) {
  const got = { downloads: [] as string[], searches: 0, styles: [] as { loras?: { name: string }[] }[], prompts: [] as string[] };
  let step = 0;
  const deps = {
    settings: () => SETTINGS,
    pollMs: 5,
    stream: async function* (_o: string, id: string) {
      if (id === 'p/plan') yield { type: 'token', text: `{"level":"normal","action":"${o.action ?? 'images'}","count":1,"intents":["pictures"],"why":"pictures"}` };
      else if (o.action === 'answer' && step++ === 0) yield { type: 'tool_call', index: 0, id: 't1', name: 'make_pictures', arguments: JSON.stringify({ subject: 'Nidoking', prompts: ['nidoking, pokemon, on a beach'] }) };
      else yield { type: 'token', text: 'Here:\n\n```prompt\nnidoking, pokemon, on a beach\n```' };
      yield { type: 'done' };
    },
    makeImages: async (x: Parameters<NonNullable<ChatAgentDeps['makeImages']>>[0]) => {
      got.styles.push(x.style as { loras?: { name: string }[] });
      x.prompts.forEach((p, i) => (got.prompts.push(p), x.onImage({ path: `chats/r168/picture-${(x.firstNumber ?? 1) + i}.png`, name: 'x.png', prompt: p })));
    },
    imageCatalog: async () => ({ checkpoints: [WAI], loras: [{ name: 'HiveMind/Gengar_Illustrious.safetensors', family: 'illustrious', triggers: ['gengar'] }] }),
    findLora: async () => (got.searches++, LIST),
    downloadLora: async (_u: string, x: { candidate?: { title: string; file: string; page: string }; subject: string }) => {
      got.downloads.push(x.candidate?.title ?? `any ${x.subject}`);
      if (o.fail) throw new Error('the site said no');
      return { name: `HiveMind/${x.candidate?.file ?? 'best.safetensors'}`, page: 'https://civitai.com/models/1', sizeBytes: 1024 ** 2, triggers: ['nidoking'], family: 'illustrious', source: 'civitai' };
    },
    ...(o.action === 'answer' && { tools: () => [] }),
  } as unknown as ChatAgentDeps;
  return { got, deps };
}
let nr = 0;
async function talk(deps: ChatAgentDeps, id: string, history: ChatTurnMessage[], text: string) {
  const chat: Chat = { id, title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const events: ChatEvent[] = [];
  const m = msg(text);
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history, message: m, attachments: [], signal: new AbortController().signal }, deps)) events.push(ev);
  const done = (events.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message;
  return { events, done, history: [...history, m, { ...done, events }] as ChatTurnMessage[] };
}

describe('R168: a LoRA is offered before it is downloaded', () => {
  for (const action of ['images', 'answer'] as const) {
    it(`${action}: name, site and size with buttons; nothing downloaded or drawn; the button goes on with that LoRA`, async () => {
      const { got, deps } = studio({ action });
      const id = `r168-${nr++}`;
      const a = await talk(deps, id, [], ASK);
      expect(got).toMatchObject({ downloads: [], styles: [], searches: 1 });
      const ask = a.events.find((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask')!;
      expect(ask.question).toMatch(/Nidoking \(Pokemon\) — civitai\.com, 200 MB/);
      expect(ask.buttons).toEqual(['Download Nidoking (Pokemon)', 'Download Nidoking Old Style', NO_LORA_BUTTON]);
      expect(a.done.meta?.buttons).toEqual(ask.buttons);
      expect(a.done.text).not.toMatch(/```prompt/); // no cut-off picture turn for the page to continue
      const b = await talk(deps, id, a.history, 'Download Nidoking Old Style');
      expect(got.downloads).toEqual(['Nidoking Old Style']);
      expect(got.prompts[0]).toMatch(/nidoking/);
      expect(got.styles[0].loras?.map((l) => l.name)).toContain('HiveMind/2.safetensors');
      expect(b.done.images?.length).toBe(1);
    });
  }

  it('"Go on without a LoRA" makes the pictures, and later messages do not ask again', async () => {
    const { got, deps } = studio();
    const a = await talk(deps, 'r168-no', [], ASK);
    const b = await talk(deps, 'r168-no', a.history, NO_LORA_BUTTON);
    expect(got.downloads).toEqual([]);
    expect(b.done.images?.length).toBe(1);
    const c = await talk(deps, 'r168-no', b.history, 'Make another picture of Nidoking, the pokemon, in a forest');
    expect(got.searches).toBe(1);
    expect(c.events.some((e) => e.type === 'ask' && e.buttons.includes(NO_LORA_BUTTON))).toBe(false);
  });

  it('the user asked for a download before (a standing wish): no question', async () => {
    const { got, deps } = studio();
    await talk(deps, 'r168-ask', [msg('If we have no LoRA for something, download one')], ASK);
    expect(got).toMatchObject({ downloads: ['any Nidoking'], searches: 0 });
    expect(got.styles.length).toBeGreaterThan(0);
  });

  it('a failed download is said, and the pictures are still made', async () => {
    const { got, deps } = studio({ fail: true });
    const a = await talk(deps, 'r168-fail', [], ASK);
    const b = await talk(deps, 'r168-fail', a.history, 'Download Nidoking (Pokemon)');
    expect(b.done.text).toMatch(/could not be installed/);
    expect(got.styles.length).toBe(1);
  });

  it('what counts as a yes', () => {
    for (const t of ["please don't download a lora", 'make it without downloading a LoRA', 'geen lora downloaden']) expect(mayDownload(t), t).toBe(false);
    // An old button or an old request was about that LoRA only; a standing wish counts.
    expect(downloadAsked('Download Gengar IL\nmake Nidoking')).toBe(false);
    expect(downloadAsked('download a gengar lora\nmake Nidoking')).toBe(false);
    expect(downloadAsked("search online if we don't have one\nmake Nidoking")).toBe(true);
    expect(offerAnswer(LIST, 'yes please')?.pick?.title).toBe('Nidoking (Pokemon)');
    expect(offerAnswer(LIST, '2')?.pick?.title).toBe('Nidoking Old Style');
    expect(offerAnswer(LIST, 'no')).toEqual({});
    expect(offerAnswer(LIST, 'what is a lora?')).toBeUndefined();
  });

  it('the install tool takes only the LoRA of the pressed button', async () => {
    const chat = { id: 'r168-tool', title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
    const installed: string[] = [];
    const tools = (now: string, said = now) =>
      chatTools({
        user: { id: 'u1', username: 'u1', role: 'admin' } as never, chat, model: 'p/9b', chatPictures: [], scope: { text: said, ids: [], said, now },
        loraSearch: { find: async () => ({ list: LIST, family: 'illustrious', tried: [], errors: [] }), fromLink: async () => LIST[0] },
        installLora: async (x) => (installed.push(x.candidate?.title ?? '?'), { name: 'n', page: '', sizeBytes: 1, triggers: [], family: 'illustrious', source: 'civitai' }),
      });
    const call = (ts: ReturnType<typeof tools>, name: string, args: Record<string, unknown>) => ts.find((t) => t.def.function.name === name)!.run(args, new AbortController().signal);
    expect((await call(tools('try another lora'), 'find_lora', { subject: 'Nidoking' })).event?.type).toBe('ask');
    await call(tools('Download Nidoking Old Style'), 'install_lora', { lora: 'c1' });
    expect(installed).toEqual(['Nidoking Old Style']);
    const later = await call(tools('make Nidoking again', 'Download Nidoking Old Style\nmake Nidoking again'), 'install_lora', { subject: 'Nidoking' });
    expect(later.event?.type).toBe('ask');
    expect(installed.length).toBe(1);
  });
});

describe('R168: "not sure" with its reason, everywhere', () => {
  const v = { problems: ['not sure: two tails?'], unsure: true as const, details: 'not sure: two tails?' };
  const img = (n: number): ChatEvent => ({ type: 'image', path: `p${n}.png`, name: `picture-${n}.png`, prompt: 'x' });
  const events: ChatEvent[] = [img(1), verdictEvent({ n: 1, path: 'p1.png' }, v), img(2), verdictEvent({ n: 2, path: 'p2.png' }, { problems: ['not checked: no answer'] })];

  it('the gallery, its text, the closing facts and "show my pictures"', () => {
    const g = pictureGallery(events);
    expect(g.rows[0]).toMatchObject({ unsure: true, why: 'two tails?' });
    expect(g.rows[1].unsure).toBeUndefined();
    expect(galleryText(g)).toMatch(/#1 \? not sure — two tails\?[\s\S]*#2 \? not checked/);
    const f = closingFacts(g);
    expect(f.notChecked).toEqual([2]);
    expect(factsText(f)).toMatch(/not sure .*#1 \(two tails\?\)/);
    expect(shownPictures(g, 'good', 'English').text).toMatch(/not sure about #1 \(two tails\?\)\. 1 not checked/);
  });

  it('an answer saved before (no `unsure` in the event) says it too', () => {
    const { unsure: _u, ...old } = verdictEvent({ n: 1, path: 'p1.png' }, v);
    expect(pictureGallery([img(1), old]).rows[0].unsure).toBe(true);
  });

  it('the turn summary, the done line and a false claim', () => {
    const sum = pictureSummary({ good: [], bad: [], replaced: [], unchecked: [{ n: 1 }], learned: [], switched: [] }, new Map([[1, v]]), new Map(), 1);
    expect(sum.text).toBe('The check is not sure about picture 1 (two tails?) — look at it yourself.');
    expect(doneCheck({ pictures: { want: 1, made: 1, unchecked: 0, unsure: 1 }, answer: 'x' }).line).toMatch(/\? 1 not sure/);
    expect(falseCheckClaim('All pictures passed the check.', [2], [1])).toMatch(/picture 2 was NOT checked; picture 1 was checked but the check is NOT SURE/);
    expect(falseCheckClaim('Picture 1 is not sure.', [], [1])).toBeUndefined();
  });
});
