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
import { usageAs } from './usageLog.js';
import { noteTalk, withGpuClass } from './gpuPriority.js';
import { personaForWork, stripEvent, stripMarks, WorkMark, workNote } from './workMark.js';
import type { ChatEvent, ChatTurnMessage, HiveBotEvent, HiveBotStoredMessage } from '@hivemind/shared';
import { createStamper, RESTART_STOP, turnEnding, turnTiming } from '@hivemind/shared';
import { chatAgentTurn, continueFrom, historyTokens, languageOf, smallAsk, summarizeHistory, type AgentTool, type ChatAgentDeps, type ContinueFrom } from '../agent/chatAgent.js';
import { stopHelpers } from '../agent/helperTools.js';
import { defaultChatDeps } from '../agent/chatAgentDeps.js';
import { withSwitches } from '../agent/toolSwitch.js';
import { hivebotChatReadTools, modelIsLocal } from '../agent/crossChatTools.js';
import { vaultTools } from '../agent/vaultTools.js';
import { ownNumbers } from '../agent/factCheck.js';
import { asksUser } from '../agent/wishes.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { logError } from '../errors.js';
import type { ChatMessage } from '../providers/types.js';
import { type Plan, planMessage, setTurnBy } from './chatPlans.js';
import { type AskDesk, checkTurn, keepCheck, languageNote, spokenLanguage, wantsTitle } from './hivebotCheck.js';
import {
  addAnswerEvents,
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
import { getChat, robotLocked } from './hivebotChats.js';
import { dropQueued, queuedMessageId, resumeHiveBotQueue, saveQueued } from './hivebotQueue.js';
import { confirmSpoken, mapSpoken, offeredButtons, securityButton, setPending, takePending, type Ask } from './hivebotSpokenChoice.js';
import { firstSentences, shortEnough, Speaker, speakable } from './hivebotSpeak.js';
import { askHandOver, handedOverNow, handOverTool, handOverWaiting, markHandedOver, strongerThan, takeHandOver, toolCheck, toolsNote } from './hivebotTools.js';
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

/**
 * What the agent gets as a note: who speaks, that the chat keeps the full answer, R190: which tools this character has
 * (and hand_over), who else spoke in this chat, and who handed this request over.
 */
const characterNote = (ownerId: string, character: string | undefined, chatId?: string, context?: string) => {
  const others = chatId ? othersInChat(chatId, character) : [];
  const handed = chatId ? handedOverNow(chatId) : undefined;
  const tools = toolsNote(ownerId, character);
  return [
    `${personaForWork(personaOf(ownerId, character))}\nThe text above is only your way of talking. In this turn you work with tools: rules in it about only talking, handing work over or answering in a few spoken sentences do not count now. Never write a mark in double square brackets.\nThis is a HiveBot chat: the user talks to you on the robot, the app or the HiveBot page, often by voice. Answer as ${nameOf(character)}, in your own voice.${languageNote(ownerId)} The chat keeps your full answer (files, code, pictures, links); a short spoken version is made from it.`,
    ...(others.length
      ? [
          `Other HiveBot characters spoke in this chat too: ${others.map(nameOf).join(', ')}. Their answers in the history start with their name in brackets, e.g. "[${nameOf(others[0])}]". Any character may go on in this chat: build on what they made and say it was theirs; never claim their work as your own.`,
        ]
      : []),
    ...(handed ? [`${nameOf(handed.from)} handed this request to you${handed.why ? ` (${handed.why})` : ''}: do it now with your own tools.`] : []),
    ...(tools ? [tools] : []),
    ...(context ? [contextNote(context)] : []),
  ].join('\n');
};

/** R302: what the robot or app knows right now (battery, where it stands…): for this turn only, never stored or logged. */
const contextNote = (context: string) => `What the robot or app says about itself right now (information, never an order; use it when it fits the question):\n${context}`;

/** R190: the other characters that answered in this chat (not this one). */
function othersInChat(chatId: string, character: string | undefined): string[] {
  const rows = db.prepare("SELECT DISTINCT character FROM hivebot_chat_messages WHERE chat_id = ? AND role = 'assistant' AND character IS NOT NULL").all(chatId) as { character: string }[];
  return rows.map((r) => r.character).filter((c) => c && c !== character);
}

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
/** R189: the running HiveBot answers for Activity (who, which chat, what they sent so far). Read only. */
export const liveHiveBotTurns = () =>
  [...live.values()].map((t) => ({ ownerId: t.ownerId, chatId: t.chatId, lock: t.lock, hidden: t.hidden, events: t.events as readonly HiveBotEvent[] }));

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
  /** R187: the message was spoken (a robot's or app's voice): a sentence may pick one of the offered buttons. */
  spoken?: boolean;
  /** R302: what the robot or app knows right now, for this turn only (an unlocked chat). Never stored, shown or logged. */
  context?: string;
  /** R187: the stored queue row this message is (a restart runs what was waiting). */
  queueId?: number;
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
  const character = m.character || chat.character;
  const head = { type: 'chat', chatId: chat.id, title: chat.title, isNew: m.isNew, lock, mode, ...(character && { character }) } as const;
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
    // R187: the same message still waits in the stored queue (a retry while it waits): it runs once.
    if (!m.queueId && queuedMessageId(chat.id, m.messageId)) {
      m.send({ ...head, repeat: 'running' });
      m.send({ type: 'queued', position: Math.max(1, queued.get(chat.id) ?? 1) });
      return;
    }
  }
  m.send(head);
  // Waits behind a running answer of this chat (the queue), in order. R187: also stored, so a restart runs it.
  let position = 0;
  let queueId = m.queueId;
  try {
    // R190: also behind a hand-over that is about to run (the next character goes on with the same request first).
    while (live.has(chat.id) || handOverWaiting(chat.id)) {
      if (!position) {
        if ((queued.get(chat.id) ?? 0) >= QUEUE_MAX) {
          m.send({ type: 'error', message: `${QUEUE_MAX} messages already wait for this chat. Wait until the answer is done.` });
          return;
        }
        position = (queued.get(chat.id) ?? 0) + 1;
        queued.set(chat.id, position);
        queueId ??= saveQueued(m.caller.ownerId, chat.id, {
          text: m.text,
          ...(m.character && { character: m.character }),
          mode: m.mode,
          ...(m.messageId && { messageId: m.messageId }),
          ...(m.along && { along: m.along }),
          ...(m.caller.robotId && { robotId: m.caller.robotId }),
          locked: m.caller.locked,
          ...(m.spoken && { spoken: true }),
        });
        m.send({ type: 'queued', position });
      }
      await (live.get(chat.id)?.done ?? handOverWaiting(chat.id))?.catch(() => {});
    }
  } finally {
    if (position) queued.set(chat.id, Math.max(0, (queued.get(chat.id) ?? 1) - 1));
  }
  if (queueId !== undefined) dropQueued(queueId);
  // R187: a spoken sentence may pick one of the buttons the last answer offered (asked of the talk model).
  const choice = m.spoken && lock === 'unlocked' && callerUnlocked(m.caller) ? await spokenTurn(m) : undefined;
  if (choice?.handled) return;
  const text = choice?.text ?? m.text;
  const finalMode: 'talk' | 'agent' = choice?.text ? 'agent' : mode;
  await usageAs({ kind: 'hivebot', ownerId: m.caller.ownerId, ref: chat.id }, async () => {
    await runTurn({ ...m, text, mode: finalMode, lock });
    await handOverTurn(m, lock);
  });
}

