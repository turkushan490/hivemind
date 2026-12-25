// R180 C1/C2/C4/C5: the chat agent answers in a HiveBot chat. One message in, a stream of the normal ChatEvents plus
// `speak` lines out. Reuses chatAgentTurn (not a copy): this runner is to HiveBot chats what api/chats.ts streamTurn is
// to the own chats, with hivebotChatStore as its storage.
//
// - talk: a fast spoken answer on HiveBot's own talk model (no planner), the first sentence spoken as soon as it is
//   written. agent: the chat agent. auto: HiveMind chooses. Both save in the same chat and see the same history.
// - The work goes on when the robot loses Wi-Fi: the turn runs on the server; GET …/:id/live joins again; POST …/:id/stop
//   stops it; a message sent while it works waits its turn; the same messageId twice runs once.
// - C5: a locked chat only talks. The agent sees every HiveBot chat as a LOCKED HiveMind chat, so hidden memory, hidden
//   files, locked skills, hidden workflows and his unlocked chats never exist for it, also in unlock mode. No vault.
//   Local models only, unless the owner allowed cloud models for HiveBot chats. Locking HiveBot halfway: the work goes
//   on, but nothing more is sent (shown or spoken) until he unlocks; tools that read his chats check the lock each call.
import { noteTalk, withGpuClass } from './gpuPriority.js';
import type { ChatEvent, ChatTurnMessage, HiveBotEvent, HiveBotStoredMessage } from '@hivemind/shared';
import { RESTART_STOP } from '@hivemind/shared';
import { chatAgentTurn, historyTokens, smallAsk, summarizeHistory, type AgentTool, type ChatAgentDeps } from '../agent/chatAgent.js';
import { defaultChatDeps } from '../agent/chatAgentDeps.js';
import { hivebotChatReadTools, modelIsLocal } from '../agent/crossChatTools.js';
import { vaultTools } from '../agent/vaultTools.js';
import { asksUser } from '../agent/wishes.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { logError } from '../errors.js';
import type { ChatMessage } from '../providers/types.js';
import {
  addUserMessage,
  agentChatOf,
  agentHistoryOf,
  asTurnMessage,
  byMessageId,
  finishAnswer,
  historyRows,
  setSummary,
  startAnswer,
  storedMessages,
  summaryOf,
  type SentAlong,
} from './hivebotChatStore.js';
import type { HiveBotChat } from './hivebotChats.js';
import { robotLocked } from './hivebotChats.js';
import { firstSentences, shortEnough, Speaker, speakable } from './hivebotSpeak.js';
import { beginWork } from './workTracker.js';

// ---- settings ----

const cloudKey = (ownerId: string) => `hivebotChatsCloud:${ownerId}`;
/** Settings → HiveBot chats: may they use cloud models? Off by default (nothing leaves the house). */
export const cloudAllowed = (ownerId: string) => getSetting(cloudKey(ownerId)) === '1';
export const setCloudAllowed = (ownerId: string, on: boolean) => setSetting(cloudKey(ownerId), on ? '1' : '0');

// ---- who asks ----

export interface HiveBotCaller {
  ownerId: string;
  /** A robot token's robot: its heartbeat decides whether it is unlocked, asked again during the turn. */
  robotId?: string;
  /** The request said locked / guest (can only make it stricter). */
  locked: boolean;
}

/** HiveBot is unlocked for this caller right now (a robot: a fresh heartbeat that says so). */
export const callerUnlocked = (c: HiveBotCaller) => !c.locked && !robotLocked(c.robotId);

// ---- deps (tests swap them) ----

let depsFactory: () => ChatAgentDeps = defaultChatDeps;
let isLocal: (ownerId: string, modelId: string) => Promise<boolean> = modelIsLocal;
export function setHiveBotDeps(f?: () => ChatAgentDeps, local?: (ownerId: string, modelId: string) => Promise<boolean>) {
  depsFactory = f ?? defaultChatDeps;
  isLocal = local ?? modelIsLocal;
}

/** Tools a HiveBot chat never gets: the vault (only the owner's own screen) and the own chat's HiveBot readers. */
const NEVER = new Set([...vaultTools({ userId: '', chatId: '' }).map((t) => t.def.function.name), 'search_hivebot_chats', 'read_hivebot_chat', 'search_my_chats', 'read_my_chat']);

