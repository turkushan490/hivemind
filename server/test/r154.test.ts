// R154 (2026-12-23): a Tesla T4 overheated (97 °C) and fell off the bus at night; models ran on the processor for 7
// hours and nobody noticed. Each card now has a state (ok / hot / gone, since when), remembered across restarts, and the
// chat shows one clear warning card per turn instead of a plain line said twice.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import {
  cardsOf,
  forgetCard,
  forgetGpuCard,
  GPU_GONE_LINE,
  gpuCards,
  resetGpuHealth,
  setGpuStoreIO,
  smiCards,
  smiFault,
  stepCards,
  turnNotice,
  type GpuStore,
} from '../src/services/gpuHealth.js';

const T4 = 'GPU-aaaa-1111';
const RTX = 'GPU-bbbb-2222';
const row = (i: number, uuid: string, temp: number | string, name: string) => `${i}, ${uuid}, 15360, 120, ${temp}, 16, ${name}`;
const both = (t4: number | string = 45, rtx: number | string = 50) => `${row(0, T4, t4, 'Tesla T4')}\n${row(1, RTX, rtx, 'NVIDIA GeForce RTX 3080')}\n`;
const onlyRtx = `${row(0, RTX, 50, 'NVIDIA GeForce RTX 3080')}\n`;
const LOST = 'Unable to determine the device handle for GPU0000:03:00.0: Unknown Error';
const EMPTY: GpuStore = { cards: {} };
const t0 = Date.UTC(2026, 11, 23, 2, 38);
const stateOf = (s: GpuStore, id: string) => s.cards[id]?.state;