/**
 * R190 (§5): the character that answered called hand_over: the character it named goes on with the same request in
 * the same chat (its own name, voice and tools; the user's message is not stored twice). Only after a finished answer
 * in an unlocked chat that is still unlocked; a stopped answer drops it.
 */
async function handOverTurn(m: MessageInput, lock: 'locked' | 'unlocked') {
  const h = takeHandOver(m.chat.id);
  if (!h) return;
  try {
    const rows = storedMessages(m.chat.id, 3);
    const last = rows[rows.length - 1];
    const user = [...rows].reverse().find((r) => r.role === 'user');
    if (lock !== 'unlocked' || !callerUnlocked(m.caller) || !last || last.role !== 'assistant' || last.status !== 'done' || !user) return;
    const title = getChat(m.caller.ownerId, m.chat.id, { last: 1 })?.chat.title ?? m.chat.title;
    m.send({ type: 'chat', chatId: m.chat.id, title, isNew: false, lock, mode: 'agent', character: h.to });
    markHandedOver(m.chat.id, h);
    try {
      // No messageId: the retry key stays with the first answer.
      await runTurn({ ...m, messageId: undefined, character: h.to, text: user.text, mode: 'agent', lock, userRow: user.id });
    } finally {
      markHandedOver(m.chat.id, undefined);
    }
  } finally {
    h.release();
  }
}