const CLOUD_OFF = (model: string) =>
  `HiveBot chats use local models only, and ${model} is not a local model. Pick a local model in Settings → Chat, or allow cloud models for HiveBot chats in Settings.`;

/** Only local models, unless the owner allowed cloud models for HiveBot chats. Never a silent switch to the cloud. */
function localOnly(base: ChatAgentDeps['stream'], ownerId: string): ChatAgentDeps['stream'] {
  return async function* (owner, modelId, req, signal) {
    if (!cloudAllowed(ownerId) && !(await isLocal(owner, modelId))) throw new Error(CLOUD_OFF(modelId));
    yield* base(owner, modelId, req, signal);
  };
}

const nameOf = (c: string | undefined) => (c ? c.charAt(0).toUpperCase() + c.slice(1) : 'HiveBot');

/** HiveBot's own talk workflow for this character (hivebot-talk-<name>, never a hidden one): its prompt and its model. */
export function talkWorkflow(ownerId: string, character: string | undefined): { system?: string; model?: string } {
  if (!character) return {};
  const row = db.prepare('SELECT graph FROM canvases WHERE owner_id = ? AND id = ? AND hidden = 0').get(ownerId, `hivebot-talk-${character}`) as { graph: string } | undefined;
  if (!row) return {};
  try {
    const g = JSON.parse(row.graph) as { nodes?: { type?: string; config?: { system?: string; model?: { providerId?: string; model?: string } } }[] };
    const llm = (g.nodes ?? []).find((n) => n.type === 'llm' && (n.config?.system || n.config?.model));
    const m = llm?.config?.model;
    return { ...(llm?.config?.system && { system: llm.config.system }), ...(m?.providerId && m.model && { model: `${m.providerId}/${m.model}` }) };
  } catch {
    return {};
  }
}

const personaOf = (ownerId: string, character: string | undefined) =>
  talkWorkflow(ownerId, character).system ?? `You are ${nameOf(character)}, one of the owner's HiveBot characters. Stay in character.`;

/** What the agent gets as a note: who speaks, and that the chat keeps the full answer. */
const characterNote = (ownerId: string, character: string | undefined) =>
  `${personaOf(ownerId, character)}\nThis is a HiveBot chat: the user talks to you on the robot, the app or the HiveBot page, often by voice. Answer as ${nameOf(character)}, in your own voice. The chat keeps your full answer (files, code, pictures, links); a short spoken version is made from it.`;

// ---- live turns ----

interface LiveTurn {
  ownerId: string;
  chatId: string;
  rowId: number;
  messageId?: string;
  lock: 'locked' | 'unlocked';
  caller: HiveBotCaller;
  events: HiveBotEvent[];
  subs: Set<(e: HiveBotEvent | null) => void>;
  controller: AbortController;
  done: Promise<void>;
  /** HiveBot was locked during an unlocked chat's turn: nothing more is sent. */
  hidden: boolean;
}
const live = new Map<string, LiveTurn>();
const queued = new Map<string, number>();
/** At most this many messages wait behind a running answer of one chat. */
const QUEUE_MAX = 5;

export const hivebotTurnRunning = (chatId: string) => live.has(chatId);
export const runningRows = () => new Set([...live.values()].map((t) => t.rowId));

/** Stop the running answer of a chat (it is saved as stopped). */
export function stopHiveBotTurn(chatId: string): boolean {
  const t = live.get(chatId);
  if (!t) return false;
  t.controller.abort('Stopped by the user');
  return true;
}

/** Every running HiveBot answer stops (HiveMind is stopping); they are saved as stopped by the restart. */
export async function stopAllHiveBotTurns(ms = 4000) {
  const all = [...live.values()];
  for (const t of all) t.controller.abort(RESTART_STOP);
  await Promise.race([Promise.allSettled(all.map((t) => t.done)), new Promise((r) => setTimeout(r, ms).unref())]);
}

/**
 * Follow the running answer of a chat: what it sent so far, then live, then null at the end. Undefined = nothing runs
 * (or it is hidden: an unlocked chat while HiveBot is locked). The caller must be allowed to see the chat.
 */
