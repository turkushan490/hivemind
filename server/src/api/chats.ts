// HiveMind Chat API (own chat, not HiveBot): the chat list, one chat with its messages, and the streaming turn
// endpoint that runs the chat agent and relays each ChatEvent to the browser as a server-sent event.
import { usageFromHere } from '../services/usageLog.js';
import { byWhat, logBin } from '../services/chatBin.js';
import { isSpoken } from '../agent/spokenTurn.js';
import { enterGpuClass, noteTalk } from '../services/gpuPriority.js';
import { openVaultTurn } from '../services/vault.js';
import { vaultAfterTurn } from '../services/vaultChat.js';
import { draftFromAnswer } from '../agent/skillTools.js';
import { isWhy, ratedModel, rateModel } from '../agent/modelSheets.js';
import type { Chat, ChatArtifact, ChatEvent, ChatFile, ChatTurnMessage } from '@hivemind/shared';
import { CHAT_FILE_MAX, CHAT_FILES_PER_MESSAGE, createStamper, isStopMessage, LIVE_KEEP_RUNNING, LIVE_KEEP_STORED, LiveJoin, MARKS_DEFAULT_TEXT, turnEnding, turnTiming } from '@hivemind/shared';
import { bodyMarks } from '../agent/model3dMarks.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { agentHistory, backgroundJobsEndedAt, backgroundJobsRunning, chatAgentTurn, continueFrom, historyTokens, stopChatWork, summarizeHistory, type ContinueFrom } from '../agent/chatAgent.js';
import { HISTORY_FLOOR, historyRoom, keepWhole, summaryMs, summedNote, worthSumming } from '../agent/longChat.js';
import { RESTART_STOP, asksUser, turnUnfinished } from '@hivemind/shared';
import { waitCards, defaultChatDeps } from '../agent/chatAgentDeps.js';
import { withSwitches } from '../agent/toolSwitch.js';
import { logError } from '../errors.js';
import { startLiveCall } from '../services/activity.js';
import { SAYS_NOTHING, trackCalls, waitLine } from '../services/cardWait.js';
import { buildChatExport, safeName } from '../services/chatExport.js';
import { mirrorChat, unmirrorChat } from '../services/chatMirror.js';
import { createZip } from '../services/zip.js';
import { readOwnFile, writeUnique } from '../services/files.js';
import { requireUser, type User } from './auth.js';
import {
  addArtifacts,
  appendLateEvents,
  appendMessage,
  createChat,
  danglingUserMessages,
  deleteChat,
  deleteMessagesFrom,
  getChat,
  listChats,
  listMessages,
  pinChat,
  setUnloadWhenDone,
  renameChat,
  restoreChat,
  setAttachments,
  setLock,
  trashChat,
} from '../services/chatStore.js';
import { deleteSharesOfChat } from '../services/chatShares.js';
import { PREF_DESCRIPTION, PREF_FILE, PREF_NAME, withPref } from '../agent/picturePrefs.js';
import { prefFromVote, voteNote } from '../agent/pictureVotes.js';
import { imageEventOf, matchPicture, picKey, picturePaths, recipeFromPng } from '../agent/voteMatch.js';
import { archiveChat, listArchived, replaceSummary, restoreArchived, type ArchiveResult } from '../services/chatArchive.js';
import { isUnlocked } from '../services/unlock.js';
import { addToQueue, clearQueue, editQueued, listQueue, removeFromQueue, shiftQueue } from '../services/chatQueue.js';
import { forgetCaughtLines } from '../services/chatMemory.js';
import { planEdit } from '../services/messageEdit.js';
import { saveChatFile } from '../services/chatFiles.js';
import { personBegins } from '../services/personFirst.js';
import { isTestUser } from '../services/testUserId.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { planMessage, type PlanRunner, setTurnBy } from '../services/chatPlans.js';
import { checkWait } from '../services/waitFor.js';
import { hivebotTurnRunning, runPlannedHiveBot } from '../services/hivebotTurn.js';
import { stopHelpers } from '../agent/helperTools.js';
import { lastWorkEndedAt, workEnded, workRunningTotal } from '../services/workTracker.js';
import { useFromHere } from '../services/modelUse.js';
import { modelNeeded } from '../services/unloadWhenDone.js';

/** Turns a thrown {statusCode, message} (from the store) into the API's error reply. */
function bad(reply: FastifyReply, e: unknown): FastifyReply {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: (e as Error).message });
}

const MAX_PICTURE = 15 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * The pictures sent with a message, stored in the files folder (hidden for an unlocked chat). Each item may be a
 * data URL (pasted / dropped file), an http(s) link (a picture dragged out of another browser tab: the server fetches
 * it), or a path of a picture this user already has.
 */
export async function savePictures(user: User, chat: Chat, items: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const [i, item] of items.slice(0, 8).entries()) {
    let data: Buffer;
    let ext: string;
    const m = item.match(/^data:(image\/[\w+.-]+);base64,(.+)$/i);
    if (m) {
      ext = EXT[m[1].toLowerCase()] ?? '';
      data = Buffer.from(m[2], 'base64');
    } else if (/^https?:\/\//i.test(item)) {
      const res = await fetch(item, { signal: AbortSignal.timeout(20_000), redirect: 'follow', headers: { accept: 'image/*' } }).catch((e: Error) => {
        throw fail(`Couldn't download the picture (${e.message})`);
      });
      if (!res.ok) throw fail(`Couldn't download the picture: HTTP ${res.status}`);
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      ext = EXT[type] ?? '';
      if (!ext) throw fail(`That link is not a picture (${type || 'unknown type'}) — save the picture and drop the file instead`);
      data = Buffer.from(await res.arrayBuffer());
    } else {
      readOwnFile(user, item, { run: true });
      out.push(item);
      continue;
    }
    if (!ext) throw fail('Send pictures as PNG, JPG, WEBP or GIF');
    if (!data.length || data.length > MAX_PICTURE) throw fail('A picture must be smaller than 15 MB');
    out.push(writeUnique(`chats/${chat.id}/upload-${Date.now()}-${i + 1}.${ext}`, data, user.id, { hidden: chat.lock === 'unlocked' }));
  }
  return out;
}

/**
 * R59: the files sent with a message ({path, name, size} from POST /api/chats/:id/files). Only this chat's own uploaded
 * files that this user can read; anything else is refused.
 */
export function messageFiles(user: User, chat: Chat, items: unknown): ChatFile[] {
  if (!Array.isArray(items)) return [];
  if (items.length > CHAT_FILES_PER_MESSAGE) throw fail(`At most ${CHAT_FILES_PER_MESSAGE} files per message`);
  return items.map((x) => {
    const f = (x ?? {}) as Partial<ChatFile>;
    const path = String(f.path ?? '');
    if (!path.startsWith(`chats/${chat.id}/files/`)) throw fail('That file does not belong to this chat');
    const data = readOwnFile(user, path, { run: true });
    return { path, name: String(f.name ?? '').slice(0, 120) || path.split('/').pop()!, size: data.length };
  });
}

/** Runs the agent for a user message and streams the events; the answer is always saved. */
/** The turn running per chat, so Stop can end it on the server (which then still saves and sends the answer). */
const running = new Map<string, AbortController>();
/** Turns the user stopped with Stop (not a restart or a shared link cut-off): saved as userStopped, never auto-continued. */
const userStops = new WeakSet<AbortController>();
/** When each running turn started (a stop says how long after the start it came). */
const startedAt = new WeakMap<AbortController, number>();

/**
 * The stop reason a turn is saved and shown with — never a bare "Stopped." (a ▶ Continue showed "Stopped." after 3.3 s
 * and nobody could tell who stopped it, 2026-12-11).
 */
export function stopReason(by: 'user' | 'new-message' | 'link' | 'edit', o: { ms?: number; phone?: boolean; word?: string } = {}): string {
  const after = o.ms !== undefined ? ` after ${(o.ms / 1000).toFixed(1)} s` : '';
  // R71: a typed "stop"/"wait" says so — "the Stop button" for a typed word looked like an error nobody made.
  if (by === 'user' && o.word) return `Stopped by you (you wrote "${o.word.slice(0, 40)}")${after}.`;
  if (by === 'user') return `Stopped by you (the Stop button${o.phone ? ' on a phone' : ''})${after}.`;
  // R77: an edit replaces this answer (it is kept as the earlier version): no "Stopped by you".
  if (by === 'edit') return `Stopped${after}: you edited your message — the answer to the new text follows.`;
  if (by === 'new-message') return `Stopped${after}: a new message came in while it was still working — that message is the new task.`;
  return `Stopped${after}: the shared link was stopped.`;
}
const stopBy = new WeakMap<AbortController, 'user' | 'new-message' | 'link' | 'edit'>();
function stopTurnNow(c: AbortController, by: 'user' | 'new-message' | 'link' | 'edit', phone?: boolean, word?: string): void {
  if (c.signal.aborted) return;
  if (by !== 'link') userStops.add(c);
  stopBy.set(c, by);
  const t = startedAt.get(c);
  c.abort(stopReason(by, { ...(t !== undefined && { ms: Date.now() - t }), phone, ...(word && { word }) }));
}