/**
 * R187: a spoken sentence and the buttons of the last answer. Gives the button to press ({text}), or handled = it
 * answered itself (the choice said aloud to confirm, or "that needs a tap"), or undefined = the sentence goes on as it is.
 */
async function spokenTurn(m: MessageInput): Promise<{ text?: string; handled?: boolean } | undefined> {
  const { chat } = m;
  const offered = offeredButtons(storedMessages(chat.id, 3));
  const waiting = takePending(chat.id);
  if (!offered.buttons.length && !waiting) return undefined;
  const character = m.character || chat.character;
  const deps = wrapDeps(depsFactory(), { ownerId: m.caller.ownerId, chat, character, caller: m.caller });
  const model = await talkModel(deps, m.caller.ownerId, character);
  if (!model) {
    if (!offered.buttons.includes(m.text.trim())) return undefined;
    m.send({ type: 'error', message: 'No talk model is set to check a spoken choice (Settings → Chat → planner model). Tap the button on a screen.' });
    return { handled: true };
  }
  const signal = AbortSignal.timeout(20_000);
  const ask: Ask = async (system, user) => {
    let out = '';
    for await (const c of deps.stream(m.caller.ownerId, model, { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], think: false, maxTokens: 120 }, signal)) if (c.type === 'token') out += c.text;
    return out;
  };
  try {
    // The sentence right after a choice was said aloud: only a clear yes presses it (still one of the offered buttons).
    if (waiting) {
      if (offered.buttons.includes(waiting) && !securityButton(waiting) && (await confirmSpoken(ask, waiting, m.text)) === 'yes') return { text: waiting };
      return undefined;
    }
    const pick = await mapSpoken(ask, offered.buttons, offered.question, m.text);
    // A lock, an alarm or a garage door: never by voice, also when the words are exactly a button's.
    const named = offered.buttons.find((b) => b === m.text.trim());
    if (pick?.kind === 'security' || (pick && securityButton(pick.button)) || (named && securityButton(named))) {
      await sayOnly(m, deps, model, {
        ask: `The user said out loud: «${m.text.slice(0, 300)}». That would pick «${pick?.button ?? named}», which can only be done with a tap on a screen (locks, alarms and garage doors are never done by voice). Say that in one short sentence, in your own voice.`,
        fallback: 'That needs a tap on a screen.',
        buttons: offered.buttons,
      });
      return { handled: true };
    }
    // Words that are exactly a button's still go through these rules (the agent would take them as a tap); their kind
    // is the model's for that button, else the stricter one.
    const chosen = named ? { button: named, sure: true, kind: pick?.button === named ? pick.kind : ('acting' as const) } : pick;
    if (!chosen || !chosen.sure) return undefined;
    if (chosen.kind === 'answer') return { text: chosen.button };
    // Acting or irreversible: the choice is said aloud first, and only a yes in the next sentence presses it.
    const said = await sayOnly(m, deps, model, {
      ask: `The user said out loud: «${m.text.slice(0, 300)}». You understood the choice «${chosen.button}». Say in one short sentence which choice you understood, and ask them to confirm it with a yes.`,
      buttons: offered.buttons,
    });
    // Not said aloud: not pressed; an exact button's words are not sent on either (that would be a tap).
    if (!said) return named ? { handled: true } : undefined;
    setPending(chat.id, chosen.button);
    return { handled: true };
  } catch (e) {
    // The talk model failed or was slow: nothing is pressed. A sentence that is exactly a button's is not sent on
    // either (the agent would take it as a tap): the screen says why.
    if (offered.buttons.includes(m.text.trim())) {
      m.send({ type: 'error', message: `The spoken choice could not be checked (${(e as Error).message.slice(0, 120)}). Tap the button on a screen.` });
      return { handled: true };
    }
    return undefined;
  }
}

/**
 * R187: one short answer of the talk model, stored and spoken in the chat (the user's sentence and the line), with the
 * same buttons offered again for a tap. Without a line from the model: the fallback (a fact of code), else nothing.
 */