export function followHiveBotTurn(chatId: string, caller: HiveBotCaller, on: (e: HiveBotEvent | null) => void): (() => void) | undefined {
  const t = live.get(chatId);
  if (!t || t.ownerId !== caller.ownerId) return undefined;
  if (t.lock === 'unlocked' && (t.hidden || !callerUnlocked(caller))) return undefined;
  for (const e of t.events) on(e);
  t.subs.add(on);
  return () => t.subs.delete(on);
}

// ---- one message ----

export interface MessageInput {
  caller: HiveBotCaller;
  chat: HiveBotChat;
  isNew: boolean;
  text: string;
  character?: string;
  mode: 'talk' | 'agent' | 'auto';
  messageId?: string;
  /** R187: pictures, chat files and 3D marks sent with the message (already checked by the route). */
  along?: SentAlong;
  /** Events for this request's stream. */
  send: (e: HiveBotEvent) => void;
}

const hasAlong = (a: SentAlong | undefined) => !!(a && (a.images?.length || a.files?.length || a.marks));

/** The text is a button of the last answer ("Yes, …", "Run …"): it goes to the agent that asked, however short it is. */
export function pressedButton(chatId: string, text: string): boolean {
  const last = storedMessages(chatId, 3).filter((x) => x.role === 'assistant' && x.status !== 'running').pop();
  const buttons = [...(last?.meta?.buttons ?? []), ...(last?.events ?? []).flatMap((e) => (e.type === 'ask' ? e.buttons : []))];
  return buttons.includes(text.trim());
}

/**
 * Runs one message in a HiveBot chat; resolves when its answer is saved. A retry of a messageId already seen sends
 * what it got then (repeat: done) or follows the running answer (repeat: running). A message while an answer runs waits.
 */
export async function hivebotMessage(m: MessageInput): Promise<void> {
  const { chat } = m;
  const lock = chat.lock;
  // A locked chat only talks; auto = talk for a small question, the agent for work.
  // Something sent along (a picture, a file, 3D marks) is work for the agent: the talk model can't see it.
  const mode: 'talk' | 'agent' = lock === 'locked' ? 'talk' : m.mode === 'auto' ? (smallAsk(m.text) && !pressedButton(chat.id, m.text) && !hasAlong(m.along) ? 'talk' : 'agent') : m.mode;
  const head = { type: 'chat', chatId: chat.id, title: chat.title, isNew: m.isNew, lock, mode } as const;
  if (m.messageId) {
    const seen = byMessageId(chat.id, m.messageId);
    if (seen) {
      const t = live.get(chat.id);
      if (t && t.messageId === m.messageId) {
        m.send({ ...head, repeat: 'running' });
        await new Promise<void>((resolve) => {
          const off = followHiveBotTurn(chat.id, m.caller, (e) => (e ? m.send(e) : resolve()));
          if (!off) resolve();
        });
        return;
      }
      m.send({ ...head, repeat: 'done' });
      if (seen.answer) m.send({ type: 'done', message: asTurnMessage(seen.answer) });
      return;
    }
  }
  m.send(head);
  // Waits behind a running answer of this chat (the queue), in order.
  let position = 0;
  while (live.has(chat.id)) {
    if (!position) {
      if ((queued.get(chat.id) ?? 0) >= QUEUE_MAX) {
        m.send({ type: 'error', message: `${QUEUE_MAX} messages already wait for this chat. Wait until the answer is done.` });
        return;
      }
      position = (queued.get(chat.id) ?? 0) + 1;
      queued.set(chat.id, position);
      m.send({ type: 'queued', position });
    }
    await live.get(chat.id)!.done.catch(() => {});
  }
  if (position) queued.set(chat.id, Math.max(0, (queued.get(chat.id) ?? 1) - 1));
  await runTurn({ ...m, mode, lock });
}

