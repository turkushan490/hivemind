import { isUnlocked } from '../services/unlock.js';
import { ownsHiveBotChat } from '../services/hivebotChats.js';
import { binLog, byWhat, emptyHiveBotBin, purgeHiveBotChat, restoreHiveBotChat } from '../services/chatBin.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, requireUser } from './auth.js';
import {
  cleanDevice,
  deleteChat,
  findChat,
  getChat,
  KINDS,
  listHiveBotChats,
  openOnDevice,
  recordChatTurn,
  robotLocked,
  startNewChat,
  updateChat,
  archivedFilterOf,
  type ChatKind,
} from '../services/hivebotChats.js';
import { hiveBotNightDeps, hiveBotNightRunning, hiveBotNightSettings, runHiveBotNight, setHiveBotNight } from '../services/hivebotNight.js';
import { withGpuClass } from '../services/gpuPriority.js';
import { MARKS_DEFAULT_TEXT, SPOKEN_LANGUAGES, type HiveBotEvent } from '@hivemind/shared';
import { addAnswerEvents, agentChatOf, chatForMessage, chatOfMessageId, closeInterruptedHiveBotTurns, storedMessages, type SentAlong } from '../services/hivebotChatStore.js';
import { chatFolderSummary, deleteChatFolderFile, listChatFolder, removeChatFolder } from '../services/chatFolder.js';
import { saveChatFile } from '../services/chatFiles.js';
import { bodyMarks } from '../agent/model3dMarks.js';
import { PREF_DESCRIPTION, PREF_FILE, PREF_NAME, withPref } from '../agent/picturePrefs.js';
import { prefFromVote, voteNote } from '../agent/pictureVotes.js';
import { imageEventOf, matchPicture, picturePaths } from '../agent/voteMatch.js';
import { defaultChatDeps } from '../agent/chatAgentDeps.js';
import { messageFiles, savePictures } from './chats.js';
import type { HiveBotChat } from '../services/hivebotChats.js';
import { setSpokenLanguage, spokenLanguage } from '../services/hivebotCheck.js';
import { callerUnlocked, cloudAllowed, followHiveBotTurn, hivebotMessage, resumeInterruptedHiveBotTurns, resumeQueuedHiveBotMessages, titleRecordedTurn, runningRows, setCloudAllowed, stopHiveBotTurn, whereItStopped, type HiveBotCaller } from '../services/hivebotTurn.js';

/** R187: a robot's message keeps the old small body unless its chat is unlocked for that robot (pictures go along then). */
export const ROBOT_BODY_MAX = 64 * 1024;
/** A locked robot's big body is refused before it is read. */
async function robotBodyGate(req: FastifyRequest, reply: FastifyReply) {
  const len = Number(req.headers['content-length'] ?? 0);
  if (len <= ROBOT_BODY_MAX && !req.headers['transfer-encoding']) return;
  const robot = authenticate(req)?.scope?.robot;
  if (robot && robotLocked(robot)) return reply.code(413).send({ error: `A locked robot may send at most ${ROBOT_BODY_MAX / 1024} KB` });
}

/**
 * R173: HiveBot chats (services/hivebotChats.ts), strictly apart from the own chats (/api/chats). The robot and the
 * Windows app send each question and answer to /turn (a /v1 call with hivemind_vars.session records itself). A robot
 * token may use turn, new, open and the two GETs (scope.ts ROBOT_ROUTES); a locked call (locked: true, or a robot whose
 * last heartbeat is not a fresh "unlocked") may only see guest chats.
 */