describe('R154: the state of each graphics card', () => {
  it('reads the cards from nvidia-smi, names without NVIDIA/GeForce', () => {
    expect(smiCards(both())).toEqual([
      { uuid: T4, name: 'Tesla T4', temp: 45 },
      { uuid: RTX, name: 'RTX 3080', temp: 50 },
    ]);
  });
  it('a card error in nvidia-smi with no known card missing: "A graphics card" is gone', () => {
    const s = stepCards(EMPTY, `${onlyRtx}${LOST}\n`, t0);
    const cards = cardsOf(s);
    expect(cards[0]).toMatchObject({ id: 'fault', name: 'A graphics card', state: 'gone', since: t0 });
    expect(cards[0].why).toContain('Unable to determine the device handle');
    expect(stateOf(s, RTX)).toBe('ok');
  });
  it('a card error while a known card is missing names that card (and no second, nameless one)', () => {
    const seen = stepCards(EMPTY, both(), t0);
    const s = stepCards(seen, `${onlyRtx}${LOST}\n`, t0 + 60_000);
    expect(s.cards[T4]).toMatchObject({ name: 'Tesla T4', state: 'gone', since: t0 + 60_000 });
    expect(s.cards[T4].why).toContain('Unable to determine');
    expect(s.fault).toBeUndefined();
    expect(cardsOf(s).filter((c) => c.state === 'gone')).toHaveLength(1);
  });
  it('a card seen before and now missing from the list is gone — also after a restart (it was remembered)', () => {
    const seen = stepCards(EMPTY, both(), t0);
    // "Restart": only what was saved (JSON) goes on.
    const restarted = JSON.parse(JSON.stringify(seen)) as GpuStore;
    const s = stepCards(restarted, onlyRtx, t0 + 5 * 3600_000);
    expect(s.cards[T4]).toMatchObject({ state: 'gone', since: t0 + 5 * 3600_000, why: "not in nvidia-smi's list any more" });
    // Still gone a minute later: since stays the moment it went.
    expect(stepCards(s, onlyRtx, t0 + 5 * 3600_000 + 60_000).cards[T4].since).toBe(t0 + 5 * 3600_000);
  });
  it('back again: the card is ok, the warning goes away by itself', () => {
    const gone = stepCards(stepCards(EMPTY, both(), t0), onlyRtx, t0 + 1000);
    const back = stepCards(gone, both(), t0 + 2000);
    expect(stateOf(back, T4)).toBe('ok');
    expect(turnNotice(cardsOf(back))).toBeUndefined();
  });
  it('hot from 90 °C, and back to ok only below 85 °C (no flicker)', () => {
    let s = stepCards(EMPTY, both(89), t0);
    expect(stateOf(s, T4)).toBe('ok');
    s = stepCards(s, both(90), t0 + 1);
    expect(s.cards[T4]).toMatchObject({ state: 'hot', temp: 90, since: t0 + 1 });
    s = stepCards(s, both(87), t0 + 2);
    expect(s.cards[T4]).toMatchObject({ state: 'hot', temp: 87, since: t0 + 1 });
    s = stepCards(s, both(85), t0 + 3);
    expect(stateOf(s, T4)).toBe('hot');
    s = stepCards(s, both(84), t0 + 4);
    expect(stateOf(s, T4)).toBe('ok');
    s = stepCards(s, both(88), t0 + 5);
    expect(stateOf(s, T4)).toBe('ok');
    expect(stateOf(stepCards(s, both(97), t0 + 6), T4)).toBe('hot');
  });
  it('a forgotten card ("This card was removed") never warns again; a new card error does', () => {
    const gone = stepCards(stepCards(EMPTY, both(), t0), onlyRtx, t0 + 1000);
    const forgot = forgetCard(gone, T4);
    expect(forgot.cards[T4]).toBeUndefined();
    const later = stepCards(forgot, onlyRtx, t0 + 2000);
    expect(cardsOf(later).filter((c) => c.state !== 'ok')).toEqual([]);
    // A nameless card error, forgotten, stays quiet while nvidia-smi says the same.
    const fault = stepCards(EMPTY, `${onlyRtx}${LOST}\n`, t0);
    const quiet = stepCards(forgetCard(fault, 'fault'), `${onlyRtx}${LOST}\n`, t0 + 1000);
    expect(quiet.fault).toBeUndefined();
    expect(stepCards(quiet, `${onlyRtx}${LOST}\n`, t0 + 2000).fault).toBeUndefined();
    expect(stepCards(quiet, `${onlyRtx}GPU is lost\n`, t0 + 3000).fault).toBeDefined();
  });
  it('no NVIDIA at all: no cards, nothing to show', () => {
    const s = stepCards(EMPTY, undefined, t0);
    expect(cardsOf(s)).toEqual([]);
    expect(turnNotice(cardsOf(s))).toBeUndefined();
    // nvidia-smi there but no devices, and no card ever seen: nothing either.
    expect(cardsOf(stepCards(EMPTY, 'No devices were found\n', t0))).toEqual([]);
  });
  it('a sensor field "[Unknown Error]" is not a card that dropped out', () => {
    const text = `${row(0, T4, '[Unknown Error]', 'Tesla T4')}\n`;
    expect(smiFault(text)).toBeUndefined();
    const seen = stepCards(EMPTY, both(), t0);
    const s = stepCards(seen, `${text}${onlyRtx.replace(/^0/, '1')}`, t0 + 1000);
    expect(stateOf(s, T4)).toBe('ok');
    expect(s.cards[T4].temp).toBe(45);
    expect(s.fault).toBeUndefined();
  });
  it('the turn warning names the card: gone first, else hot', () => {
    const cards = cardsOf(stepCards(stepCards(EMPTY, both(93), t0), both(93), t0 + 1));
    expect(turnNotice(cards)).toEqual({ level: 'hot', card: 'Tesla T4', temp: 93, since: t0 });
    const gone = cardsOf(stepCards(stepCards(EMPTY, both(93), t0), onlyRtx, t0 + 5));
    expect(turnNotice(gone)).toMatchObject({ level: 'gone', card: 'Tesla T4', since: t0 + 5 });
    // Only the R152 check saw it (a GPU model loaded fully on the processor): still a card, nameless.
    expect(turnNotice([], 'a GPU model is loaded fully on the processor (size_vram 0, 6.0 GB)')).toMatchObject({ level: 'gone', card: 'A graphics card' });
  });
});

describe('R154: the cards are remembered in the settings, nvidia-smi at most once a minute', () => {
  let saved: GpuStore | undefined;
  let saves = 0;
  beforeEach(() => {
    saved = undefined;
    saves = 0;
    resetGpuHealth();
    setGpuStoreIO({ load: () => (saved ? (JSON.parse(JSON.stringify(saved)) as GpuStore) : undefined), save: (s) => ((saved = s), saves++) });
  });
  it('reads nvidia-smi once a minute, saves only on a change, logs a card that went once', async () => {
    let reads = 0;
    let text = both();
    const read = async () => (reads++, text);
    const logs: string[] = [];
    const log = (m: string) => void logs.push(m);
    await gpuCards(read, log, t0);
    await gpuCards(read, log, t0 + 30_000);
    expect(reads).toBe(1);
    expect(saves).toBe(1);
    text = onlyRtx;
    await gpuCards(read, log, t0 + 61_000);
    expect(reads).toBe(2);
    expect(saves).toBe(2);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/Tesla T4 dropped out/);
    await gpuCards(read, log, t0 + 122_000);
    expect(logs).toHaveLength(1);
    expect(saves).toBe(2);
  });
  it('after a restart of the app a missing card is still reported; "This card was removed" forgets it for good', async () => {
    await gpuCards(async () => both(), undefined, t0);
    resetGpuHealth(); // the app restarts: only the saved settings remain
    const cards = await gpuCards(async () => onlyRtx, undefined, t0 + 3600_000);
    expect(cards.find((c) => c.id === T4)).toMatchObject({ state: 'gone', name: 'Tesla T4' });
    expect(await forgetGpuCard(T4)).toBe(true);
    resetGpuHealth();
    const after = await gpuCards(async () => onlyRtx, undefined, t0 + 7200_000);
    expect(after.map((c) => c.id)).toEqual([RTX]);
  });
});