async function runTurn(m: MessageInput & { mode: 'talk' | 'agent'; lock: 'locked' | 'unlocked' }) {
  const { chat, caller } = m;
  const ownerId = caller.ownerId;
  const character = m.character || chat.character;
  const userRow = addUserMessage(ownerId, chat.id, m.text, m.messageId, m.lock === 'unlocked' ? m.along : undefined);
  const userStored = storedMessages(chat.id, 1).find((x) => x.id === userRow) ?? ({ id: userRow, role: 'user', text: m.text, createdAt: Date.now() } as HiveBotStoredMessage);
  const userMsg = asTurnMessage(userStored);
  const rowId = startAnswer(chat.id, character, m.messageId);
  const controller = new AbortController();
  let markDone = () => {};
  const done = new Promise<void>((r) => (markDone = r));
  const t: LiveTurn = { ownerId, chatId: chat.id, rowId, ...(m.messageId && { messageId: m.messageId }), lock: m.lock, caller, events: [], subs: new Set(), controller, done, hidden: false };
  live.set(chat.id, t);
  const endWork = beginWork('hivebot');
  let closed = false;
  const visible = () => !(t.lock === 'unlocked' && (t.hidden || !callerUnlocked(caller)));
  const send = (e: HiveBotEvent) => {
    if (t.lock === 'unlocked' && !t.hidden && !callerUnlocked(caller)) t.hidden = true;
    if (!visible()) return;
    const last = t.events[t.events.length - 1];
    if ((e.type === 'token' || e.type === 'thinking') && last?.type === e.type) last.text += e.text;
    else t.events.push(e.type === 'token' || e.type === 'thinking' ? { ...e } : e);
    if (!closed) m.send(e);
    for (const s of t.subs) s(e);
  };
  // Locked halfway: checked every few seconds too, so nothing is spoken or shown after the lock.
  const watch = t.lock === 'unlocked' ? setInterval(() => !t.hidden && !callerUnlocked(caller) && (t.hidden = true), 3000) : undefined;
  watch?.unref?.();
  const speaker = new Speaker(character, send);
  const events: ChatEvent[] = [];
  const keep = (e: ChatEvent) => {
    const prev = events[events.length - 1];
    if ((e.type === 'token' || e.type === 'thinking') && prev?.type === e.type) prev.text += e.text;
    else events.push(e.type === 'token' || e.type === 'thinking' ? { ...e } : e);
  };
  send({ type: 'user', message: userMsg });
  let text = '';
  let meta: HiveBotStoredMessage['meta'] = { mode: m.mode };
  let status: 'done' | 'stopped' | 'error' = 'done';
  const deps = wrapDeps(depsFactory(), { ownerId, chat, character, caller });
  try {
    if (m.mode === 'talk') ({ text, meta } = await withGpuClass('conversation', () => (noteTalk(chat.id, `your talk with ${nameOf(character)}`), talkTurn({ deps, ownerId, chat, character, text: m.text, before: userRow, signal: controller.signal, send, keep, speaker })), `your talk with ${nameOf(character)}`));
    else ({ text, meta } = await withGpuClass('background', () => agentTurn({ deps, ownerId, chat, character, userMsg, before: userRow, signal: controller.signal, send, keep, speaker })));
    if (meta?.error) status = controller.signal.aborted ? 'stopped' : 'error';
  } catch (e) {
    status = controller.signal.aborted ? 'stopped' : 'error';
    const msg = controller.signal.aborted ? String(controller.signal.reason ?? 'Stopped') : (e as Error).message;
    meta = { ...meta, error: msg };
    const ev: ChatEvent = { type: 'error', message: msg };
    keep(ev);
    send(ev);
    if (!controller.signal.aborted) speaker.say('error', firstSentences(msg, 1));
    // Never the chat's text in the log.
    if (!controller.signal.aborted) logError({ source: 'server', message: `HiveBot chat turn failed: ${(e as Error).message.slice(0, 200)}`, userId: ownerId });
  } finally {
    if (watch) clearInterval(watch);
    endWork();
  }
  try {
    meta = { ...meta, mode: m.mode, ...(speaker.said.length && { spoken: speaker.said.join(' ') }) };
    finishAnswer(ownerId, rowId, { text, events, meta, status, character });
    const saved = storedMessages(chat.id, 3).find((x) => x.id === rowId);
    if (saved) send({ type: 'done', message: asTurnMessage(saved) });
  } catch (e) {
    logError({ source: 'server', message: `HiveBot chat: saving the answer failed: ${(e as Error).message.slice(0, 200)}`, userId: ownerId });
  } finally {
    closed = true;
    if (live.get(chat.id) === t) live.delete(chat.id);
    for (const s of t.subs) s(null);
    markDone();
  }
}