type Body = Record<string, unknown>;
const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
const yes = (v: unknown) => v === true || v === 'true' || v === '1';
const no = (v: unknown) => v === false || v === 'false' || v === '0';
/** Locked: the caller says so, or it is a robot that did not just say it is unlocked. The caller can only make it stricter. */
const lockedOf = (req: FastifyRequest, flag: unknown) => yes(flag) || robotLocked(req.user!.scope?.robot);
/** The device: what the caller sends, else (a robot) the robot itself. */
const deviceOf = (req: FastifyRequest, v: unknown) => cleanDevice(v) || (req.user!.scope?.robot ? `robot-${req.user!.scope.robot}` : '');
const LOCKED = 'Locked: only guest chats can be opened';
/** R180: who asks, for the agent runner (the lock is asked again during a turn). */
const callerOf = (req: FastifyRequest, locked: boolean): HiveBotCaller => ({ ownerId: req.user!.id, ...(req.user!.scope?.robot && { robotId: req.user!.scope.robot }), locked });
const MODES = ['talk', 'agent', 'auto'] as const;

/** An SSE stream on the raw reply; the turn goes on when the client leaves. */
function sse(reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let closed = false;
  res.on('close', () => (closed = true));
  const ping = setInterval(() => !closed && res.write(': working\n\n'), 10_000);
  return {
    send: (e: HiveBotEvent) => {
      if (!closed) res.write(`data: ${JSON.stringify(e)}\n\n`);
    },
    end: () => {
      clearInterval(ping);
      if (!closed) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
      closed = true;
    },
  };
}

/**
 * R187: pictures, files and 3D marks sent with a message into an unlocked HiveBot chat, checked as in the own chats.
 * Pictures: data URLs or the owner's own files only (no links fetched by the server). Files: only this chat's folder.
 */
async function alongOf(req: FastifyRequest, chat: HiveBotChat, b: Body): Promise<SentAlong | undefined> {
  if (chat.lock !== 'unlocked') return undefined;
  const asChat = agentChatOf(chat);
  const raw = Array.isArray(b.images) ? b.images.filter((x): x is string => typeof x === 'string' && !/^https?:/i.test(x)) : [];
  const images = raw.length ? await savePictures(req.user!, asChat, raw) : [];
  const files = messageFiles(req.user!, asChat, b.files);
  const marks = bodyMarks(b.marks, chat.id);
  return images.length || files.length || marks ? { ...(images.length && { images }), ...(files.length && { files }), ...(marks && { marks }) } : undefined;
}

function fail(reply: FastifyReply, e: unknown) {
  const code = (e as { statusCode?: number }).statusCode;
  if (!code) throw e;
  return reply.code(code).send({ error: (e as Error).message });
}