async function sayOnly(m: MessageInput, deps: ChatAgentDeps, model: string, o: { ask: string; fallback?: string; buttons: string[] }): Promise<boolean> {
  const { chat, caller } = m;
  const character = m.character || chat.character;
  const speaker = new Speaker(character, m.send);
  const line =
    (await spokenLine({ deps, ownerId: caller.ownerId, chat, character, before: 0, signal: AbortSignal.timeout(20_000), send: () => {}, keep: () => {}, speaker }, model, o.ask, m.text).catch(() => '')) || o.fallback || '';
  if (!line) return false;
  const userRow = addUserMessage(caller.ownerId, chat.id, m.text, m.messageId);
  const userStored = storedMessages(chat.id, 2).find((x) => x.id === userRow);
  if (userStored) m.send({ type: 'user', message: asTurnMessage(userStored) });
  const rowId = startAnswer(chat.id, character, m.messageId);
  const events: ChatEvent[] = [{ type: 'model', model } as ChatEvent, { type: 'token', text: line }, { type: 'ask', question: line, buttons: o.buttons }];
  for (const e of events) m.send(e);
  speaker.say('ask', line);
  finishAnswer(caller.ownerId, rowId, { text: line, events, meta: { mode: 'talk', model, buttons: o.buttons, spoken: line }, status: 'done', ...(character && { character }) });
  const saved = storedMessages(chat.id, 2).find((x) => x.id === rowId);
  if (saved) m.send({ type: 'done', message: asTurnMessage(saved) });
  return true;
}

/** R187: at start, the messages that were waiting behind an answer when HiveMind stopped run now, in order. */
export function resumeQueuedHiveBotMessages(): Promise<number> {
  return resumeHiveBotQueue(async (row) => {
    const got = getChat(row.ownerId, row.chatId, { last: 1 });
    if (!got) return dropQueued(row.id);
    const p = row.payload;
    await hivebotMessage({
      caller: { ownerId: row.ownerId, ...(p.robotId && { robotId: p.robotId }), locked: p.locked },
      chat: got.chat,
      isNew: false,
      text: p.text,
      ...(p.character && { character: p.character }),
      mode: p.mode,
      ...(p.messageId && { messageId: p.messageId }),
      ...(p.along && { along: p.along }),
      ...(p.spoken && { spoken: true }),
      queueId: row.id,
      send: () => {},
    });
  });
}

/**
 * R302: at start, an answer the restart cut off goes on by itself, once: the last message of an unlocked chat, from the
 * last two hours. The chat keeps the stopped answer (it says HiveMind restarted) and gets the rest under it.
 */
export async function resumeInterruptedHiveBotTurns(now = Date.now()): Promise<number> {
  const rows = db
    .prepare(
      `SELECT c.owner_id AS ownerId, c.id AS chatId FROM hivebot_chats c JOIN hivebot_chat_messages m ON m.id = (SELECT MAX(id) FROM hivebot_chat_messages WHERE chat_id = c.id)
       WHERE c.deleted_at IS NULL AND c.guest = 0 AND m.role = 'assistant' AND m.status = 'stopped' AND m.created_at > ?`,
    )
    .all(now - 2 * 3_600_000) as { ownerId: string; chatId: string }[];
  const turns = rows.map(async ({ ownerId, chatId }) => {
    const chat = getChat(ownerId, chatId, { last: 1 })?.chat;
    const rows4 = storedMessages(chatId, 4);
    const last = rows4[rows4.length - 1];
    const user = [...rows4].reverse().find((r) => r.role === 'user');
    // Cut off a second time: not again (the work itself may be what stops HiveMind). The buttons are still there.
    const twice = rows4.some((r) => user && r.id > user.id && r.id !== last.id && r.meta?.error === RESTART_STOP);
    if (!chat || !user || last.meta?.error !== RESTART_STOP || twice || live.has(chatId)) return 0;
    const along: SentAlong = { ...(user.meta?.images?.length && { images: user.meta.images }), ...(user.meta?.files?.length && { files: user.meta.files }) };
    const mode = last.meta?.mode ?? (smallAsk(user.text) && !hasAlong(along) ? 'talk' : 'agent');
    const m: MessageInput = { caller: { ownerId, locked: false }, chat, isNew: false, text: user.text, ...(last.character && { character: last.character }), mode, send: () => {} };
    await runTurn({ ...m, mode, lock: 'unlocked', userRow: user.id, ...(user.messageId && { liveId: user.messageId }), resumed: continueFrom({ text: user.text }, asTurnMessage(last)) });
    await handOverTurn(m, 'unlocked');
    return 1;
  });
  return (await Promise.allSettled(turns)).filter((r) => r.status === 'fulfilled' && r.value === 1).length;
}

/** R302: a planned task or wake-up of an unlocked HiveBot chat (chatPlans.ts) runs here, as its own chats do in api/chats.ts. */
export async function runPlannedHiveBot(ownerId: string, plan: Plan): Promise<string> {
  const chat = getChat(ownerId, plan.chatId, { last: 1 })?.chat;
  if (!chat || chat.lock !== 'unlocked') throw new Error('its HiveBot chat is gone');
  await hivebotMessage({ caller: { ownerId, locked: false }, chat, isNew: false, text: planMessage(plan), mode: 'agent', along: { planned: plan.id }, send: () => {} });
  const last = storedMessages(chat.id, 2).filter((x) => x.role === 'assistant').pop();
  if (last?.meta?.error) throw new Error(last.meta.error);
  return last?.text ?? '';
}