describe('R154: the warning in a turn', () => {
  const SETTINGS: ChatModelSettings = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'r154/a4b', normal: 'r154/a4b', hard: 'r154/b9b' },
    unlocked: { easy: 'r154/a4b', normal: 'r154/a4b', hard: 'r154/b9b' },
    pictureReader: { locked: 'r154/eye', unlocked: 'r154/eye' },
    pictureChecker: { locked: 'r154/eye', unlocked: 'r154/eye' },
    planner: { locked: 'r154/plan', unlocked: 'r154/plan' },
    fastStep: { locked: 'r154/fast', unlocked: 'r154/fast' },
  };
  const at = new Date().toISOString();
  const chat: Chat = { id: 'r154-chat', title: 'GPU chat', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const tools = (): AgentTool[] => [{ def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) }];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
    yield { type: 'token', text: modelId === 'r154/plan' ? '{"level":"normal","action":"answer","intents":["answer"],"why":"a greeting"}' : 'Hello!' };
    yield { type: 'done' };
  };
  async function run(gpuTrouble: ChatAgentDeps['gpuTrouble']): Promise<ChatEvent[]> {
    const out: ChatEvent[] = [];
    const message: ChatTurnMessage = { id: `u-${Math.random()}`, role: 'user', text: 'Hi', createdAt: at };
    const deps: ChatAgentDeps = { settings: () => SETTINGS, stream, tools, pictures: (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' })), ...(gpuTrouble && { gpuTrouble }) };
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history: [], message, attachments: [], signal: new AbortController().signal }, deps)) out.push(ev);
    return out;
  }
  it('one warning card that names the card, before the answer — never the same text twice', async () => {
    const evs = await run(async () => ({ level: 'gone', card: 'Tesla T4', since: t0 }));
    const cards = evs.filter((e) => e.type === 'gpu');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: 'gpu', level: 'gone', card: 'Tesla T4', since: t0 });
    expect(evs.indexOf(cards[0])).toBeLessThan(evs.findIndex((e) => e.type === 'token'));
    const texts = evs.flatMap((e) => (e.type === 'say' ? [e.text] : e.type === 'watch' ? [e.note] : []));
    expect(texts.filter((t) => /graphics card|Tesla T4|processor/i.test(t))).toEqual([]);
    expect(texts).not.toContain(GPU_GONE_LINE);
  });
  it('no trouble (or a model on the processor on purpose): no card at all', async () => {
    const evs = await run(async () => undefined);
    expect(evs.some((e) => e.type === 'gpu')).toBe(false);
  });
});

describe('R154: a failed look at the cards is no false alarm', () => {
  it('one empty answer (timeout) keeps the cards; three in a row mean gone; a good look starts over', async () => {
    resetGpuHealth();
    let saved: GpuStore | undefined;
    setGpuStoreIO({ load: () => saved, save: (x) => void (saved = x) });
    const at = async (text: string, min: number) => (await gpuCards(async () => text, undefined, t0 + min * 61_000)).map((c) => c.state);
    expect(await at(both(), 0)).toEqual(['ok', 'ok']);
    expect(await at('\n', 1)).toEqual(['ok', 'ok']);
    // The same cached look asked again does not count twice.
    expect((await gpuCards(async () => '\n', undefined, t0 + 61_000 + 5_000)).map((c) => c.state)).toEqual(['ok', 'ok']);
    expect(await at('\n', 2)).toEqual(['ok', 'ok']);
    expect(await at(both(), 3)).toEqual(['ok', 'ok']);
    expect(await at('\n', 4)).toEqual(['ok', 'ok']);
    expect(await at('\n', 5)).toEqual(['ok', 'ok']);
    expect(await at('\n', 6)).toEqual(['gone', 'gone']);
    expect(await at(both(), 7)).toEqual(['ok', 'ok']);
    // "No devices were found" is real news at once.
    expect(await at('No devices were found\n', 8)).toEqual(['gone', 'gone']);
    setGpuStoreIO(undefined);
    resetGpuHealth();
  });
});