function wrapDeps(base: ChatAgentDeps, o: { ownerId: string; chat: HiveBotChat; character?: string; caller: HiveBotCaller }): ChatAgentDeps {
  return {
    ...base,
    stream: localOnly(base.stream, o.ownerId),
    // The agent's own planner / helpers may pick a cloud model by themselves: the stream refuses it (never silently).
    tools: base.tools
      ? (x) => [
          ...base.tools!({ ...x, hivebotUnlocked: () => o.chat.lock === 'unlocked' && callerUnlocked(o.caller) }).filter((t: AgentTool) => !NEVER.has(t.def.function.name)),
          ...(o.chat.lock === 'unlocked' ? hivebotChatReadTools({ ownerId: o.ownerId, chatId: o.chat.id, unlocked: () => callerUnlocked(o.caller) }) : []),
        ]
      : undefined,
    context: async (ownerId, chat, attachments) => {
      const c = base.context ? await base.context(ownerId, chat, attachments) : { skills: [], notes: [] };
      return { ...c, notes: [...c.notes, { kind: 'character', name: nameOf(o.character), text: characterNote(o.ownerId, o.character) }] };
    },
  };
}

interface TurnArgs {
  deps: ChatAgentDeps;
  ownerId: string;
  chat: HiveBotChat;
  character?: string;
  before: number;
  signal: AbortSignal;
  send: (e: HiveBotEvent) => void;
  keep: (e: ChatEvent) => void;
  speaker: Speaker;
}

/** The model a talk answer uses: the talk workflow's own model, else the fast desk model of Settings → Chat. */
const talkModel = async (deps: ChatAgentDeps, ownerId: string, character: string | undefined) => talkWorkflow(ownerId, character).model ?? (await deps.settings(ownerId)).planner.locked;

/** talk: HiveBot's own talk model straight away (no planner), each sentence spoken as soon as it is written. */
async function talkTurn(a: TurnArgs & { text: string }): Promise<{ text: string; meta: HiveBotStoredMessage['meta'] }> {
  const model = await talkModel(a.deps, a.ownerId, a.character);
  if (!model) throw new Error('No talk model is set (Settings → Chat → planner model).');
  const history = historyRows(a.chat.id, a.before)
    .slice(-20)
    .filter((m) => m.text.trim())
    .map((m): ChatMessage => ({ role: m.role, content: m.text.slice(0, 4000) }));
  const s = summaryOf(a.chat.id);
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: `${personaOf(a.ownerId, a.character)}\nYou are speaking out loud: answer in 1 to 3 short spoken sentences, plain words, no lists, code, tables, links or markdown.${s ? `\nEarlier in this talk (summary): ${s.text.slice(0, 4000)}` : ''}`,
    },
    ...history,
    { role: 'user', content: a.text },
  ];
  const ev: ChatEvent = { type: 'model', model } as ChatEvent;
  a.keep(ev);
  a.send(ev);
  let text = '';
  const started = Date.now();
  for await (const c of a.deps.stream(a.ownerId, model, { model, messages, think: false, maxTokens: 400 }, a.signal)) {
    if (c.type !== 'token') continue;
    text += c.text;
    const tok: ChatEvent = { type: 'token', text: c.text };
    a.keep(tok);
    a.send(tok);
    a.speaker.stream(c.text, 'answer');
  }
  a.speaker.flush(asksUser(text) ? 'ask' : 'answer');
  return { text: text.trim(), meta: { model, stats: { model, outputTokens: 0, seconds: Math.round((Date.now() - started) / 100) / 10 } } };
}

/** Long chats are summarised for the model (C4); the messages stay. Over ~24k tokens: all but the last 20 messages. */
async function compactIfLong(a: TurnArgs, model: string) {
  const rows = historyRows(a.chat.id, a.before);
  const history = agentHistoryOf(a.chat.id, a.before);
  if (historyTokens(history) < 24_000 || rows.length <= 24) return;
  const older = history.slice(0, history.length - 20);
  const upTo = rows[rows.length - 21]?.id;
  if (!upTo) return;
  const text = await summarizeHistory(a.deps, a.ownerId, model, older, a.signal).catch(() => '');
  if (text.trim()) setSummary(a.chat.id, { text: text.trim(), upTo });
}