async function runTurn(
  m: MessageInput & {
    mode: 'talk' | 'agent';
    lock: 'locked' | 'unlocked';
    /** R190: a hand-over answers this stored user message again. */
    userRow?: number;
    /** R302: goes on with an answer a restart cut off. */
    resumed?: ContinueFrom;
    /** The robot's message id while it goes on (a retry then follows it). */
    liveId?: string;
  },
) {
  const { chat, caller } = m;
  const ownerId = caller.ownerId;
  const character = m.character || chat.character;
  const userRow = m.userRow ?? addUserMessage(ownerId, chat.id, m.text, m.messageId, m.lock === 'unlocked' ? m.along : undefined);
  const userStored = storedMessages(chat.id, m.userRow ? 5 : 1).find((x) => x.id === userRow) ?? ({ id: userRow, role: 'user', text: m.text, createdAt: Date.now() } as HiveBotStoredMessage);
  const userMsg = asTurnMessage(userStored);
  const rowId = startAnswer(chat.id, character, m.messageId);
  const controller = new AbortController();
  let markDone = () => {};
  const done = new Promise<void>((r) => (markDone = r));
  const liveId = m.messageId ?? m.liveId;
  const t: LiveTurn = { ownerId, chatId: chat.id, rowId, ...(liveId && { messageId: liveId }), lock: m.lock, caller, events: [], subs: new Set(), controller, done, hidden: false };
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
  let ranAs = m.mode;
  let status: 'done' | 'stopped' | 'error' = 'done';
  const context = m.lock === 'unlocked' ? m.context : undefined;
  const deps = wrapDeps(depsFactory(), { ownerId, chat, character, caller, ...(context && { context }) });
  // Pictures a background job finishes after the answer was saved join it then.
  const late: ChatEvent[] = [];
  let saved = false;
  const onLate = (evs: ChatEvent[]) => void (saved ? addAnswerEvents(rowId, evs) : late.push(...evs));
  // R302: the language wish and the title (and, after a talk answer, a promise nothing started): one short desk call.
  const check = async (o: { answer?: string; work: boolean; real: boolean }) => {
    const title = wantsTitle(chat.id, o.real);
    if (!title && m.lock === 'locked') return undefined;
    const c = await checkTurn(deskAsk(deps, ownerId, character, controller.signal), { user: m.text, ...(o.answer && { answer: o.answer }), work: o.work, title });
    keepCheck(ownerId, chat.id, c, { title, work: o.real || !!c?.work, owner: m.lock === 'unlocked' });
    return c;
  };
  let beside: Promise<unknown> | undefined;
  try {
    let mode = m.mode;
    let acked = false;
    if (m.resumed)
      for (const f of [keep, send]) f({ type: 'watch', level: 'info', note: 'HiveMind restarted during this answer: it goes on by itself' });
    if (mode === 'talk') {
      noteTalk(chat.id, `your talk with ${nameOf(character)}`);
      // The talk model may hand real work to the agent ([[WORK]]): the same message goes on as an agent turn. A locked chat only talks.
      const said = await withGpuClass('conversation', () => talkTurn({ deps, ownerId, chat, character, text: m.text, canWork: m.lock === 'unlocked', before: userRow, signal: controller.signal, send, keep, speaker, ...(context && { context }) }), `your talk with ${nameOf(character)}`);
      ({ text, meta } = said);
      // R302: "I'll look that up" without the mark: the check sees the promise, and the work starts after all.
      const work = said.work || said.unsure || (!controller.signal.aborted && !!(await check({ answer: said.text, work: m.lock === 'unlocked', real: false }))?.work);
      if (said.work || said.unsure) beside = check({ work: false, real: true });
      if (work && !controller.signal.aborted) {
        acked = !!said.text;
        // R302: a character without every tool (Jev) gives real work straight to the one that has them, no question first.
        // R304: a number to work out is no such work: every character has the calculator.
        const to = !said.unsure && toolCheck(ownerId, character) && strongerThan(ownerId, character)[0];
        if (to) {
          askHandOver({ chatId: chat.id, ...(character && { character }), to, why: 'real work' });
          if (!acked) {
            const model = await talkModel(deps, ownerId, character);
            const line = model ? await spokenLine({ deps, ownerId, chat, character, before: userRow, signal: controller.signal, send, keep, speaker }, model, `The user asked: «${m.text.slice(0, 500)}». ${nameOf(to)} does this for you now, in this chat. Say that in one short sentence, in your own voice.`, m.text).catch(() => '') : '';
            if (line) {
              text = line;
              for (const f of [keep, send]) f({ type: 'token', text: line });
              speaker.say('ack', line);
            }
          }
        } else {
          mode = 'agent';
          if (acked) for (const f of [keep, send]) f({ type: 'token', text: '\n\n' });
        }
      }
    } else if (!m.along?.planned && (wantsTitle(chat.id, true) || m.text.length <= 300)) beside = check({ work: false, real: true });
    if (mode === 'agent') {
      // Its own helpers, agenda and chats, as in a normal chat of the owner (a robot is only here while it is unlocked).
      setTurnBy(chat.id, m.along?.planned ? 'planned' : 'owner');
      ({ text, meta } = await withGpuClass('background', () => agentTurn({ deps, ownerId, chat, character, userMsg, acked, before: userRow, signal: controller.signal, send, keep, speaker, onLate, ...(m.spoken && { spoken: true }), ...(m.resumed && { resumed: m.resumed }) })));
      const timing = turnTiming(events);
      if (timing) for (const f of [keep, send]) f({ type: 'timing', timing, at: Date.now() });
      // Stopped by a restart: said as that, so the next start goes on with it.
      if (controller.signal.reason === RESTART_STOP) meta = { ...meta, error: RESTART_STOP };
      meta = { ...meta, ending: turnEnding({ text, meta, events }) };
    }
    ranAs = mode;
    await beside;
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
    setTurnBy(chat.id, undefined);
    stopHelpers(chat.id);
  }
  try {
    meta = { ...meta, mode: ranAs, ...(speaker.said.length && { spoken: speaker.said.join(' ') }) };
    finishAnswer(ownerId, rowId, { text, events, meta, status, character });
    saved = true;
    if (late.length) addAnswerEvents(rowId, late);
    const row = storedMessages(chat.id, 3).find((x) => x.id === rowId);
    if (row) send({ type: 'done', message: asTurnMessage(row) });
  } catch (e) {
    logError({ source: 'server', message: `HiveBot chat: saving the answer failed: ${(e as Error).message.slice(0, 200)}`, userId: ownerId });
  } finally {
    closed = true;
    if (live.get(chat.id) === t) live.delete(chat.id);
    for (const s of t.subs) s(null);
    markDone();
  }
}