/**
 * What a running turn has sent so far, so a page that reloads (or a second tab) can attach again and see the rest:
 * closing the page no longer stops the answer — only Stop does.
 */
type LiveEvent = ChatEvent | { type: 'user'; message: ChatTurnMessage };
const liveTurns = new Map<string, { events: LiveEvent[]; subs: Set<(ev: LiveEvent | null) => void> }>();
/**
 * R76: the running turn's own events (pictures it made so far, also late ones waiting for the save), so a 👍/👎 on a
 * picture of a turn that is still running is kept: the vote joins the turn's events and is saved with its answer.
 */
const turnVotes = new Map<string, { known: () => ChatEvent[]; add: (ev: ChatEvent) => void }>();

/** Is an answer of this chat running right now? (A shared link's guest waits until it is done.) */
export const turnRunning = (chatId: string) => running.has(chatId);
/** R189: the running own-chat answers for Activity (which chat, since when, what they sent so far). Read only. */
export const liveChatTurns = () =>
  [...running.entries()].map(([chatId, c]) => ({ chatId, startedAt: startedAt.get(c) ?? Date.now(), events: (liveTurns.get(chatId)?.events ?? []) as readonly LiveEvent[] }));
/** A chat that is answering or still saving its answer: never archived. */
const chatBusy = (chatId: string) => running.has(chatId) || liveTurns.has(chatId) || savedOf.has(chatId);
/** How many chat answers are being written right now (an update waits for 0 before it restarts HiveMind). */
// A turn counts from its start until its answer is SAVED (it left `running` a moment before that), plus the picture jobs
// that outlive their turn.
export const runningTurns = () => Math.max(running.size, saving.size) + backgroundJobsRunning();
/** R62: chat turns plus HiveBot, /v1 and workflow runs. */
export const runningWork = () => runningTurns() + workRunningTotal();
/** When chat work last ended (a turn saved, a late picture job done). */
let lastChatWorkEnd = Date.now();
/**
 * Seconds since chat work last ended (0 while anything runs). The updater waits for a quiet spell, not one "0" reading:
 * the v1.0.85 deploy restarted HiveMind 9 s after a 78-minute turn ended on a question (the user was about to answer,
 * and an auto-continue fires ~10 s after a turn that is not finished).
 */
export const chatIdleSeconds = () => (runningWork() > 0 ? 0 : Math.floor((Date.now() - lastAnyWorkEndedAt()) / 1000));
/** R62: when any work last ended (a chat turn saved, a late picture job, HiveBot, /v1, a workflow run). */
export const lastAnyWorkEndedAt = () => Math.max(lastChatWorkEnd, backgroundJobsEndedAt(), lastWorkEndedAt());

/** One promise per running turn, settled once its answer (also a broken-off one) is saved. */
const saving = new Set<Promise<void>>();
/** Per chat: the promise of its running turn's save (a new message waits for the old turn to be saved). */
const savedOf = new Map<string, Promise<void>>();

/**
 * A new user message while an answer still runs: that answer (and any watchdog nudge or retry in it) stops now — the
 * new message is the new intent. Waits (at most maxMs) until the stopped answer is saved, so the history is complete.
 */
export async function stopRunningTurn(chatId: string, maxMs = 15_000, by: 'user' | 'new-message' | 'edit' = 'new-message'): Promise<boolean> {
  const c = running.get(chatId);
  if (!c) return false;
  stopTurnNow(c, by);
  const saved = savedOf.get(chatId);
  if (saved) await Promise.race([saved, new Promise<void>((r) => setTimeout(r, maxMs).unref?.())]);
  return true;
}

/**
 * HiveMind is stopping (docker stop/restart, update): every running answer stops now and is saved as stopped by the
 * restart — with what it already did — so the chat shows "▶ Continue" instead of a turn that never ends. Waits at
 * most `ms` for the saves.
 */
/** HiveMind is stopping: no queued message starts any more (they wait until the next start and a page asks). */
let restarting = false;
export async function stopAllTurns(ms = 4000): Promise<number> {
  restarting = true;
  const n = running.size;
  for (const c of running.values()) c.abort(RESTART_STOP);
  if (saving.size) await Promise.race([Promise.allSettled([...saving]), new Promise((r) => setTimeout(r, ms).unref())]);
  return n;
}

/**
 * At start: a chat whose last message is a question without an answer was cut off by a crash or a hard restart (the
 * answer is only saved at the end). It gets a stopped answer — with the tools that already ran, from the stored
 * progress — so the chat shows "▶ Continue". Only the last 7 days. Returns how many were marked.
 */
export function closeInterruptedTurns(load?: (key: string) => { tools: { label: string; link?: string }[] } | undefined, only?: (chatId: string) => boolean): number {
  let n = 0;
  for (const d of danglingUserMessages(new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString())) {
    if (only && !only(d.chatId)) continue;
    try {
      const tools = load?.(`${d.chatId}:${d.messageId}`)?.tools ?? [];
      const events: ChatEvent[] = [
        ...tools.map((t): ChatEvent => ({ type: 'tool', name: t.label, status: 'done', ...(t.link && { link: t.link }) })),
        { type: 'error', message: RESTART_STOP },
      ];
      appendMessage(d.ownerId, d.chatId, { role: 'assistant', text: '', meta: { error: RESTART_STOP, ending: { kind: 'stopped', reason: 'HiveMind restarted' } }, events });
      n++;
    } catch (e) {
      logError({ source: 'server', message: `Marking a chat turn cut off by the restart: ${(e as Error).message}` });
    }
  }
  return n;
}

/**
 * Streams one turn. `opts.user` = whose chat it is (a shared link's guest runs the owner's chat with its settings);
 * `opts.onCutOff` lets a shared link end the stream at once when it is turned off or deleted.
 */