/** agent: the chat agent, with a quick model-written "on it", progress at most every 30 s, and a short spoken result. */
async function agentTurn(a: TurnArgs & { userMsg: ChatTurnMessage }): Promise<{ text: string; meta: HiveBotStoredMessage['meta'] }> {
  const fast = await talkModel(a.deps, a.ownerId, a.character);
  if (fast) await compactIfLong(a, fast);
  // The first spoken word within ~2 s: the talk model says it is on it, while the agent plans (unless the agent is first).
  if (fast)
    void spokenLine(a, fast, `The user asked: «${a.userMsg.text.slice(0, 500)}». This takes a little while. Say in one short sentence, in your own voice, that you are on it. Only that sentence.`)
      .then((line) => line && a.speaker.ack(line))
      .catch(() => {});
  const history = agentHistoryOf(a.chat.id, a.before);
  let done: ChatTurnMessage | undefined;
  for await (const ev of chatAgentTurn({ ownerId: a.ownerId, chat: agentChatOf(a.chat), history, message: a.userMsg, attachments: [], signal: a.signal }, a.deps)) {
    if (ev.type === 'done') {
      done = ev.message;
      continue;
    }
    a.keep(ev);
    a.send(ev);
    if (ev.type === 'say') ev.of === 'plan' ? a.speaker.ack(ev.text) || a.speaker.progress(ev.text) : a.speaker.progress(ev.text);
    else if (ev.type === 'error' && !a.signal.aborted) a.speaker.say('error', firstSentences(ev.message, 1));
  }
  const text = done?.text ?? '';
  const kind = asksUser(text) || done?.meta?.buttons?.length ? 'ask' : 'answer';
  if (text.trim() && !a.signal.aborted) {
    const line = shortEnough(text)
      ? speakable(text)
      : fast
        ? await spokenLine(
            a,
            fast,
            `Here is your full answer, which the chat keeps:\n\n${text.slice(0, 6000)}\n\nSay the gist of it out loud in 1 to 3 short sentences, in your own voice. No code, tables, links, file paths or lists.${kind === 'ask' ? ' Keep the question you asked.' : ' If it holds files, code, pictures or a page, say they are in the chat.'}`,
          ).catch(() => '')
        : '';
    a.speaker.say(kind, line || firstSentences(text, 2));
  }
  return { text, meta: { ...(done?.meta ?? {}) } as HiveBotStoredMessage['meta'] };
}

/** One short line written by the talk model (the character's own words), spoken text only. */
async function spokenLine(a: TurnArgs, model: string, ask: string): Promise<string> {
  let out = '';
  const messages: ChatMessage[] = [
    { role: 'system', content: `${personaOf(a.ownerId, a.character)}\nYou are speaking out loud: plain words only.` },
    { role: 'user', content: ask },
  ];
  // R188b: a spoken line is conversation (first on the GPU), also inside a long background agent turn.
  await withGpuClass('conversation', async () => {
    for await (const c of a.deps.stream(a.ownerId, model, { model, messages, think: false, maxTokens: 160 }, a.signal)) if (c.type === 'token') out += c.text;
  });
  return speakable(out);
}

/** C4: one spoken sentence about where an opened chat stopped, written by the talk model. Empty when it cannot. */
export async function whereItStopped(ownerId: string, chat: HiveBotChat, character: string | undefined, signal: AbortSignal): Promise<string> {
  const deps = wrapDeps(depsFactory(), { ownerId, chat, character, caller: { ownerId, locked: true } });
  const model = await talkModel(deps, ownerId, character);
  const rows = storedMessages(chat.id, 8);
  if (!model || !rows.length) return '';
  const talk = rows.map((r) => `${r.role === 'user' ? 'USER' : 'YOU'}${r.status === 'stopped' ? ' (stopped before it was done)' : ''}: ${r.text.slice(0, 600)}`).join('\n');
  return spokenLine(
    { deps, ownerId, chat, character, before: 0, signal, send: () => {}, keep: () => {}, speaker: new Speaker(character, () => {}) },
    model,
    `This talk is opened again. Its last messages:\n${talk}\n\nSay in one short sentence, in your own voice, where you stopped.`,
  ).catch(() => '');
}