export function hivebotChatRoutes(app: FastifyInstance) {
  // R180: answers cut off by a restart become stopped (the chat stays complete; "go on" continues the work).
  try {
    const skip = runningRows();
    closeInterruptedHiveBotTurns((id) => skip.has(id));
  } catch {}
  // R187: messages that waited behind an answer when HiveMind stopped run now (after the routes are up).
  // R302: first the answers the restart cut off, then what waited behind them.
  setImmediate(() => {
    void resumeInterruptedHiveBotTurns().catch(() => {});
    void resumeQueuedHiveBotMessages().catch(() => {});
  });

  /**
   * R180 C1: one message into a HiveBot chat → a stream (SSE) of ChatEvents plus `speak` lines (HiveBotEvent).
   * {device, kind, chatId?, character, text, mode: talk|agent|auto, guest?, locked?, messageId?}. The work goes on when
   * the client leaves; GET …/:id/live joins again. A locked caller only ever gets a locked chat, which only talks.
   */
  // R187: room for pictures sent along (as in the own chats: up to 8, each under 15 MB).
  app.post('/api/hivebot/chats/message', { onRequest: robotBodyGate, preHandler: requireUser, bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
    const b = bodyOf(req);
    const device = deviceOf(req, b.device);
    let text = typeof b.text === 'string' ? b.text.trim().slice(0, 20_000) : '';
    if (!device) return reply.code(400).send({ error: 'Send { device } (which robot, app or tab this is)' });
    const sendsAlong = (Array.isArray(b.images) && b.images.length > 0) || (Array.isArray(b.files) && b.files.length > 0) || (b.marks !== undefined && b.marks !== null);
    // Marks alone: the same default sentence as the own chats (the user's own request, not an answer).
    if (!text && b.marks) text = MARKS_DEFAULT_TEXT;
    if (!text && sendsAlong) text = 'Look at what I sent.';
    if (!text) return reply.code(400).send({ error: 'Send { text }' });
    const mode = MODES.includes(b.mode as (typeof MODES)[number]) ? (b.mode as (typeof MODES)[number]) : 'auto';
    const kind: ChatKind = req.user!.scope?.robot ? 'robot' : KINDS.includes(b.kind as ChatKind) ? (b.kind as ChatKind) : 'pc';
    const guest = yes(b.guest) || lockedOf(req, b.locked);
    const owner = req.user!.id;
    const messageId = typeof b.messageId === 'string' && b.messageId.trim() ? b.messageId.trim().slice(0, 100) : undefined;
    const character = typeof b.character === 'string' && b.character.trim() ? b.character.trim().slice(0, 30).toLowerCase() : undefined;
    let chatId = typeof b.chatId === 'string' && b.chatId ? b.chatId : undefined;
    // A retry without chatId goes to the chat the first try went to.
    if (!chatId && messageId) chatId = chatOfMessageId(owner, messageId);
    // R299: sent from an empty new chat on the page: not the chat this device had last.
    if (!chatId && yes(b.newChat)) startNewChat(owner, device);
    let target;
    try {
      target = chatForMessage(owner, { device, kind, chatId, guest, character, firstText: text });
    } catch (e) {
      return fail(reply, e);
    }
    // R187: a robot whose chat is not unlocked for it keeps the old small body.
    const robotId = req.user!.scope?.robot;
    if (robotId && !(target.chat.lock === 'unlocked' && callerUnlocked(callerOf(req, guest)))) {
      const size = Number(req.headers['content-length'] ?? 0) || Buffer.byteLength(JSON.stringify(b));
      if (size > ROBOT_BODY_MAX) return reply.code(413).send({ error: `This chat is not unlocked for the robot: at most ${ROBOT_BODY_MAX / 1024} KB` });
    }
    // R187: a robot's text is spoken (unless it says otherwise); others say so with spoken: true.
    const spoken = robotId ? !no(b.spoken) : yes(b.spoken);
    // R302: what the robot knows right now (battery, base, distance): only for this turn, never in a locked talk.
    const context = typeof b.context === 'string' ? b.context.trim().slice(0, 8000) : '';
    let along: SentAlong | undefined;
    if (sendsAlong) {
      if (target.chat.lock !== 'unlocked') return reply.code(403).send({ error: 'A locked guest talk can only talk: pictures and files are not taken' });
      try {
        along = await alongOf(req, target.chat, b);
      } catch (e) {
        return reply.code((e as { statusCode?: number }).statusCode ?? 400).send({ error: (e as Error).message });
      }
    }
    const out = sse(reply);
    try {
      await hivebotMessage({ caller: callerOf(req, guest), chat: target.chat, isNew: target.isNew, text, character, mode, messageId, ...(along && { along }), ...(spoken && { spoken: true }), ...(context && { context }), send: out.send });
    } catch (e) {
      out.send({ type: 'error', message: (e as Error).message });
    } finally {
      out.end();
    }
    return reply;
  });

  /** R180: join the running answer of a chat again (what it did so far, then live). Nothing runs → 204. */
  app.get('/api/hivebot/chats/:id/live', { preHandler: requireUser }, async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const got = getChat(req.user!.id, (req.params as { id: string }).id, { last: 1 });
    if (!got) return reply.code(404).send({ error: 'No such HiveBot chat' });
    const locked = lockedOf(req, q.locked);
    if (!got.chat.guest && locked) return reply.code(403).send({ error: LOCKED });
    let out: ReturnType<typeof sse> | undefined;
    let off: (() => void) | undefined;
    await new Promise<void>((resolve) => {
      off = followHiveBotTurn(got.chat.id, callerOf(req, locked), (e) => {
        if (!e) return resolve();
        out ??= sse(reply);
        out.send(e);
      });
      if (!off) resolve();
      else req.raw.on('close', resolve);
    });
    off?.();
    if (!out) return reply.code(204).send();
    out.end();
    return reply;
  });

  /** R180: stop the running answer of a chat (saved as stopped). */
  app.post('/api/hivebot/chats/:id/stop', { preHandler: requireUser }, async (req, reply) => {
    const got = getChat(req.user!.id, (req.params as { id: string }).id, { last: 1 });
    if (!got) return reply.code(404).send({ error: 'No such HiveBot chat' });
    if (!got.chat.guest && lockedOf(req, bodyOf(req).locked)) return reply.code(403).send({ error: LOCKED });
    return { stopped: stopHiveBotTurn(got.chat.id) };
  });

  /** R180: Settings → HiveBot chats (the owner on his own screen; tokens are refused by scope.ts). */
  // R191: nightMemory = HiveMind makes memory from the HiveBot chats at night (HiveBot's own night memory sort stops
  // then). night = the owner's settings and the last runs; a token (the robot, the app) only gets cloud and nightMemory.
  const settingsOf = (req: FastifyRequest) => {
    const n = hiveBotNightSettings(req.user!.id);
    const base = { cloud: cloudAllowed(req.user!.id), nightMemory: n.mode !== 'off' };
    if (req.user!.scope) return base;
    return { ...base, speaks: spokenLanguage(req.user!.id) ?? '', night: { mode: n.mode, archiveDays: n.archiveDays, running: hiveBotNightRunning() === req.user!.id, log: n.log.slice(0, 5) } };
  };
  app.get('/api/hivebot/chats/settings', { preHandler: requireUser }, async (req) => settingsOf(req));
  /** {cloud?: boolean, speaks?: a language's English name ('' = the message's own; R302), night?: {mode?: archive | memory | off, archiveDays?: 1..3650}} */
  app.put('/api/hivebot/chats/settings', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Only the owner can change this' });
    const b = bodyOf(req);
    const night = b.night && typeof b.night === 'object' ? (b.night as Body) : undefined;
    const speaks = typeof b.speaks === 'string' && (!b.speaks || Object.values(SPOKEN_LANGUAGES).includes(b.speaks)) ? b.speaks : undefined;
    if (typeof b.cloud !== 'boolean' && !night && speaks === undefined) return reply.code(400).send({ error: 'Send { cloud: true | false } and/or { night: { mode, archiveDays } }' });
    try {
      if (night) setHiveBotNight(req.user!.id, { mode: night.mode, archiveDays: night.archiveDays });
    } catch (e) {
      return fail(reply, e);
    }
    if (typeof b.cloud === 'boolean') setCloudAllowed(req.user!.id, b.cloud);
    if (speaks !== undefined) setSpokenLanguage(req.user!.id, speaks || undefined);
    return settingsOf(req);
  });
  /**
   * R191: run the night work for HiveBot chats now (owner only): memory from the chats up to last midnight, then the
   * archive as set. It runs in the background (night GPU class); ?wait=1 waits for the result.
   */
  app.post('/api/hivebot/chats/night/run', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Only the owner can start this' });
    if (hiveBotNightRunning()) return reply.code(409).send({ error: 'It is running already' });
    const owner = req.user!.id;
    const run = async () => withGpuClass('night', async () => runHiveBotNight(owner, await hiveBotNightDeps(owner), 'now'), 'the HiveBot chat memory run');
    if (yes((req.query as Record<string, unknown> | undefined)?.wait)) {
      try {
        return { log: await run() };
      } catch (e) {
        return fail(reply, e);
      }
    }
    void run().catch(() => {});
    return reply.code(202).send({ started: true });
  });
  /** One question and its answer: {device, kind, character, question, answer, guest?, turnId?, chatId?} → {chatId, title, isNew}. */
  app.post('/api/hivebot/chats/turn', { preHandler: requireUser, bodyLimit: 256 * 1024 }, async (req, reply) => {
    const b = bodyOf(req);
    const device = deviceOf(req, b.device);
    const question = typeof b.question === 'string' ? b.question : '';
    const answer = typeof b.answer === 'string' ? b.answer : '';
    if (!device) return reply.code(400).send({ error: 'Send { device } (which robot, app or tab this is)' });
    if (!question.trim() || !answer.trim()) return reply.code(400).send({ error: 'Send { question, answer } (a skipped sentence is not saved)' });
    const kind: ChatKind = req.user!.scope?.robot ? 'robot' : KINDS.includes(b.kind as ChatKind) ? (b.kind as ChatKind) : 'pc';
    try {
      const kept = recordChatTurn(req.user!.id, {
        device,
        kind,
        character: typeof b.character === 'string' ? b.character : undefined,
        question,
        answer,
        // A locked robot only ever talks as a guest.
        guest: yes(b.guest) || yes(b.locked) || robotLocked(req.user!.scope?.robot),
        turnId: typeof b.turnId === 'string' ? b.turnId : undefined,
        chatId: typeof b.chatId === 'string' && b.chatId ? b.chatId : undefined,
      });
      void titleRecordedTurn(req.user!.id, kept.chatId, question);
      return kept;
    } catch (e) {
      return fail(reply, e);
    }
  });

  /** {device}: the next turn of this device starts a new chat. */
  app.post('/api/hivebot/chats/new', { preHandler: requireUser }, async (req, reply) => {
    const device = deviceOf(req, bodyOf(req).device);
    if (!device) return reply.code(400).send({ error: 'Send { device }' });
    startNewChat(req.user!.id, device);
    return { ok: true };
  });

  /**
   * {device, chatId?, query?, last?, locked?} → {chat, messages}; it becomes the device's current chat. With query: one
   * clear best is opened, several about equal → {candidates} (max 3), none → 404.
   */
  app.post('/api/hivebot/chats/open', { preHandler: requireUser }, async (req, reply) => {
    const b = bodyOf(req);
    const device = deviceOf(req, b.device);
    if (!device) return reply.code(400).send({ error: 'Send { device }' });
    const locked = lockedOf(req, b.locked);
    const last = Number(b.last) > 0 ? Number(b.last) : undefined;
    const owner = req.user!.id;
    let chatId = typeof b.chatId === 'string' ? b.chatId : '';
    if (!chatId) {
      const query = typeof b.query === 'string' ? b.query.trim() : '';
      if (!query) return reply.code(400).send({ error: 'Send { chatId } or { query }' });
      const found = findChat(owner, query, { guestOnly: locked });
      if (found.candidates) return { candidates: found.candidates.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })) };
      if (!found.best) return reply.code(404).send({ error: 'No HiveBot chat matches that' });
      chatId = found.best.id;
    }
    const chat = getChat(owner, chatId, { last: 1 });
    if (!chat) return reply.code(404).send({ error: 'No such HiveBot chat' });
    if (locked && !chat.chat.guest) return reply.code(403).send({ error: LOCKED });
    const opened = openOnDevice(owner, device, chatId, last);
    if (!opened) return reply.code(404).send({ error: 'No such HiveBot chat' });
    // R180 C4: with events and meta; with speak: one spoken sentence about where it stopped (written by the talk model).
    const messages = storedMessages(chatId, last ?? 50);
    if (!yes(b.speak)) return { ...opened, messages };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort('slow'), 15_000);
    const spoken = await whereItStopped(owner, opened.chat, typeof b.character === 'string' ? b.character.toLowerCase() : opened.chat.character, ctl.signal).finally(() => clearTimeout(timer));
    return { ...opened, messages, ...(spoken && { spoken }) };
  });

  /**
   * ?q=&character=&guest=1|0&limit=&before=&archived=0|1|all — newest first, pinned ones on top of the first page.
   * R191: archived=0 (default) the daily list, 1 the archive, all both. q searches titles, message texts and the names
   * of what was made; each hit has `snippet` (a short piece around the match) and `found` (title | text | made).
   */
  app.get('/api/hivebot/chats', { preHandler: requireUser }, async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const guest = yes(q.guest) ? true : no(q.guest) ? false : undefined;
    if (lockedOf(req, q.locked) && guest !== true) return reply.code(403).send({ error: 'Locked: only guest chats can be listed (guest=1)' });
    return listHiveBotChats(req.user!.id, {
      q: q.q,
      character: q.character,
      guest,
      limit: Number(q.limit) || undefined,
      before: Number(q.before) || undefined,
      archived: archivedFilterOf(q.archived),
    });
  });

  /** One chat with its messages (?last= the last n). */
  app.get('/api/hivebot/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const got = getChat(req.user!.id, (req.params as { id: string }).id, { last: Number(q.last) > 0 ? Number(q.last) : undefined });
    if (!got) return reply.code(404).send({ error: 'No such HiveBot chat' });
    if (!got.chat.guest && lockedOf(req, q.locked)) return reply.code(403).send({ error: LOCKED });
    // R180: messages with the agent's events, meta and status (files, pictures, what it did).
    return { chat: got.chat, messages: storedMessages(got.chat.id, Number(q.last) > 0 ? Number(q.last) : undefined) };
  });

  /** {title?, pinned?, archived?} (R191: archived true = into the archive, false = back in the list; never deletes) */
  app.patch('/api/hivebot/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = updateChat(req.user!.id, (req.params as { id: string }).id, bodyOf(req));
      return chat ? { chat } : reply.code(404).send({ error: 'No such HiveBot chat' });
    } catch (e) {
      return fail(reply, e);
    }
  });

  /** A delete puts the chat in the bin (messages and files stay); a running answer is stopped first. */
  app.delete('/api/hivebot/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (ownsHiveBotChat(req.user!.id, id)) stopHiveBotTurn(id);
    if (!deleteChat(req.user!.id, id, byWhat(req.user!))) return reply.code(404).send({ error: 'No such HiveBot chat' });
    return { ok: true, bin: true };
  });
  // The bin: only the owner on the page, never a token, the robot or an agent. It is never emptied by itself.
  const ownerOnly = (req: FastifyRequest, reply: FastifyReply) => (req.user!.scope ? (reply.code(403).send({ error: 'Only the owner can do this, on the page' }), false) : true);
  app.get('/api/hivebot/bin', { preHandler: requireUser }, async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    return { ...listHiveBotChats(req.user!.id, { bin: true, limit: 200 }), log: binLog(req.user!.id, isUnlocked(req.user!)) };
  });
  app.post('/api/hivebot/bin/:id/restore', { preHandler: requireUser }, async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    return restoreHiveBotChat(req.user!.id, (req.params as { id: string }).id, 'the page') ? { ok: true } : reply.code(404).send({ error: 'Not in the bin' });
  });
  app.delete('/api/hivebot/bin/:id', { preHandler: requireUser }, async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    return purgeHiveBotChat(req.user!.id, (req.params as { id: string }).id, 'the page') ? { ok: true } : reply.code(404).send({ error: 'Not in the bin' });
  });
  app.delete('/api/hivebot/bin', { preHandler: requireUser }, async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    return { deleted: emptyHiveBotBin(req.user!.id, 'the page') };
  });


  /**
   * R187: a HiveBot chat's own files (pictures, 3D models, uploads), as the own chats' "Chat files". Only the owner on
   * his own screen (tokens are refused by scope.ts), never a locked caller for an unlocked chat.
   */
  const ownChat = (req: FastifyRequest, reply: FastifyReply) => {
    const got = getChat(req.user!.id, (req.params as { id: string }).id, { last: 1 });
    if (!got) return void reply.code(404).send({ error: 'No such HiveBot chat' });
    if (req.user!.scope) return void reply.code(403).send({ error: 'Only the owner can open the files of a HiveBot chat' });
    if (!got.chat.guest && lockedOf(req, (req.query as Record<string, unknown> | undefined)?.locked)) return void reply.code(403).send({ error: LOCKED });
    return got.chat;
  };
  /**
   * R187: 👍/👎 on a picture of a HiveBot chat ({path, vote: up | down | none, why?}), as in the own chats: kept on the
   * answer that made it (the agent reads votes from its history) and in the picture preferences of the locked space
   * (what the agent of a HiveBot chat sees). Owner only.
   */
  app.post('/api/hivebot/chats/:id/pictures/vote', { preHandler: requireUser }, async (req, reply) => {
    const chat = ownChat(req, reply);
    if (!chat) return reply;
    const b = bodyOf(req);
    const vote = b.vote === 'up' || b.vote === 'down' || b.vote === 'none' ? b.vote : undefined;
    const path = typeof b.path === 'string' ? b.path : '';
    const why = vote === 'down' && typeof b.why === 'string' && b.why.trim() ? b.why.trim().slice(0, 200) : undefined;
    if (!vote || !path) return reply.code(400).send({ error: 'Send {path, vote: "up" | "down" | "none"}' });
    let img: ReturnType<typeof imageEventOf>;
    let found = false;
    for (const m of [...storedMessages(chat.id, 200)].reverse()) {
      if (m.role !== 'assistant') continue;
      const hit = matchPicture(path, picturePaths(m.events, m.meta?.images));
      if (!hit) continue;
      addAnswerEvents(m.id, [{ type: 'vote', path: hit, vote, ...(why && { why }) }]);
      img = imageEventOf(m.events, hit);
      found = true;
      break;
    }
    if (!found) return reply.code(404).send({ error: 'That picture is not in this HiveBot chat' });
    let saved: string | undefined;
    const pref = vote === 'none' ? undefined : prefFromVote({ vote, recipe: img?.recipe, prompt: img?.prompt, why });
    const mem = defaultChatDeps().chatMemory;
    if (pref && mem && vote !== 'none') {
      try {
        const text = mem.read(req.user!.id, 'locked', PREF_FILE);
        mem.save(req.user!.id, 'locked', { name: PREF_NAME, description: PREF_DESCRIPTION, body: withPref(text, { ...pref, date: new Date().toISOString().slice(0, 10) }) });
        saved = voteNote({ vote, recipe: img?.recipe, why });
      } catch {
        /* the vote stays on the picture even when the memory cannot be written */
      }
    }
    return { ok: true, vote, ...(why && { why }), ...(saved && { saved }) };
  });

  app.get('/api/hivebot/chats/:id/files', { preHandler: requireUser }, async (req, reply) => {
    const chat = ownChat(req, reply);
    if (!chat) return reply;
    return { files: listChatFolder(chat.id), ...chatFolderSummary(chat.id) };
  });
  app.delete('/api/hivebot/chats/:id/files', { preHandler: requireUser }, async (req, reply) => {
    const chat = ownChat(req, reply);
    if (!chat) return reply;
    try {
      deleteChatFolderFile(chat.id, String((req.query as { path?: string }).path ?? ''));
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 400).send({ error: (e as Error).message });
    }
    return { ok: true, ...chatFolderSummary(chat.id) };
  });
  /** One file from the PC for the next message ({name, data: base64}); a guest talk takes none. */
  app.post('/api/hivebot/chats/:id/files', { preHandler: requireUser, bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
    const chat = ownChat(req, reply);
    if (!chat) return reply;
    if (chat.lock !== 'unlocked') return reply.code(403).send({ error: 'A locked guest talk can only talk: files are not taken' });
    const b = bodyOf(req);
    const b64 = String(b.data ?? '').replace(/^data:[^,]*,/, '');
    if (!b64) return reply.code(400).send({ error: 'Send the file as {name, data} (base64)' });
    try {
      return saveChatFile(req.user!.id, agentChatOf(chat), String(b.name ?? 'file'), Buffer.from(b64, 'base64'));
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 400).send({ error: (e as Error).message });
    }
  });
}