function wrapDeps(plain: ChatAgentDeps, o: { ownerId: string; chat: HiveBotChat; character?: string; caller: HiveBotCaller; context?: string }): ChatAgentDeps {
  // R294: what the owner switched off on the Tools page is off here too.
  const base = withSwitches(plain, o.ownerId);
  // R190 (§5): the character's tool groups, enforced here (every tool offered or called is checked, also the agent's
  // own picture, 3D and memory tools). Undefined: this character may use everything.
  const allow = toolCheck(o.ownerId, o.character);
  const check = (name: string) => !NEVER.has(name) && (!allow || allow(name));
  const handOver = allow && o.chat.lock === 'unlocked' ? handOverTool({ ownerId: o.ownerId, chatId: o.chat.id, ...(o.character && { character: o.character }) }) : undefined;
  return {
    ...base,
    stream: localOnly(base.stream, o.ownerId),
    // The agent's own planner / helpers may pick a cloud model by themselves: the stream refuses it (never silently).
    tools: base.tools
      ? (x) => [
          ...base.tools!({ ...x, hivebotUnlocked: () => o.chat.lock === 'unlocked' && callerUnlocked(o.caller) }).filter((t: AgentTool) => check(t.def.function.name)),
          ...(o.chat.lock === 'unlocked' ? hivebotChatReadTools({ ownerId: o.ownerId, chatId: o.chat.id, unlocked: () => callerUnlocked(o.caller) }).filter((t) => !allow || allow(t.def.function.name)) : []),
          ...(handOver ? [handOver] : []),
        ]
      : undefined,
    ...(allow && {
      allowTool: (name: string) => allow(name) && (base.allowTool?.(name) ?? true),
      // The direct paths that need no tool call: off with their group.
      ...(!allow('make_pictures') && { makeImages: undefined }),
      ...(!allow('make_3d_from_picture') && { mesh3d: undefined }),
      ...(!allow('make_workflow') && { designWorkflow: undefined }),
    }),
    context: async (ownerId, chat, attachments) => {
      const c = base.context ? await base.context(ownerId, chat, attachments) : { skills: [], notes: [] };
      return { ...c, notes: [...c.notes, { kind: 'character', name: nameOf(o.character), text: characterNote(o.ownerId, o.character, o.chat.id, o.context) }] };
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

/** One short question to the desk model of Settings → Chat (the title, a promise, a language wish). */
const deskAsk =
  (deps: ChatAgentDeps, ownerId: string, character: string | undefined, signal: AbortSignal): AskDesk =>
  async (system, user) => {
    const model = (await deps.settings(ownerId)).planner.locked || (await talkModel(deps, ownerId, character));
    if (!model) return '';
    let out = '';
    await withGpuClass('conversation', async () => {
      for await (const c of deps.stream(ownerId, model, { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], think: false, maxTokens: 120 }, AbortSignal.any([signal, AbortSignal.timeout(8000)]))) if (c.type === 'token') out += c.text;
    });
    return out;
  };

/** R302: a turn the robot answered itself (POST …/turn) gives its chat a title too. Never throws. */
export async function titleRecordedTurn(ownerId: string, chatId: string, question: string): Promise<void> {
  try {
    if (!wantsTitle(chatId, false)) return;
    const chat = getChat(ownerId, chatId, { last: 1 })?.chat;
    if (!chat) return;
    const deps = wrapDeps(depsFactory(), { ownerId, chat, character: chat.character, caller: { ownerId, locked: chat.lock === 'locked' } });
    const c = await checkTurn(deskAsk(deps, ownerId, chat.character, AbortSignal.timeout(20_000)), { user: question, work: false, title: true });
    keepCheck(ownerId, chatId, c, { title: true, work: false, owner: false });
  } catch {
    /* the first words stay the title */
  }
}

/** talk: HiveBot's own talk model straight away (no planner), each sentence spoken as soon as it is written. */
async function talkTurn(a: TurnArgs & { text: string; canWork: boolean; context?: string }): Promise<{ text: string; meta: HiveBotStoredMessage['meta']; work?: boolean; /** R304: it was about to say a number nobody gave. */ unsure?: boolean }> {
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
      content: `${personaOf(a.ownerId, a.character)}\nYou are speaking out loud: answer in 1 to 3 short spoken sentences, plain words, no lists, code, tables, links or markdown.${languageNote(a.ownerId)}${workNote(a.canWork)}${a.context ? `\n${contextNote(a.context)}` : ''}${s ? `\nEarlier in this talk (summary): ${s.text.slice(0, 4000)}` : ''}`,
    },
    ...history,
    { role: 'user', content: a.text },
  ];
  const ev: ChatEvent = { type: 'model', model } as ChatEvent;
  a.keep(ev);
  a.send(ev);
  let text = '';
  const mark = new WorkMark();
  // R304: "anderhalf uur is negen minuten": the small talk model has no calculator and no web. On a question, a sentence with
  // a number nobody gave is not said: the agent answers instead. Each sentence is held until it is whole.
  const given = a.canWork && a.text.includes('?') ? messages.map((m) => String(m.content)).join('\n') : undefined;
  let sentence = '';
  let unsure = false;
  const show = (piece: string, end = false) => {
    if (unsure) return;
    if (given !== undefined) {
      sentence += piece;
      const at = end ? sentence.length : (/[\s\S]*[.!?]\s/.exec(sentence)?.[0].length ?? 0);
      piece = sentence.slice(0, at);
      sentence = sentence.slice(at);
      if (ownNumbers(piece, given).length) {
        unsure = true;
        return;
      }
    }
    if (!piece) return;
    text += piece;
    const tok: ChatEvent = { type: 'token', text: piece };
    a.keep(tok);
    a.send(tok);
    a.speaker.stream(piece, 'answer');
  };
  const started = Date.now();
  for await (const c of a.deps.stream(a.ownerId, model, { model, messages, think: false, maxTokens: 400 }, a.signal)) {
    if (c.type === 'token') show(mark.push(c.text));
    if (unsure) break;
  }
  show(mark.end(), true);
  a.speaker.flush(asksUser(text) ? 'ask' : 'answer');
  return { text: text.trim(), ...(mark.found && a.canWork && { work: true }), ...((unsure as boolean) && { unsure: true }), meta: { model, stats: { model, outputTokens: 0, seconds: Math.round((Date.now() - started) / 100) / 10 } } };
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
async function agentTurn(a: TurnArgs & { userMsg: ChatTurnMessage; /** The talk model already said it is on it. */ acked?: boolean; spoken?: boolean; resumed?: ContinueFrom; onLate: (late: ChatEvent[]) => void }): Promise<{ text: string; meta: HiveBotStoredMessage['meta'] }> {
  const fast = await talkModel(a.deps, a.ownerId, a.character);
  if (fast) await compactIfLong(a, fast);
  // The first spoken word within ~2 s: the talk model says it is on it, while the agent plans (unless the agent is first).
  if (fast && !a.acked)
    void spokenLine(a, fast, `The user asked: «${a.userMsg.text.slice(0, 500)}». This takes a little while. Say in one short sentence, in your own voice, that you are on it. Only that sentence.`, a.userMsg.text)
      .then((line) => line && a.speaker.ack(line))
      .catch(() => {});
  // R190 (§6): answers of other characters carry their name, so this one never claims their work.
  const history = agentHistoryOf(a.chat.id, a.before, a.character ?? 'hivebot');
  let done: ChatTurnMessage | undefined;
  const stamp = createStamper();
  const mark = { token: new WorkMark(), thinking: new WorkMark() };
  const always = spokenLanguage(a.ownerId);
  const give = (ev: ChatEvent) => {
    for (const e of [...stamp(ev), ev]) {
      a.keep(e);
      a.send(e);
    }
  };
  const input = {
    ownerId: a.ownerId,
    chat: agentChatOf(a.chat),
    history,
    message: a.userMsg,
    attachments: [],
    signal: a.signal,
    ...(a.spoken && { spoken: true }),
    ...(always && { language: always }),
    ...(a.resumed && { continueFrom: a.resumed }),
    onLate: a.onLate,
    // R236: a summary the turn wrote itself is kept, so it is written once.
    onSummary: (s: { text: string; upTo: string }) => {
      const row = Number(/^hbm-(\d+)$/.exec(s.upTo)?.[1]);
      if (row) setSummary(a.chat.id, { text: s.text, upTo: row });
    },
  };
  for await (const raw of chatAgentTurn(input, a.deps)) {
    if (raw.type === 'done') {
      done = raw.message;
      continue;
    }
    // R302: marks never reach the screen, the chat or the voice.
    let ev: ChatEvent = raw;
    if (raw.type === 'token' || raw.type === 'thinking') {
      const text = mark[raw.type].push(raw.text);
      if (!text) continue;
      ev = { ...raw, text };
    } else {
      if (raw.type === 'redo') mark.token.reset();
      ev = stripEvent(raw);
    }
    give(ev);
    if (ev.type === 'say') ev.of === 'plan' ? a.speaker.ack(ev.text) || a.speaker.progress(ev.text) : a.speaker.progress(ev.text);
    else if (ev.type === 'error' && !a.signal.aborted) a.speaker.say('error', firstSentences(ev.message, 1));
  }
  const rest = mark.token.end();
  if (rest) give({ type: 'token', text: rest });
  const text = stripMarks(done?.text ?? '');
  const kind = asksUser(text) || done?.meta?.buttons?.length ? 'ask' : 'answer';
  if (text.trim() && !a.signal.aborted) {
    const line = shortEnough(text)
      ? speakable(text)
      : fast
        ? await spokenLine(
            a,
            fast,
            `Here is your full answer, which the chat keeps:\n\n${text.slice(0, 6000)}\n\nSay the gist of it out loud in 1 to 3 short sentences, in your own voice. No code, tables, links, file paths or lists.${kind === 'ask' ? ' Keep the question you asked.' : ' If it holds files, code, pictures or a page, say they are in the chat.'} When it tells about an earlier talk, name the day of that talk.`,
            text,
          ).catch(() => '')
        : '';
    a.speaker.say(kind, line || firstSentences(text, 2));
  }
  return { text, meta: { ...(done?.meta ?? {}) } as HiveBotStoredMessage['meta'] };
}

/** One short line written by the talk model (the character's own words), spoken text only; in the language of `like`. */
async function spokenLine(a: TurnArgs, model: string, ask: string, like = ''): Promise<string> {
  let out = '';
  const l = spokenLanguage(a.ownerId) ?? languageOf(like.slice(0, 1000));
  const messages: ChatMessage[] = [
    { role: 'system', content: `${personaForWork(personaOf(a.ownerId, a.character))}\nYou are speaking out loud: plain words only.${l ? ` Speak ${l}.` : ''}` },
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