export async function streamTurn(
  req: FastifyRequest,
  reply: FastifyReply,
  chat: Chat,
  userMsg: ChatTurnMessage,
  history: ChatTurnMessage[],
  opts: { user?: User; onCutOff?: (stop: () => void) => () => void; continueFrom?: ContinueFrom; /** R236: what happened just before the turn (the chat was summed up), shown as its first lines. */ notes?: string[] } = {},
) {
  const user = opts.user ?? req.user!;
  // R179: the vault is open for this turn only when the owner himself started it on his screen (never a shared link's
  // guest, an API token, an auto-continue).
  const vaultCaller = { user: opts.onCutOff ? undefined : (req.user ?? opts.user), share: !!opts.onCutOff, background: !!userMsg.meta?.auto || !!userMsg.meta?.planned };
  const closeVault = openVaultTurn(chat.id, vaultCaller);
  setTurnBy(chat.id, opts.onCutOff || req.user?.scope ? 'guest' : userMsg.meta?.planned ? 'planned' : 'owner');
  // R104: the Loaded models list says this chat loaded / used its models (a hidden chat without its title).
  if (!opts.onCutOff && !req.user?.scope && !isTestUser(user.id)) noteRunning(chat.id, { ownerId: user.id, tries: goesOn.get(chat.id) ?? 0 });
  useFromHere(chat.lock === 'unlocked' ? 'Hidden chat' : `Chat “${(chat.title || 'new chat').slice(0, 40)}”`);
  usageFromHere({ kind: 'chat', ownerId: user.id, ref: chat.id });
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let closed = false;
  const liveTurn = { events: [] as LiveEvent[], subs: new Set<(ev: LiveEvent | null) => void>() };
  liveTurns.set(chat.id, liveTurn);
  // R188b: on the GPU this chat is "watched" while its page (or a second tab) is open, "background" when nobody looks.
  // A message said in conversation mode goes before everything else (R184 + R188).
  const spokenTurn = !!userMsg.meta?.saidAloud;
  if (spokenTurn) noteTalk(chat.id, 'your conversation');
  // R313: a question of the test user is no person: it goes behind every real chat.
  const testing = isTestUser(user.id);
  enterGpuClass(() => (testing ? 'background' : spokenTurn ? 'conversation' : !closed || liveTurn.subs.size ? 'watched' : 'background'));
  // R164: live text (what jobs, helpers and tool calls type) is joined per stream and only the newest part is kept.
  const liveKept = new LiveJoin(liveTurn.events, LIVE_KEEP_RUNNING);
  const send = (ev: LiveEvent) => {
    // A shared link's guest never gets the live view (only the owner's own pages do).
    if (!closed && !((ev.type === 'live' || ev.type === 'web') && opts.onCutOff)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    // Tokens are many and small: a page that attaches later gets them merged into a few events.
    const last = liveTurn.events[liveTurn.events.length - 1];
    if (ev.type === 'live') liveKept.add(ev);
    else if ((ev.type === 'token' || ev.type === 'thinking') && last?.type === ev.type) last.text += ev.text;
    else liveTurn.events.push(ev.type === 'token' || ev.type === 'thinking' ? { ...ev } : ev);
    for (const s of liveTurn.subs) s(ev);
  };
  send({ type: 'user', message: userMsg });

  const controller = new AbortController();
  running.set(chat.id, controller);
  cancelUnload(chat.id);
  const personDone = testing ? () => {} : personBegins(); // R194: night work stops now
  startedAt.set(controller, Date.now());
  let markSaved = () => {};
  const savedTurn = new Promise<void>((r) => (markSaved = r));
  saving.add(savedTurn);
  savedOf.set(chat.id, savedTurn);
  // The page went away (reload, closed tab): the answer goes on and is saved; the page can attach again.
  res.on('close', () => {
    closed = true;
  });
  // A shared link that stops cuts its guest off: the answer stops and the stream ends (the broken-off answer is saved).
  const release = opts.onCutOff?.(() => {
    stopTurnNow(controller, 'link');
    if (!closed) {
      send({ type: 'error', message: 'This shared link was stopped' });
      closed = true;
      res.end();
    }
  });
  const ping = setInterval(() => !closed && res.write(': working\n\n'), 10_000);
  // Shown on Activity → Running now while it works.
  // (Only `user` is read from the request: a guest's turn shows up for the owner.)
  const live = startLiveCall({ user } as FastifyRequest, 'chat', 0);
  // R65: an unlocked chat shows up on Activity without its title or text (admins and a locked screen see it there).
  const hiddenTurn = chat.lock === 'unlocked';
  live.set({ token: hiddenTurn ? 'Chat 🔓 (unlocked)' : `${opts.onCutOff ? 'Shared chat' : 'Chat'}: ${chat.title}`.slice(0, 60), state: 'reading the prompt' });

  // R349: a silent model call says why, in place of "No sign of life".
  const calls = trackCalls(withSwitches(defaultChatDeps(), user.id));
  let waitText: string | undefined;
  let asking = false;
  const waitBeat = setInterval(async () => {
    const c = calls.waiting(10_000);
    if (!c || asking) return void (c || (waitText = undefined));
    asking = true;
    const cards = await waitCards(user.id, c.model).catch(() => []);
    asking = false;
    if (controller.signal.aborted || calls.waiting(10_000) !== c) return;
    waitText = waitLine(c.model, Date.now() - c.at, cards, c.held);
    const ev: ChatEvent = { type: 'status', text: waitText };
    for (const idle of stamp(ev)) {
      events.push(idle);
      send(idle);
    }
    events.push(ev);
    if (waitText.startsWith('Waiting')) live.set({ state: 'waiting for the GPU', text: waitText });
    send(ev);
  }, 10_000);
  const events: ChatEvent[] = [];
  const storedLive = new LiveJoin(events, LIVE_KEEP_STORED);
  const newArtifacts: ChatArtifact[] = [];
  let doneMessage: ChatTurnMessage | undefined;
  // Pictures a background job finishes after this turn ended: added to the saved answer (and the chat's files) then.
  let savedId: string | undefined;
  const lateEarly: ChatEvent[] = [];
  const lateSink = (late: ChatEvent[]) => {
    try {
      if (!savedId) return void lateEarly.push(...late); // the answer is not saved yet: joins it right after saving
      appendLateEvents(user.id, chat.id, savedId, late);
      const arts = late.flatMap((e) => (e.type === 'artifact' ? [e.artifact] : []));
      if (arts.length) addArtifacts(user.id, chat.id, arts);
      mirrorChat(user, chat.id);
    } catch (e) {
      logError({ source: 'server', message: `Chat: adding late pictures failed: ${(e as Error).message}`, userId: user.id });
    }
  };
  const stamp = createStamper();
  const votesOfTurn = {
    known: () => [...events, ...lateEarly],
    add: (ev: ChatEvent) => {
      events.push(ev);
      liveTurn.events.push(ev);
    },
  };
  turnVotes.set(chat.id, votesOfTurn);
  // R236: the summary a turn wrote itself. Saved right before its answer: the user message must not be followed by a
  // summary alone (a restart looks for a question without an answer). Of several jobs the first one counts.
  let summed: Parameters<NonNullable<Parameters<typeof chatAgentTurn>[0]['onSummary']>>[0] | undefined;
  try {
    for (const note of opts.notes ?? []) {
      const ev: ChatEvent = { type: 'watch', level: 'info', note };
      stamp(ev);
      events.push(ev);
      send(ev);
    }
    for await (const ev of chatAgentTurn(
      { ownerId: user.id, chat, history, message: userMsg, ...(userMsg.meta?.saidAloud && { spoken: true }), attachments: chat.attachments, signal: controller.signal, ...(opts.continueFrom && { continueFrom: opts.continueFrom }), onLate: (late) => lateSink(late), onSummary: (s) => void (summed ??= s) },
      calls.deps,
    )) {
      if (ev.type === 'status' && waitText && SAYS_NOTHING.test(ev.text) && calls.waiting(10_000)) ev.text = waitText;
      // Every step gets its time (and a silent wait after a result its own "idle" line), stored with the events.
      for (const idle of stamp(ev)) {
        events.push(idle);
        send(idle);
      }
      if (ev.type === 'done') {
        doneMessage = ev.message;
        continue; // sent below, once it is saved
      }
      // Tokens and thinking come one word at a time: saved merged (a long answer was thousands of tiny events).
      const prev = events[events.length - 1];
      // R164: live text is saved joined per stream, the newest 16 KB of each (so the steps keep what was typed).
      if (ev.type === 'live') storedLive.add(ev);
      else if ((ev.type === 'token' || ev.type === 'thinking') && prev?.type === ev.type) prev.text += ev.text;
      else events.push(ev.type === 'token' || ev.type === 'thinking' ? { ...ev } : ev);
      if (ev.type === 'model') live.set({ model: ev.model, state: 'writing' });
      else if (ev.type === 'agent') live.set({ state: ev.phase === 'tools' ? 'calling a tool' : ev.phase === 'loading' ? 'loading the model' : ev.phase === 'writing' ? 'writing' : 'thinking' });
      // R87: a wait with its reason ("⏳ … waits: ComfyUI is busy with another job — a video…") shows in Activity too.
      else if ((ev.type === 'status' && ev.text.startsWith('⏳')) || (ev.type === 'job' && ev.detail?.startsWith('⏳'))) live.set({ state: 'waiting for the GPU', text: ev.type === 'status' ? ev.text : ev.detail ?? '' });
      else if (ev.type === 'status') live.set({ state: /picture/i.test(ev.text) ? 'calling a tool' : /load/i.test(ev.text) ? 'loading the model' : 'thinking' });
      else if (ev.type === 'token' && !hiddenTurn) live.write(ev.text);
      else if (ev.type === 'thinking' && !hiddenTurn) live.write(ev.text, true);
      else if (ev.type === 'artifact') newArtifacts.push(ev.artifact);
      else if (ev.type === 'error' && !controller.signal.aborted) logError({ source: 'server', message: `Chat: ${ev.message}`, userId: user.id });
      send(ev);
    }
  } catch (e) {
    logError({ source: 'server', message: `Chat turn: ${(e as Error).message}`, detail: (e as Error).stack, userId: user.id });
    send({ type: 'error', message: (e as Error).message });
  } finally {
    clearInterval(ping);
    clearInterval(waitBeat);
    live.finish();
    if (running.get(chat.id) === controller) {
      running.delete(chat.id);
      setTurnBy(chat.id, undefined);
      stopHelpers(chat.id);
    }
    release?.();
    closeVault();
  }

  // The turn's timing at the end: total, per phase, the biggest wait.
  // R179: vault cards of this turn (a login the browser needs) and, for a typed password, the cloud warning + "Move to the vault".
  try {
    for (const ev of vaultAfterTurn({ caller: vaultCaller, chatId: chat.id, userId: user.id, message: { id: userMsg.id, text: userMsg.text ?? '' }, model: doneMessage?.meta?.model })) {
      events.push(ev);
      send(ev);
    }
  } catch (e) {
    logError({ source: 'server', message: `Chat vault cards: ${(e as Error).message}`, userId: user.id });
  }
  const timing = turnTiming(events);
  if (timing) {
    const ev: ChatEvent = { type: 'timing', timing, at: Date.now() };
    events.push(ev);
    send(ev);
  }
  // R127: a whole skill typed in the answer (no tool used) gets the same card with Save.
  const typedSkill = doneMessage && !events.some((e) => e.type === 'skill') && /\bskills?\b/i.test(userMsg.text) ? draftFromAnswer(user, chat, doneMessage.text) : undefined;
  if (typedSkill) {
    events.push(typedSkill);
    send(typedSkill);
  }
  // From here a vote finds the picture in the saved answer (this and the save run without a pause in between).
  if (turnVotes.get(chat.id) === votesOfTurn) turnVotes.delete(chat.id);
  // The answer (also a broken-off one) with its events, so it survives a reload and can be retried or continued.
  try {
    if (doneMessage) {
      if (summed) appendMessage(user.id, chat.id, { role: 'summary', text: summed.text, meta: { model: summed.model, compactedUpTo: summed.upTo } });
      // R86: every turn ends typed (done / needs_user / stuck / budget / stopped / error) with its reason.
      const endMeta = { ...doneMessage.meta, ...(userStops.has(controller) && { userStopped: true }), ...(stopBy.has(controller) && { stoppedBy: stopBy.get(controller) }) };
      const saved = appendMessage(user.id, chat.id, {
        id: doneMessage.id,
        role: 'assistant',
        text: doneMessage.text,
        ...(doneMessage.images?.length && { images: doneMessage.images }),
        meta: { ...endMeta, ending: turnEnding({ text: doneMessage.text, meta: endMeta, events }) },
        events,
      });
      savedId = saved.id;
      if (lateEarly.length) lateSink(lateEarly.splice(0));
      send({ type: 'done', message: saved });
      mirrorChat(user, chat.id);
    }
    if (newArtifacts.length) addArtifacts(user.id, chat.id, newArtifacts);
  } finally {
    markSaved();
    saving.delete(savedTurn);
    lastChatWorkEnd = Date.now();
    workEnded(lastChatWorkEnd);
    personDone();
    if (savedOf.get(chat.id) === savedTurn) savedOf.delete(chat.id);
  }
  userStops.delete(controller);
  if (liveTurns.get(chat.id) === liveTurn) liveTurns.delete(chat.id);
  for (const s of liveTurn.subs) s(null);
  if (!closed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
  // R68: the next message waiting for this chat goes out now (not for a shared link's guest).
  if (!restarting) noteRunning(chat.id);
  if (!opts.onCutOff) void drainQueue(user, chat.id).then(() => autoContinueSoon(user, chat.id, !!userMsg.meta?.auto));
  setTimeout(() => !running.has(chat.id) && void tidyAfter(user.id, chat.id), 1500).unref();
  // R116: "unload the model when done": a few seconds after the answer the chat's model leaves the GPU.
  if (doneMessage?.meta?.model && getChat(user.id, chat.id).unloadWhenDone) unloadSoon(user, chat.id, doneMessage.meta.model);
}

/** R296: the unload waiting per chat; a new message in that chat drops it (its own answer plans the next one). */
const unloads = new Map<string, { model: string; since: number }>();
const cancelUnload = (chatId: string) => void unloads.delete(chatId);
/** Another chat is answering with this model (or has not picked its model yet). */
const otherChatUses = (chatId: string, model: string) =>
  [...running.keys()].some((id) => {
    if (id === chatId) return false;
    const picked = (liveTurns.get(id)?.events ?? []).flatMap((e) => (e.type === 'model' ? [e.model] : []));
    return !picked.length || picked.includes(model);
  });
/**
 * After the auto-continue pause: unloads the chat's model when nothing else uses it; while something does, it looks
 * again later. Dropped when this chat goes on, the user switched it off, or another chat that used the same model later
 * plans its own unload.
 */
function unloadSoon(user: User, chatId: string, model: string): void {
  const plan = { model, since: Date.now() };
  unloads.set(chatId, plan);
  const mine = () => unloads.get(chatId) === plan && !running.has(chatId) && !editing.has(chatId) && !listQueue(chatId).length;
  const look = async (): Promise<void> => {
    let again = false;
    try {
      if (!mine() || !getChat(user.id, chatId).unloadWhenDone) return;
      if ([...unloads].some(([id, u]) => id !== chatId && u.model === model && u.since > plan.since)) return;
      const need = otherChatUses(chatId, model) || tidying.has(chatId) ? 'wait' : await modelNeeded(user, model, plan.since);
      // Looked at again: a message may have come in while the check ran.
      if (need === 'keep' || !mine()) return;
      again = need === 'wait' || otherChatUses(chatId, model);
      if (!again) await defaultChatDeps().freeGpu?.(user.id, model);
    } catch {
      /* the chat or the server is gone: nothing to unload */
    } finally {
      if (again) later();
      else if (unloads.get(chatId) === plan) unloads.delete(chatId);
    }
  };
  const later = () => void setTimeout(() => void look(), autoTiming.pauseMs + autoTiming.unloadMs).unref();
  later();
}

/**
 * R112: auto-continue runs on the SERVER. It was a timer in the page: in another chat or a background tab (browsers
 * slow their timers) it never fired, so a turn that paused ("waiting for job1", a GPU wait) only went on once the user
 * looked at that chat again. Now: a turn that stopped for a passing reason goes on by itself after a short pause, with
 * or without the page open. Never after Stop, a restart (the user picks that up: ▶ Continue) or a question to the
 * user; at most AUTO_MAX times in a row, and not when the last try changed nothing.
 */
export const AUTO_MAX = 4;
export const autoTiming = { pauseMs: 10_000, unloadMs: 5_000 };
const autoChain = new Map<string, { n: number; sig: string }>();
function autoContinueSoon(user: User, chatId: string, wasAuto: boolean): void {
  if (!wasAuto) autoChain.delete(chatId);
  setTimeout(() => {
    try {
      if (running.has(chatId) || restarting || editing.has(chatId) || listQueue(chatId).length) return;
      const all = listMessages(user.id, chatId);
      const last = all.at(-1);
      if (!last || last.role !== 'assistant' || !turnUnfinished(last)) return void autoChain.delete(chatId);
      if (asksUser(last) || last.meta?.userStopped || last.meta?.error === RESTART_STOP || last.meta?.stoppedBy) return;
      const done = (last.events ?? []).filter((e) => e.type === 'tool' && e.status === 'done').length;
      const sig = `${(last.text ?? '').trim().length}:${done}:${last.meta?.error ?? ''}`;
      const c = autoChain.get(chatId) ?? { n: 0, sig: '' };
      if (c.n >= AUTO_MAX || (c.n > 0 && c.sig === sig)) return;
      autoChain.set(chatId, { n: c.n + 1, sig });
      void continueChat(user, chatId, last.id, true, { user } as unknown as FastifyRequest, headlessReply()).catch((e) =>
        logError({ source: 'server', message: `Chat auto-continue: ${(e as Error).message}`, userId: user.id }),
      );
    } catch (e) {
      logError({ source: 'server', message: `Chat auto-continue: ${(e as Error).message}`, userId: user.id });
    }
  }, autoTiming.pauseMs).unref();
}

/** R335: the owner's answers being written now, kept in the database: after a restart or crash exactly these go on. */
const RUNNING_KEY = 'chats.running';
const RESTART_TRIES = 2;
type RunningNote = { ownerId: string; tries: number };
const goesOn = new Map<string, number>();
const runningNotes = (): Record<string, RunningNote> => {
  try {
    return JSON.parse(getSetting(RUNNING_KEY) ?? '{}') as Record<string, RunningNote>;
  } catch {
    return {};
  }
};
function noteRunning(chatId: string, n?: RunningNote): void {
  const all = runningNotes();
  if (!n && !all[chatId]) return;
  if (n) all[chatId] = n;
  else delete all[chatId];
  setSetting(RUNNING_KEY, JSON.stringify(all));
}

/** At start: every answer the restart cut off goes on by itself, without a click. One the user stopped is not in the list. */
export async function continueAfterRestart(): Promise<number> {
  const all = runningNotes();
  setSetting(RUNNING_KEY, '{}');
  let n = 0;
  for (const [chatId, { ownerId, tries }] of Object.entries(all)) {
    try {
      const user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(ownerId) as User | undefined;
      const last = user && listMessages(user.id, chatId).at(-1);
      // An answer that keeps taking the server down is left for the user (▶ Continue).
      if (!user || last?.role !== 'assistant' || last.meta?.error !== RESTART_STOP || tries >= RESTART_TRIES || running.has(chatId) || getChat(user.id, chatId).deletedAt) continue;
      goesOn.set(chatId, tries + 1);
      n++;
      void continueChat(user, chatId, last.id, true, { user } as unknown as FastifyRequest, headlessReply())
        .catch((e) => logError({ source: 'server', message: `Going on after the restart: ${(e as Error).message}`, userId: ownerId }))
        .finally(() => goesOn.delete(chatId));
    } catch (e) {
      logError({ source: 'server', message: `Going on after the restart: ${(e as Error).message}`, userId: ownerId });
    }
  }
  return n;
}

/** ▶ Continue for one answer (the button, or R112's auto-continue). Throws ContinueError for a 404/409. */
class ContinueError extends Error {
  constructor(
    readonly code: number,
    msg: string,
  ) {
    super(msg);
  }
}
async function continueChat(user: User, id: string, want: string, auto: boolean, req: FastifyRequest, reply: FastifyReply) {
  const chat = seeChat(user, id);
  if (running.has(chat.id)) throw new ContinueError(409, 'Wait until the answer is done');
  const all = listMessages(user.id, chat.id);
  const idx = want ? all.findIndex((m) => m.id === want && m.role === 'assistant') : all.map((m) => m.role).lastIndexOf('assistant');
  if (idx < 0) throw new ContinueError(404, 'No answer to continue');
  // The request it answered: the user message before it (past earlier "▶ Continue" messages, to the real request).
  let at = idx - 1;
  while (at >= 0 && (all[at].role !== 'user' || all[at].meta?.continueFrom)) at--;
  if (at < 0) throw new ContinueError(404, 'The question of that answer is gone');
  // That request was the answer to a question asked first: the work is the original message plus that answer.
  const askedBy = at > 0 && all[at - 1].role === 'assistant' ? all[at - 1].meta?.askedFor : undefined;
  const request = askedBy ? { text: `${askedBy}\n\n(Asked what I understood; the user answered: ${all[at].text})` } : all[at];
  const from = continueFrom(request, all[idx]);
  const history = agentHistory(all);
  // R159: the marks of the request go with the Continue (the work is still that 3D change).
  const marks = all[at].meta?.marks;
  const userMsg = appendMessage(user.id, chat.id, { role: 'user', text: auto ? '▶ Continue (auto)' : '▶ Continue', meta: { continueFrom: all[idx].id, ...(auto && { auto: true }), ...(marks && { marks }) } });
  return streamTurn(req, reply, getChat(user.id, chat.id), userMsg, history, { continueFrom: from });
}

/** R77: chats whose message is being edited right now: the queue waits (the edit's new answer goes first). */
const editing = new Set<string>();

/** A reply nobody reads: a queued message runs on the server, and pages follow it through GET …/live. */
const headlessReply = () =>
  ({
    hijack() {},
    raw: { writeHead() {}, write: () => true, end() {}, on() {} },
  }) as unknown as FastifyReply;

/** R68: runs the first message waiting for this chat, when the chat is idle. Never throws. */
export async function drainQueue(user: User, chatId: string): Promise<void> {
  try {
    if (running.has(chatId) || restarting || editing.has(chatId)) return;
    await savedOf.get(chatId);
    if (running.has(chatId) || editing.has(chatId)) return;
    const chat = getChat(user.id, chatId);
    const next = shiftQueue(chat.id);
    if (!next) return;
    const history = agentHistory(listMessages(user.id, chat.id));
    const meta = { ...(next.files.length && { files: next.files }), ...(next.marks && { marks: next.marks }) };
    const userMsg = appendMessage(user.id, chat.id, { role: 'user', text: next.text, ...(next.images.length && { images: next.images }), ...(Object.keys(meta).length && { meta }) });
    await streamTurn({ user } as unknown as FastifyRequest, headlessReply(), chat, userMsg, history, { user });
  } catch (e) {
    logError({ source: 'server', message: `Chat queue: ${(e as Error).message}`, userId: user.id });
  }
}

/**
 * R294: what a chat planned runs as an ordinary turn of that chat (its rules, its models). The message is marked: the
 * vault stays closed, and a question the chat asked before is still the user's to answer: its buttons are not pressed.
 */
export const planRunner: PlanRunner = {
  busy: (chatId) => chatId.startsWith('hb-') ? hivebotTurnRunning(chatId) : chatBusy(chatId) || editing.has(chatId) || listQueue(chatId).length > 0,
  check: checkWait,
  run: async (user, plan) => {
    // R302: a plan of a HiveBot chat runs there.
    if (plan.chatId.startsWith('hb-')) return runPlannedHiveBot(user.id, plan);
    const chat = seeChat(user, plan.chatId);
    if (chat.deletedAt) throw new Error('its chat is in the trash');
    if (running.has(chat.id) || restarting) throw new Error('its chat was busy');
    const history = agentHistory(listMessages(user.id, chat.id)).map((m) => (m.role === 'assistant' && m.meta ? { ...m, meta: { model: m.meta.model } } : m));
    const userMsg = appendMessage(user.id, chat.id, { role: 'user', text: planMessage(plan), meta: { planned: plan.id } });
    await streamTurn({ user } as unknown as FastifyRequest, headlessReply(), chat, userMsg, history, { user });
    const last = listMessages(user.id, chat.id).filter((m) => m.role === 'assistant').at(-1);
    if (last?.meta?.error) throw new Error(last.meta.error);
    return last?.text ?? '';
  },
};

/** Archives these chats (the page's button and the chat's manage_chats); one that is running is skipped. */
export function archiveChats(user: User, pick: { id: string; title: string }[]) {
  const archived: { id: string; title: string; path: string; hidden: boolean }[] = [];
  const skipped: { id: string; title: string; why: string }[] = [];
  const done: ArchiveResult[] = [];
  for (const c of pick) {
    if (chatBusy(c.id)) {
      skipped.push({ id: c.id, title: c.title, why: 'it is running' });
      continue;
    }
    try {
      const r = archiveChat(user.id, c.id);
      unmirrorChat(user, c.id);
      done.push(r);
      archived.push({ id: c.id, title: r.chat.title, path: r.path, hidden: r.space === 'hidden' });
    } catch (e) {
      skipped.push({ id: c.id, title: c.title, why: (e as Error).message });
    }
  }
  if (done.length) void betterSummaries(user.id, done);
  return { archived, skipped };
}

/** The model that sums up this chat, and whose memory says how long it may get: the chat's normal one. */
async function normalModel(ownerId: string, chat: Chat): Promise<string> {
  const settings = await defaultChatDeps().settings(ownerId);
  const lock = chat.lock === 'unlocked' ? 'unlocked' : 'locked';
  return settings[lock].normal || settings.planner?.[lock] || settings[lock].easy;
}

/** Summarise everything but the last `keep` messages into a stored 'summary' message. Undefined: too little to do. */
async function compact(ownerId: string, chat: Chat, keep: number, signal: AbortSignal, dropIf?: () => boolean): Promise<ChatTurnMessage | undefined> {
  const history = agentHistory(listMessages(ownerId, chat.id));
  const older = history.slice(0, Math.max(0, history.length - keep));
  const last = older.at(-1);
  if (older.length < 2 || !last) return;
  const deps = defaultChatDeps();
  const model = await normalModel(ownerId, chat);
  const text = await summarizeHistory(deps, ownerId, model, older, signal);
  if (!text.trim()) throw new Error('The model wrote an empty summary');
  if (signal.aborted || dropIf?.()) return;
  return appendMessage(ownerId, chat.id, { role: 'summary', text, meta: { model, compactedUpTo: last.id } });
}

/**
 * After archiving: the desk model (planner) writes a real summary for each chat, one at a time. Busy, missing or slow
 * (2 min a call): the plain extract stays. Never throws.
 */
async function betterSummaries(ownerId: string, done: ArchiveResult[]): Promise<void> {
  try {
    const deps = defaultChatDeps();
    const settings = await deps.settings(ownerId);
    for (const r of done) {
      const lock = r.chat.lock === 'unlocked' ? 'unlocked' : 'locked';
      const model = settings.planner?.[lock] || settings[lock].easy;
      const history = agentHistory(r.messages);
      if (!model || history.length < 2) continue;
      try {
        const text = await summarizeHistory(deps, ownerId, model, history, AbortSignal.timeout(summaryMs(history, 120_000)));
        if (text.trim()) replaceSummary(ownerId, r.space, r.path, text, model);
      } catch {
        /* no model free: the plain extract stays */
      }
    }
  } catch {
    /* settings unreadable: the plain extracts stay */
  }
}

/** Chats being summed up ahead of time; a new message stops it (the turn then does what is still needed). */
const tidying = new Map<string, AbortController>();

/**
 * R242: a chat that gets near what its model can hold is summed up right AFTER an answer, while the user reads. Before,
 * the next message waited minutes for it with nothing on the screen. Never throws.
 */
async function tidyAfter(ownerId: string, chatId: string): Promise<void> {
  if (tidying.has(chatId)) return;
  const stop = new AbortController();
  tidying.set(chatId, stop);
  try {
    const chat = getChat(ownerId, chatId);
    const history = agentHistory(listMessages(ownerId, chatId));
    const tokens = historyTokens(history);
    if (tokens <= HISTORY_FLOOR * 0.75) return;
    const room = historyRoom(await defaultChatDeps().memoryLimits?.(ownerId, await normalModel(ownerId, chat)).catch(() => undefined));
    if (tokens <= room * 0.75) return;
    const keep = keepWhole(history, room);
    const older = history.slice(0, history.length - keep);
    if (running.size || !worthSumming(older, room)) return; // another chat works: the cards are for that one
    await compact(ownerId, chat, keep, AbortSignal.any([stop.signal, AbortSignal.timeout(summaryMs(older))]), () => running.has(chatId));
  } catch {
    /* stopped by a new message, or no model free: the next turn does it */
  } finally {
    if (tidying.get(chatId) === stop) tidying.delete(chatId);
  }
}

/**
 * R65: an unlocked chat (its messages, files, pictures, live turn, export) is seen only by its owner while unlock mode
 * is on — never with an API token, a scoped key or after the auto-lock.
 */
export function seeChat(user: NonNullable<FastifyRequest['user']>, id: string): Chat {
  const chat = getChat(user.id, id);
  if (chat.lock === 'unlocked' && !isUnlocked(user)) throw Object.assign(new Error('This chat is unlocked: turn on unlock mode first'), { statusCode: 403 });
  return chat;
}

export function chatRoutes(app: FastifyInstance) {
  /** The owner's chats; ?trash=1 lists the trash instead. R65: unlocked chats only while unlock mode is on. */
  app.get('/api/chats', { preHandler: requireUser }, async (req) => {
    const trash = (req.query as { trash?: string }).trash === '1';
    const open = isUnlocked(req.user!);
    return { chats: listChats(req.user!.id, { trash }).filter((c) => open || c.lock !== 'unlocked') };
  });

  /** Stop the running answer of this chat; the stream still delivers the saved (broken-off) answer. */
  app.post('/api/chats/:id/stop', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = getChat(req.user!.id, (req.params as { id: string }).id);
      const c = running.get(chat.id);
      const phone = /Mobi|Android|iPhone/i.test(String(req.headers['user-agent'] ?? ''));
      const w = (req.body as { word?: unknown } | undefined)?.word;
      const word = typeof w === 'string' && w.trim() ? w.trim() : undefined;
      if (c) stopTurnNow(c, 'user', phone, word);
      // R41: picture jobs that outlived their turn stop too (they kept rendering after Stop).
      const jobs = stopChatWork(chat.id, stopReason('user', { phone, ...(word && { word }) }));
      return { stopped: !!c || jobs > 0 };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Attach to the answer this chat is working on right now (after a reload): replays it so far, then follows. 204 = none. */
  app.get('/api/chats/:id/live', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = seeChat(req.user!, (req.params as { id: string }).id);
      return attachLive(reply, chat.id);
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** R68: the messages waiting for this chat's answer to end (kept on the server). An idle chat sends the first now. */
  app.get('/api/chats/:id/queue', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = seeChat(req.user!, (req.params as { id: string }).id);
      if (!running.has(chat.id) && listQueue(chat.id).length) void drainQueue(req.user!, chat.id);
      return { queue: listQueue(chat.id), running: running.has(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** R68: a message typed while the answer runs: it waits on the server and goes out when the answer ends. */
  app.post('/api/chats/:id/queue', { preHandler: requireUser, bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const user = req.user!;
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown; files?: unknown; marks?: unknown };
    try {
      const chat = seeChat(user, (req.params as { id: string }).id);
      const marks = bodyMarks(body.marks, chat.id);
      const text = String(body.text ?? '').trim() || (marks ? MARKS_DEFAULT_TEXT : '');
      const files = messageFiles(user, chat, body.files);
      const raw = Array.isArray(body.images) ? (body.images as unknown[]).filter((x) => typeof x === 'string').map(String) : [];
      if (!text && !raw.length && !files.length) return reply.code(400).send({ error: 'Send some text (or a picture or file)' });
      addToQueue(chat.id, { text, images: await savePictures(user, chat, raw), files, ...(marks && { marks }) });
      if (!running.has(chat.id)) void drainQueue(user, chat.id);
      return { queue: listQueue(chat.id), running: running.has(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** R77: change a waiting message before it goes out. Body: {text}. 404: it already went out. */
  app.patch('/api/chats/:id/queue/:qid', { preHandler: requireUser }, async (req, reply) => {
    try {
      const { id, qid } = req.params as { id: string; qid: string };
      const chat = seeChat(req.user!, id);
      const text = String(((req.body ?? {}) as { text?: unknown }).text ?? '').trim();
      const item = listQueue(chat.id).find((q) => q.id === qid);
      if (!item) return reply.code(404).send({ error: 'That message already went out — edit it in the chat instead' });
      if (!text && !item.images.length && !item.files.length) return reply.code(400).send({ error: 'Send some text (or remove the message)' });
      editQueued(chat.id, qid, text);
      return { queue: listQueue(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/chats/:id/queue/:qid', { preHandler: requireUser }, async (req, reply) => {
    try {
      const { id, qid } = req.params as { id: string; qid: string };
      const chat = seeChat(req.user!, id);
      removeFromQueue(chat.id, qid);
      return { queue: listQueue(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Attach to the answer this chat is working on (replay so far, then follow); 204 when none runs. */
  function attachLive(reply: FastifyReply, chatId: string, first?: { type: 'queued'; queue: ReturnType<typeof listQueue> }) {
    {
      const turn = liveTurns.get(chatId);
      if (!turn) return first ? reply.send({ queued: true, queue: first.queue }) : reply.code(204).send();
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      let open = true;
      const write = (ev: LiveEvent | null) => {
        if (!open) return;
        if (ev) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        else {
          res.write('data: [DONE]\n\n');
          res.end();
          open = false;
          turn.subs.delete(write);
        }
      };
      if (first) res.write(`data: ${JSON.stringify(first)}\n\n`);
      for (const ev of turn.events) write(ev);
      turn.subs.add(write);
      const ping = setInterval(() => open && res.write(': working\n\n'), 10_000);
      res.on('close', () => {
        open = false;
        clearInterval(ping);
        turn.subs.delete(write);
      });
      return reply;
    }
  }

  /**
   * Compact the chat: older messages are summarised into one 'summary' message the agent reads instead of them (they
   * stay visible). Body: {keep?} = how many recent messages stay whole (default 4).
   */
  app.post('/api/chats/:id/compact', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    try {
      const chat = seeChat(user, (req.params as { id: string }).id);
      if (running.has(chat.id)) return reply.code(409).send({ error: 'Wait until the answer is done' });
      const keep = Math.max(0, Math.min(20, Number(((req.body ?? {}) as { keep?: unknown }).keep ?? 4) || 0));
      const summary = await compact(user.id, chat, keep, AbortSignal.timeout(summaryMs(agentHistory(listMessages(user.id, chat.id)))));
      if (!summary) return reply.code(400).send({ error: 'Nothing to compact yet' });
      return { message: summary };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * Archive chats: each gets an MD summary + the full chat compressed in the memory folder (unlocked chats in the
   * hidden memory), then leaves the chat list. Body: {ids?: string[]} or {all: true, open?: id} — "all" skips pinned
   * chats, the open one and any that is running. A running chat is never archived. The summary is a plain extract at
   * once; the desk model writes a better one afterwards when it is free (never blocks).
   */
  app.post('/api/chats/archive', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const b = (req.body ?? {}) as { ids?: unknown; all?: unknown; open?: unknown };
    const pick: { id: string; title: string; pinned?: boolean }[] =
      b.all === true ? listChats(user.id).filter((c) => !c.pinned && c.id !== String(b.open ?? '')) : Array.isArray(b.ids) ? b.ids.slice(0, 500).map((id) => ({ id: String(id), title: '' })) : [];
    if (!pick.length) return reply.code(400).send({ error: 'No chats to archive' });
    return archiveChats(user, pick);
  });

  /** The archived chats: ?space=unlocked lists the hidden ones (only in unlock mode). */
  app.get('/api/chat-archive', { preHandler: requireUser }, async (req, reply) => {
    const hidden = (req.query as { space?: string }).space === 'unlocked';
    if (hidden && (req.user!.scope || !isUnlocked(req.user!))) return reply.code(403).send({ error: 'Turn on unlock mode first' });
    return { chats: listArchived(req.user!.id, hidden ? 'hidden' : false) };
  });

  /** Bring an archived chat back whole. Body: {path | id, space?: 'unlocked'}. */
  app.post('/api/chat-archive/restore', { preHandler: requireUser }, async (req, reply) => {
    const b = (req.body ?? {}) as { path?: unknown; id?: unknown; space?: unknown };
    const hidden = b.space === 'unlocked';
    if (hidden && (req.user!.scope || !isUnlocked(req.user!))) return reply.code(403).send({ error: 'Turn on unlock mode first' });
    try {
      const chat = restoreArchived(req.user!.id, hidden ? 'hidden' : false, String(b.path ?? b.id ?? ''));
      mirrorChat(req.user!, chat.id);
      return { chat };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Start a chat (R218: always an agent; an old `preset` in the body is ignored). Body: {lock?, title?}. */
  app.post('/api/chats', { preHandler: requireUser }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      // R65: an unlocked chat is made only with unlock mode on (never with an API token).
      if (body.lock === 'unlocked' && !isUnlocked(req.user!)) return reply.code(403).send({ error: 'Turn on unlock mode first' });
      return createChat(req.user!.id, body);
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** One chat with its full message history (events and all, so the page re-renders chips). */
  app.get('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = seeChat(req.user!, (req.params as { id: string }).id);
      return { chat, messages: listMessages(req.user!.id, chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * Export a chat: export.md = the conversation as Markdown; export.zip = chat.md plus every picture, attachment and
   * artifact file in folders (pictures/, attachments/, artifacts/), linked from chat.md by relative path.
   */
  app.get('/api/chats/:id/export.:format', { preHandler: requireUser }, async (req, reply) => {
    const { id, format } = req.params as { id: string; format: string };
    if (format !== 'md' && format !== 'zip') return reply.callNotFound();
    try {
      seeChat(req.user!, id);
      const ex = buildChatExport(req.user!, id);
      const name = `${safeName(ex.chat.title)}.${format}`;
      const data = format === 'md' ? ex.markdown : createZip([{ name: 'chat.md', data: ex.markdown }, ...ex.files]);
      return reply
        .header('content-type', format === 'md' ? 'text/markdown; charset=utf-8' : 'application/zip')
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .send(data);
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.get('/api/chats/:id/messages',{ preHandler: requireUser }, async (req, reply) => {
    try {
      return { messages: listMessages(req.user!.id, seeChat(req.user!, (req.params as { id: string }).id).id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * R73: 👍/👎 on a picture of this chat. Body: {path, vote: 'up' | 'down' | 'none', why?}. The vote is stored with the
   * answer that made the picture (newest wins) and saved in the R67 picture preferences of the chat's own space
   * (locked/unlocked): 👍 = a liked example (model, LoRAs, prompt, settings), 👎 = disliked, with what was wrong.
   */
  app.post('/api/chats/:id/pictures/vote', { preHandler: requireUser }, async (req, reply) => {
    const body = (req.body ?? {}) as { path?: unknown; vote?: unknown; why?: unknown };
    const vote = body.vote === 'up' || body.vote === 'down' || body.vote === 'none' ? body.vote : undefined;
    const path = typeof body.path === 'string' ? body.path : '';
    const why = vote === 'down' && typeof body.why === 'string' && body.why.trim() ? body.why.trim().slice(0, 200) : undefined;
    if (!vote || !path) return reply.code(400).send({ error: 'Send {path, vote: "up" | "down" | "none"}' });
    try {
      const chat = seeChat(req.user!, (req.params as { id: string }).id);
      const voteEv = (p: string): ChatEvent => ({ type: 'vote', path: p, vote, ...(why && { why }) });
      // R76: the picture by its stored path, another form of it (file URL, thumbnail, project copy: same file name), in
      // the newest saved answer that has it; else in the turn that is running now (its vote is saved with the answer).
      let img: Extract<ChatEvent, { type: 'image' }> | undefined;
      let found = false;
      for (const m of [...listMessages(req.user!.id, chat.id)].reverse()) {
        if (m.role !== 'assistant') continue;
        const hit = matchPicture(path, picturePaths(m.events, m.images));
        if (!hit) continue;
        appendLateEvents(req.user!.id, chat.id, m.id, [voteEv(hit)]);
        img = imageEventOf(m.events, hit);
        found = true;
        break;
      }
      const turn = found ? undefined : turnVotes.get(chat.id);
      if (turn) {
        const hit = matchPicture(path, picturePaths(turn.known()));
        if (hit) {
          turn.add(voteEv(hit));
          img = imageEventOf(turn.known(), hit);
          found = true;
        }
      }
      // Not matched at all: the preference is still saved, from the picture's own metadata (ComfyUI's graph in the PNG).
      let meta: ReturnType<typeof recipeFromPng>;
      if (!found && vote !== 'none') {
        try {
          meta = recipeFromPng(readOwnFile(req.user!, picKey(path), { run: true }));
        } catch {
          /* no such file of this user: nothing to read */
        }
      }
      const recipe = img?.recipe ?? meta?.recipe;
      const prompt = img?.prompt ?? meta?.prompt;
      let saved: string | undefined;
      if (vote !== 'none') {
        const pref = prefFromVote({ vote, recipe, prompt, why });
        const mem = defaultChatDeps().chatMemory;
        if (pref && mem) {
          const lock = chat.lock === 'unlocked' ? 'unlocked' : 'locked';
          try {
            const text = mem.read(req.user!.id, lock, PREF_FILE);
            mem.save(req.user!.id, lock, { name: PREF_NAME, description: PREF_DESCRIPTION, body: withPref(text, { ...pref, date: new Date().toISOString().slice(0, 10) }) });
            saved = voteNote({ vote, recipe, why });
          } catch {
            /* the vote stays on the picture even when the memory cannot be written */
          }
        }
      }
      // A calm note instead of an error: the vote is taken either way.
      const note = found ? undefined : saved ? 'Vote saved in your picture preferences (the picture itself was not found in this chat).' : 'Vote noted, but this picture was not found in this chat and has no recipe to remember.';
      return { ok: true, vote, ...(why && { why }), ...(saved && { saved }), ...(note && { note }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * R126: how an answer went. Body: {vote: 'good' | 'bad' | 'none', why?}. Kept on the answer and in the datasheet of the
   * model that wrote it; a Retry of the same question then takes another model (Auto).
   */
  app.post('/api/chats/:id/messages/:mid/rate', { preHandler: requireUser }, async (req, reply) => {
    const { id, mid } = req.params as { id: string; mid: string };
    const body = (req.body ?? {}) as { vote?: unknown; why?: unknown };
    const vote = body.vote === 'good' || body.vote === 'bad' || body.vote === 'none' ? body.vote : undefined;
    if (!vote || (body.why !== undefined && !isWhy(body.why))) return reply.code(400).send({ error: 'Send {vote: "good" | "bad" | "none", why?}' });
    const why = vote === 'bad' && isWhy(body.why) ? body.why : undefined;
    try {
      const user = req.user!;
      const chat = seeChat(user, id);
      const all = listMessages(user.id, chat.id);
      const at = all.findIndex((m) => m.id === mid && m.role === 'assistant');
      if (at < 0) return reply.code(404).send({ error: 'No such answer in this chat' });
      const question = all.slice(0, at).reverse().find((m) => m.role === 'user');
      const rated = ratedModel(all[at].events ?? [], all[at].meta?.model);
      if (!question || !rated) return reply.code(400).send({ error: 'This answer has no model to rate' });
      rateModel({ ownerId: user.id, messageId: mid, questionId: question.id, ...rated, vote, ...(why && { why }) });
      appendLateEvents(user.id, chat.id, mid, [{ type: 'rating', vote, ...(why && { why }) }]);
      return { ok: true, model: rated.model };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Rename / pin / lock / set attachments. Body: any of {title, pinned, lock, attachments}. */
  app.patch('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown; lock?: unknown; attachments?: unknown; unloadWhenDone?: unknown };
    try {
      let chat = seeChat(req.user!, id);
      if (body.title !== undefined) chat = renameChat(req.user!.id, id, body.title);
      if (body.pinned !== undefined) chat = pinChat(req.user!.id, id, !!body.pinned);
      if (body.unloadWhenDone !== undefined) chat = setUnloadWhenDone(req.user!.id, id, body.unloadWhenDone === true);
      if (body.lock !== undefined && body.lock !== chat.lock) {
        // R65: the lock only goes one way. Unlocking needs unlock mode; an unlocked chat never turns back into a locked
        // one (its messages, pictures and files would then reach locked chats, shares and the nightly memory job).
        if (chat.lock === 'unlocked') return reply.code(409).send({ error: 'An unlocked chat stays unlocked (what it holds is private). Start a new chat for a locked one.' });
        if (!isUnlocked(req.user!)) return reply.code(403).send({ error: 'Turn on unlock mode first' });
        chat = setLock(req.user!.id, id, body.lock);
      }
      // An unlocked chat can never be shared: its links go.
      if (chat.lock === 'unlocked') deleteSharesOfChat(id);
      if (body.attachments !== undefined) chat = setAttachments(req.user!.id, id, body.attachments);
      if (body.title !== undefined || body.lock !== undefined) mirrorChat(req.user!, id);
      return chat;
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/trash', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = trashChat(req.user!.id, (req.params as { id: string }).id);
      deleteSharesOfChat(chat.id);
      logBin(req.user!.id, 'chat', chat.id, 'bin', byWhat(req.user!), chat.lock === 'unlocked');
      return chat;
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/restore', { preHandler: requireUser }, async (req, reply) => {
    try {
      const back = restoreChat(req.user!.id, (req.params as { id: string }).id);
      logBin(req.user!.id, 'chat', back.id, 'restored', byWhat(req.user!), back.lock === 'unlocked');
      return back;
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Delete a chat for good. ?artifacts=1 also deletes its file/image artifacts from the data folder. */
  app.delete('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      const q = req.query as { artifacts?: string; only?: string };
      const only = q.only !== undefined ? q.only.split(',').filter(Boolean) : undefined;
      // Deleting for good is only for a chat that is in the trash; any other delete just puts it there.
      const binId = (req.params as { id: string }).id;
      const inBin = getChat(req.user!.id, binId);
      if (!inBin.deletedAt) {
        trashChat(req.user!.id, binId);
        deleteSharesOfChat(binId);
        logBin(req.user!.id, 'chat', binId, 'bin', byWhat(req.user!), inBin.lock === 'unlocked');
        return { ok: true, bin: true, artifacts: [], chatFiles: { count: 0, bytes: 0 } };
      }
      if (req.user!.scope) return reply.code(403).send({ error: 'Only the owner can delete a chat for good, on the page' });
      const gone = deleteChat(req.user!.id, (req.params as { id: string }).id, { deleteArtifacts: q.artifacts === '1' || only !== undefined, ...(only && { only }) });
      if (only === undefined) clearQueue((req.params as { id: string }).id);
      if (only === undefined) unmirrorChat(req.user!, (req.params as { id: string }).id);
      logBin(req.user!.id, 'chat', binId, 'deleted', 'the page', inBin.lock === 'unlocked');
      return { ok: true, ...gone };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * One agent turn, streamed. Body: {text, images?: (data URL | http link | own file path)[]}. The user message is
   * stored (pictures as files), the agent runs, every ChatEvent goes out as an SSE line, and the answer is saved —
   * also when it broke off. Closing the stream does not stop the turn (Stop does); GET …/live attaches again.
   */
  app.post('/api/chats/:id/turn', { preHandler: requireUser, bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown; files?: unknown; marks?: unknown; spoken?: unknown };
    let text = String(body.text ?? '').trim();
    const raw = Array.isArray(body.images) ? (body.images as unknown[]).filter((x) => typeof x === 'string').map(String) : [];
    let chat: Chat;
    let images: string[];
    let files: ChatFile[];
    // R159: marks painted on a 3D model in this chat (user data, checked strictly; an empty text gets a sentence).
    let marks: ReturnType<typeof bodyMarks>;
    try {
      chat = seeChat(user, id);
      marks = bodyMarks(body.marks, chat.id);
      if (marks && !text) text = MARKS_DEFAULT_TEXT;
      files = messageFiles(user, chat, body.files);
      if (!text && !raw.length && !files.length) return reply.code(400).send({ error: 'Send some text (or a picture or file)' });
      cancelUnload(chat.id); // before the pictures are fetched: this message needs the model
      images = await savePictures(user, chat, raw);
    } catch (e) {
      return bad(reply, e);
    }
    // The previous answer still runs (a nudge or retry of the old task): it stops, this message is the new intent.
    // R41: a "stop" message is the user's Stop: it also ends the picture jobs that outlived their turn.
    const stopWord = isStopMessage(text);
    // R68: a message while the answer still runs never stops it (a chat switch or a reconnect left the page thinking it
    // was idle, and the next message stopped a running turn): it waits in this chat's line on the server, and the stream
    // follows the running answer; the message goes out as soon as it ends. Only Stop or a stop word stops it.
    if (!stopWord && running.has(chat.id)) {
      addToQueue(chat.id, { text, images, files, ...(marks && { marks }) });
      if (!running.has(chat.id)) void drainQueue(user, chat.id);
      return attachLive(reply, chat.id, { type: 'queued', queue: listQueue(chat.id) });
    }
    await stopRunningTurn(chat.id, 15_000, stopWord ? 'user' : 'new-message');
    if (stopWord) stopChatWork(chat.id, stopReason('user'));
    // R242: a long chat is summed up inside the turn (with its progress on the screen), or was already after the last answer.
    tidying.get(chat.id)?.abort();
    const history = agentHistory(listMessages(user.id, chat.id));
    // R184: said in conversation mode: stored on the message (the model answers for the ear; r188 gives it the GPU first).
    const meta = { ...(files.length && { files }), ...(marks && { marks }), ...(isSpoken(body.spoken) && { saidAloud: true }) };
    const userMsg = appendMessage(user.id, chat.id, { role: 'user', text, ...(images.length && { images }), ...(Object.keys(meta).length && { meta }) });
    return streamTurn(req, reply, getChat(user.id, chat.id), userMsg, history);
  });

  /**
   * R59: one file from the PC for a message (dropped, pasted, or picked with + / "+ File"). Body: {name, data: base64}.
   * Saved in the chat's own files; the reply ({path, name, size}) goes with the next turn as `files`.
   */
  app.post('/api/chats/:id/files', { preHandler: requireUser, bodyLimit: Math.ceil(CHAT_FILE_MAX * 1.4) + 4096 }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { name?: unknown; data?: unknown };
    try {
      const chat = seeChat(user, id);
      const b64 = String(body.data ?? '').replace(/^data:[^,]*,/, '');
      if (!b64) return reply.code(400).send({ error: 'Send the file as {name, data} (base64)' });
      return saveChatFile(user.id, chat, String(body.name ?? 'file'), Buffer.from(b64, 'base64'));
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * Try again: drops the answer(s) after a user message and runs that message again.
   * Body: {messageId?} = the user message to answer again; default the last one.
   */
  app.post('/api/chats/:id/retry', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const want = String(((req.body ?? {}) as { messageId?: unknown }).messageId ?? '');
    try {
      const chat = seeChat(user, id);
      // R68: never a second turn on the same chat (it took over the first one's live view and Stop).
      if (running.has(chat.id)) return reply.code(409).send({ error: 'This chat is still answering: wait until it is done, or press Stop' });
      const all = listMessages(user.id, chat.id);
      const idx = want ? all.findIndex((m) => m.id === want && m.role === 'user') : all.map((m) => m.role).lastIndexOf('user');
      if (idx < 0) return reply.code(404).send({ error: 'No message to answer again' });
      if (idx + 1 < all.length) deleteMessagesFrom(user.id, chat.id, all[idx + 1].id);
      return streamTurn(req, reply, chat, all[idx], agentHistory(all.slice(0, idx)));
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * R77: edit a message you sent. Body: {text, images?, files?} — images: kept picture paths and/or new ones (data URL,
   * link); files: kept and/or new chat files. A running answer is stopped first (saved, then kept with the old version);
   * the edited message and everything after it become an earlier version on the new message ("1/2 ‹ ›"), facts the
   * code caught from those answers leave the chat memory again, and the new text is answered (streamed like a turn).
   */
  app.post('/api/chats/:id/messages/:mid/edit', { preHandler: requireUser, bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const user = req.user!;
    const { id, mid } = req.params as { id: string; mid: string };
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown; files?: unknown; marks?: unknown };
    let text = String(body.text ?? '').trim();
    const raw = Array.isArray(body.images) ? (body.images as unknown[]).filter((x) => typeof x === 'string').map(String) : [];
    let chat: Chat;
    let images: string[];
    let files: ChatFile[];
    let marks: ReturnType<typeof bodyMarks>;
    try {
      chat = seeChat(user, id);
      // R159: the edited message keeps its marks unless new ones are sent (null drops them).
      marks = body.marks === undefined ? listMessages(user.id, chat.id).find((m) => m.id === mid)?.meta?.marks : bodyMarks(body.marks, chat.id);
      if (marks && !text) text = MARKS_DEFAULT_TEXT;
      files = messageFiles(user, chat, body.files);
      if (!text && !raw.length && !files.length) return reply.code(400).send({ error: 'Send some text (or a picture or file)' });
      planEdit(listMessages(user.id, chat.id), mid); // a wrong message fails before anything stops
      cancelUnload(chat.id);
      images = await savePictures(user, chat, raw);
    } catch (e) {
      return bad(reply, e);
    }
    editing.add(chat.id);
    try {
      // The answer still running (to this message or a later one) stops cleanly and is saved, then moves with the old
      // version. Picture jobs that outlived their turn stop too.
      await stopRunningTurn(chat.id, 15_000, 'edit');
      stopChatWork(chat.id, stopReason('edit'));
      const all = listMessages(user.id, chat.id);
      const plan = planEdit(all, mid);
      if (plan.forget.length) {
        try {
          forgetCaughtLines(user.id, chat.lock === 'unlocked' ? 'unlocked' : 'locked', plan.forget);
        } catch (e) {
          logError({ source: 'server', message: `Chat edit: taking back old memory lines: ${(e as Error).message}`, userId: user.id });
        }
      }
      deleteMessagesFrom(user.id, chat.id, mid);
      const userMsg = appendMessage(user.id, chat.id, {
        role: 'user',
        text,
        ...(images.length && { images }),
        meta: { ...(files.length && { files }), ...(marks && { marks }), versions: plan.versions, editedAt: new Date().toISOString() },
      });
      const turn = streamTurn(req, reply, getChat(user.id, chat.id), userMsg, agentHistory(all.slice(0, plan.index)));
      editing.delete(chat.id);
      return await turn;
    } catch (e) {
      editing.delete(chat.id);
      if (reply.sent || reply.raw.headersSent) return reply;
      return bad(reply, e);
    }
  });

  /**
   * Continue: picks up an answer that stopped, failed, ran out of steps or was cut off by a restart. Unlike retry it
   * keeps that answer and its results (files, pictures, tool results); a new turn ("▶ Continue") gets a summary of what
   * was done and does only what is left. Body: {messageId?} = the assistant answer to continue; default the last one.
   */
  app.post('/api/chats/:id/continue', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const want = String(((req.body ?? {}) as { messageId?: unknown }).messageId ?? '');
    const auto = ((req.body ?? {}) as { auto?: unknown }).auto === true;
    try {
      return await continueChat(user, id, want, auto, req, reply);
    } catch (e) {
      if (e instanceof ContinueError) return reply.code(e.code).send({ error: e.message });
      return bad(reply, e);
    }
  });
}
