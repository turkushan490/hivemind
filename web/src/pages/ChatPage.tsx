import type { OnRate } from '../chat/RateAnswer';
import type { Chat, ChatArtifact, ChatAttachment, ChatEvent, ChatFile, ChatLock } from '@hivemind/shared';
import { fileSizeLabel, LIVE_KEEP_RUNNING, LiveJoin, marksChipLabel, MARKS_DEFAULT_TEXT, votesOf, type Model3dMarks, type PictureVote } from '@hivemind/shared';
import { Model3dHost } from '../chat/Model3dHost';
import { chatModels } from '../chat/model3d';
import { clearPaint, setChatCards, setMarksDraft, useMarksDraft } from '../chat/model3dView';
import { fileGlyph, sortFiles, uploadChatFile } from '../chat/attachFiles';
import { loadDraft, saveDraft, shouldReattach, stopTooSoon, type TurnEnd } from '../chat/turnLife';
import { CHAT_BEHAVIORS, CHAT_MODES, chatBehaviorOf, chatModeOf, RESTART_STOP, asksUser, isStopMessage, turnUnfinished } from '@hivemind/shared';
import { AgentPanel } from '../chat/AgentPanel';
import { UsagePanel } from '../chat/UsagePanel';
import { ChatFilesPanel } from '../chat/ChatFilesPanel';
import { deleteFolderLine, inChatFolder, inProject, loadChatFolder } from '../chat/chatFolder';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../notify';
import { useOnUnlockFlip, useUnlock } from '../unlock';
import { useIsPhone } from '../phone';
import { useStored } from '../stored';
import { MicButton, speech, useChatVoice } from '../voice';
import { ChatVoiceControls } from '../chat/talk/ChatVoiceControls';
import { TalkView } from '../chat/talk/TalkView';
import { useAutoRead, useReadAlong } from '../chat/talk/readAlong';
import { answerSoFar } from '../chat/hivebotChatApi';
import { fileUrl } from '../components/AnswerView';
import { AttachMenu, KINDS, ModelChooser, type AttachKind } from '../chat/AttachMenu';
import { leadingWays, skillWay, slashAt, waysOn, withWay, type SlashWay } from '../chat/slashWords';
import { TurnView } from '../chat/TurnView';
import { GpuNotice } from '../chat/GpuAlert';
import { UserMessage, type EditedMessage } from '../chat/UserMessage';
import { ScrollDown } from '../components/Motion';
import { canEdit, lastEditable, shownMessages } from '../chat/editMessage';
import { ExportMenu, MapButton, PanelToggle, PhoneMoreMenu, TrashButton } from '../chat/ChatHeaderActions';
import { ShareButton } from '../chat/ShareButton';
import { ChatJobsPanel } from '../chat/ChatJobsPanel';
import { HiveBotChatView } from '../chat/HiveBotChatView';
import { ExternChats } from '../chat/ExternChats';
import { CHAT_PAGE_DEVICE, loadHiveBotChat, saveHiveBotChat, stillOpen, loadListMode, saveListMode, type ListMode } from '../chat/hivebotChatApi';
import { api } from '../api';
import { HIVEBOT_LOOK, HiveBotChatList } from './HiveBotChatList';
import {
  createChat,
  deleteChat,
  getChat,
  attachTurn,
  compactChat,
  listChats,
  patchChat,
  restoreChat,
  retryTurn,
  continueTurn,
  runTurn,
  stopTurn,
  trashChat,
  archiveChats,
  getQueue,
  queueMessage,
  unqueueMessage,
  editQueuedMessage,
  editTurn,
  votePicture,
  rateAnswer,
  lastStreamAlive,
  type QueuedMessage,
  type StoredMessage,
  type TurnEvent,
} from '../chat/chatApi';

/** A picture waiting in the message box: a data URL (file, paste) or an http link (dragged out of another tab). */
type Pending = { id: string; src: string };

/** Big pictures are made smaller before sending (the models read ~1 megapixel anyway). */
async function toDataUrl(file: File): Promise<string> {
  const raw = await new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => no(r.error);
    r.readAsDataURL(file);
  });
  if (file.size < 3 * 1024 * 1024 || file.type === 'image/gif') return raw;
  const img = await new Promise<HTMLImageElement>((ok, no) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = no;
    i.src = raw;
  });
  const scale = Math.min(1, 2048 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.92);
}

/** Pictures out of a drop or paste: files first, else a picture link out of the dragged HTML / URL. */
export async function picturesFrom(dt: DataTransfer): Promise<string[]> {
  const files = [...dt.files].filter((f) => f.type.startsWith('image/'));
  if (files.length) return Promise.all(files.map(toDataUrl));
  const html = dt.getData('text/html');
  const src = html && new DOMParser().parseFromString(html, 'text/html').querySelector('img')?.getAttribute('src');
  if (src && /^(https?:|data:image\/)/i.test(src)) return [src];
  const url = (dt.getData('text/uri-list') || dt.getData('text/plain')).split('\n')[0]?.trim();
  if (url && /^https?:\/\/\S+$/i.test(url) && /\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(url)) return [url];
  return [];
}

const GLYPH: Record<string, string> = { ...Object.fromEntries(KINDS.map((k) => [k.kind, k.glyph])), work: '🧭' };
const isLink = (p: string) => p.startsWith('data:') || /^https?:/.test(p);

/**
 * The HiveMind Chat page, laid out like a chat app: chats on the left, the conversation in the middle (only it
 * scrolls; the message box stays at the bottom and is always usable), and on the right what is attached to this
 * chat (model, skills, projects, memory, files, workflows) and what it made.
 */
/** A live answer's stream with no event for this long is attached again when the tab comes back (R30). */
export const STALE_STREAM_MS = 20_000;

/** R113: the last chats opened, shown at once when switching back (the server's copy follows). */
const chatCache = new Map<string, { chat: Chat; messages: StoredMessage[] }>();

export function ChatPage({ active }: { active: boolean }) {
  const phone = useIsPhone();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [trash, setTrash] = useState<Chat[] | null>(null);
  const [showTrash, setShowTrash] = useState(false);
  // Archive chats: pick chats (or all) and move them to Memory → chat-archive.
  const [archivePick, setArchivePick] = useState<Set<string> | null>(null);
  const [filter, setFilter] = useState('');
  const [currentId, setCurrentId] = useStored('chatv2.current', '');
  const [current, setCurrent] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [live, setLive] = useState<ChatEvent[] | null>(null);
  const openId = useRef<string | undefined>(undefined);
  useEffect(() => {
    openId.current = current?.id;
  }, [current]);
  const [busy, setBusy] = useState(false);
  // R68: this chat's waiting messages, kept on the server per chat (they survive switching, reload, a sleeping phone).
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  // R79: "Stop this answer?" — asked only when a message is typed (a Stop click then is most likely a mis-click).
  const [stopAsk, setStopAsk] = useState(false);
  useEffect(() => {
    if (!busy) setStopAsk(false);
  }, [busy]);
  const [input, setInput] = useState('');
  // R77: the message open for editing in place, the version picked per edited message, the message the box edits
  // (after Stop, or ↑ on a phone-less keyboard), and a waiting message being changed.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [viewVer, setViewVer] = useState<Record<string, number>>({});
  const [boxEdit, setBoxEdit] = useState<string | null>(null);
  const [queueEdit, setQueueEdit] = useState<{ id: string; text: string } | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  // R59: files from the PC waiting in the message box (uploaded into the chat's files when the message is sent).
  const [pendingFiles, setPendingFiles] = useState<{ id: string; file: File }[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileChoice, setFileChoice] = useState(false);
  const [menu, setMenu] = useState<{ kind?: AttachKind; search: string; slashStart?: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Chat | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [showLeft, setShowLeft] = useState(!phone);
  // R181: "My chats" | "HiveBot" at the bottom of the chat list (remembered per browser). The two lists never mix.
  const [listMode, setListModeState] = useState<ListMode>(loadListMode);
  // R298: the open HiveBot chat opens again after a reload ("+ New chat" stays a new one).
  const [hbChatId, setHbChatIdState] = useState<string | undefined>(loadHiveBotChat);
  const setHbChatId = useCallback((id?: string) => (saveHiveBotChat(id), setHbChatIdState(id)), []);
  useEffect(() => {
    // Deleted, archived or locked since: an empty new chat instead of an error. No connection: it stays, the view tries again.
    if (hbChatId) void stillOpen(hbChatId).then((ok) => !ok && setHbChatIdState((now) => (now === hbChatId ? (saveHiveBotChat(undefined), undefined) : now)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [hbKey, setHbKey] = useState(0);
  // P7: on a phone the right panel starts closed (it opens as a sheet over the chat); the desktop keeps its choice.
  const [rightStored, setRightStored] = useStored('chatv2.right', true);
  const [rightPhone, setRightPhone] = useState(false);
  const showRight = phone ? rightPhone : rightStored;
  const setShowRight = phone ? setRightPhone : setRightStored;
  const [modelOpen, setModelOpen] = useState(false);
  const [behaviorOpen, setBehaviorOpen] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [myVotes, setMyVotes] = useState<Map<string, { vote: PictureVote; why?: string } | null>>(new Map());
  useEffect(() => setMyVotes(new Map()), [current?.id]);
  const [dragging, setDragging] = useState(false);
  const [height, setHeight] = useState<number>(600);
  const abort = useRef<(() => void) | null>(null);
  /** When the open stream last brought an event (R30: a quiet stream after Alt-Tab is attached again). */
  const lastEventAt = useRef(0);
  // Auto-continue: a turn that stops for a transient reason (GPU busy, out of tool steps, a stall) is picked up again on
  // its own, up to a few times, so picture/game work keeps going without a manual ▶ Continue each time. A manual Stop,
  // and a real question to the user, both block it.
  const AUTO_CONTINUE_MAX = 4;
  const autoChain = useRef(0);
  // Signature of the last turn we auto-continued (text size · tools done · error): if the next turn matches it, the
  // continue made no progress — stop auto-continuing instead of repeating the same failure forever.
  const lastSig = useRef('');
  const userStopped = useRef(false);
  const streamSeq = useRef(0);
  /** The last turn as it was when the chat was opened: never auto-continued (see openChat). */
  const noAutoFor = useRef('');
  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sentAt = useRef(0);
  const messagesRef = useRef<StoredMessage[]>([]);
  const reattachTries = useRef(0);
  const streamRef = useRef<((chat: Chat, start: (onEvent: (ev: TurnEvent) => void) => { done: Promise<TurnEnd>; abort: () => void }) => Promise<void>) | null>(null);
  const [autoWaiting, setAutoWaiting] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const box = useRef<HTMLTextAreaElement>(null);
  const menuKeys = useRef<((key: string) => boolean) | null>(null);
  // R159: marks painted in the 3D view wait above the message box; the 3D view knows this chat's model versions.
  const marksDraft = useMarksDraft(current?.id);
  useEffect(() => {
    if (current) setChatCards(current.id, chatModels(messages));
  }, [current, messages]);
  useEffect(() => {
    if (marksDraft) box.current?.focus();
  }, [marksDraft]);

  // The page fills the window below the top bar; only the conversation scrolls.
  useLayoutEffect(() => {
    if (!active) return;
    const fit = () => root.current && setHeight(Math.max(360, window.innerHeight - root.current.getBoundingClientRect().top - (phone ? 72 : 12)));
    fit();
    const t = setTimeout(fit, 50);
    window.addEventListener('resize', fit);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', fit);
    };
  }, [active, phone, chats === null]);

  // R107: with no chat open the box keeps its text too (it was lost on a reload).
  useEffect(() => {
    if (!currentId) setInput(loadDraft(''));
  }, [currentId]);
  const loadChats = () => listChats().then(setChats).catch(() => setChats([]));
  const loadTrash = () => listChats(true).then(setTrash).catch(() => setTrash([]));
  // R65: unlocked chats are listed only while unlock mode is on; when it goes off, an open unlocked chat closes.
  const unlockState = useUnlock();
  useOnUnlockFlip((on) => {
    void loadChats();
    if (!on && current?.lock === 'unlocked') {
      setCurrent(null);
      setMessages([]);
      setCurrentId('');
      toast('Unlock mode is off: the unlocked chat is closed (it stays private).', 'info');
    }
  });

  useEffect(() => {
    if (active && !chats) void loadChats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Another page made a chat for you ("Use in chat"): list it and open it. A page that mounts later reads chatv2.current.
  const openRef = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (id) openRef.current(id);
    };
    window.addEventListener('hm:open-chat', on);
    return () => window.removeEventListener('hm:open-chat', on);
  }, []);

  useEffect(() => {
    if (!chats || current) return;
    // R69: ?tab=chat&chat=<id> (an earlier chat from a "🧠 used N memories" line) opens that chat.
    const linked = new URLSearchParams(location.search).get('chat');
    const pick = (linked && chats.find((c) => c.id === linked)) || chats.find((c) => c.id === currentId) || chats[0];
    if (pick) void openChat(pick.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats]);

  // Follow the answer while you are at the bottom; scrolled up, it stays where you are.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, live, queue]);
  const onScroll = () => {
    const el = scroller.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  /** Cancel a pending auto-continue (clears the timer; does not by itself block the next one). */
  const cancelAuto = useCallback(() => {
    if (autoTimer.current) {
      clearTimeout(autoTimer.current);
      autoTimer.current = null;
    }
    setAutoWaiting(false);
  }, []);

  /** Stop on the server, so it still saves and sends what it wrote; cut the line only when it doesn't answer. */
  const stop = (hard = false) => {
    // A tap on Stop right after Send is the same tap twice (Send turns into Stop at the same spot): ignored.
    if (!hard && stopTooSoon(sentAt.current)) return;
    // A manual stop is the user taking over: never auto-continue what they stopped.
    userStopped.current = true;
    cancelAuto();
    const cut = abort.current;
    if (!cut) return;
    const id = current?.id;
    // R77 change: Stop only stops — it never opens your last message for editing. Edit is the ✏️ button (or ↑ in an
    // empty box), only when you ask for it.
    if (hard || !id) {
      cut();
      abort.current = null;
      return;
    }
    void stopTurn(id).then(
      (r) => !r.stopped && cut(),
      () => cut(),
    );
    setTimeout(() => abort.current === cut && cut(), 8000);
  };

  /** Leave the shown chat: cut its line (its answer goes on and is saved on the server) and forget its live state now, so
   * nothing of it shows in, or is sent to, the chat being opened. */
  const leaveChat = (next: string) => {
    const cut = abort.current;
    abort.current = null;
    cut?.();
    streamSeq.current++;
    openId.current = next;
    setBusy(false);
    setLive(null);
    setQueue([]);
    setEditingId(null);
    setViewVer({});
    setBoxEdit(null);
    setQueueEdit(null);
    cancelAuto();
  };

  const openChat = async (id: string) => {
    // Leave the shown chat: cut its line (its answer goes on and is saved on the server) and forget its live state now,
    // so nothing of it shows in, or is sent to, the chat being opened.
    leaveChat(id);
    // Opening a chat is a fresh context: allow auto-continue again (e.g. resume a turn the restart cut off).
    autoChain.current = 0;
    userStopped.current = false;
    cancelAuto();
    // R113: a chat opened before shows at once from memory (switching was slow: every switch waited for the whole
    // chat, all thinking and tool steps); the fresh copy from the server replaces it a moment later.
    const seen = chatCache.get(id);
    if (seen) {
      setCurrent(seen.chat);
      setMessages(seen.messages);
      setCurrentId(id);
      stick.current = true;
    }
    try {
      const { chat, messages } = await getChat(id);
      if (openId.current !== id) return; // another chat was clicked meanwhile: that one wins
      // Never an unlocked chat: it must not show again from memory after the screen locks.
      if (chat.lock !== 'unlocked') chatCache.set(id, { chat, messages });
      else chatCache.delete(id);
      if (chatCache.size > 12) chatCache.delete(chatCache.keys().next().value!);
      // A turn that was already over when you open the chat is not picked up on its own (you may have stopped it, or
      // seen it fail): only one cut off by a HiveMind restart is. ▶ Continue or a new message restarts the rest.
      const end = messages.at(-1);
      noAutoFor.current = end?.role === 'assistant' && end.meta?.error !== RESTART_STOP ? end.id : '';
      setCurrent(chat);
      setMessages(messages);
      setCurrentId(id);
      // Each chat keeps its own unsent text.
      setInput(loadDraft(id));
      reattachTries.current = 0;
      setLive(null);
      setQueue([]);
      setModelOpen(false);
      stick.current = true;
      if (phone) setShowLeft(false);
      box.current?.focus();
      // An unanswered last message: the answer may still be running on the server (page reloaded, chat switched).
      if (messages.at(-1)?.role === 'user') void stream(chat, (on) => attachTurn(chat.id, on));
      // R68: the messages waiting for this chat (an idle chat sends the first now: follow it).
      void getQueue(id)
        .then((r) => {
          if (openId.current !== id) return;
          setQueue(r.queue);
          if ((r.running || r.queue.length) && messages.at(-1)?.role !== 'user' && !abort.current)
            setTimeout(() => openId.current === id && !abort.current && void streamRef.current?.(chat, (on) => attachTurn(chat.id, on)), 800);
        })
        .catch(() => undefined);
    } catch {
      void loadChats();
    }
  };

  openRef.current = (id: string) => {
    void loadChats();
    void openChat(id);
  };

  /**
   * R218: "New chat" is one click: every chat is an agent (the ways of working are "/" words). The lock follows the
   * open chat, as before. An open chat that is still new and empty is just focused instead of making another one.
   */
  const making = useRef(false);
  const [opening, setOpening] = useState(false);
  const newChat = async () => {
    if (current && !messages.length && !live && !busy && !queue.length && !current.attachments.length && !pending.length && !pendingFiles.length) {
      if (phone) setShowLeft(false);
      box.current?.focus();
      return;
    }
    if (making.current) return;
    const lock: ChatLock = current?.lock ?? 'locked';
    // R232: until the new chat is there nothing can be sent: a message typed right after the click went to the old chat.
    making.current = true;
    setOpening(true);
    try {
      const chat = await createChat(lock);
      leaveChat(chat.id);
      setCurrent(chat);
      setMessages([]);
      setLive(null);
      setQueue([]);
      setCurrentId(chat.id);
      if (phone) setShowLeft(false);
      box.current?.focus();
      // The list follows on its own: waiting for it kept the old chat open for seconds.
      void loadChats();
    } catch {
      /* toast shown */
    } finally {
      making.current = false;
      setOpening(false);
    }
  };

  /** Streams one turn (new message or retry) into `live`, then folds it into the stored messages. */
  const stream = useCallback(async (chat: Chat, start: (onEvent: (ev: TurnEvent) => void) => { done: Promise<TurnEnd>; abort: () => void }) => {
    // Every stream has its own number: once another chat is opened (or another stream starts) this one may no longer
    // touch what is shown — its late events, its saved answer and its end belong to its own chat, not the one on screen.
    const seq = ++streamSeq.current;
    const mine = () => streamSeq.current === seq;
    openId.current = chat.id;
    setBusy(true);
    stick.current = true;
    const events: ChatEvent[] = [];
    const liveJoin = new LiveJoin(events, LIVE_KEEP_RUNNING);
    setLive([]);
    lastEventAt.current = Date.now();
    const turn = start((ev) => {
      if (!mine()) return;
      lastEventAt.current = Date.now();
      if (ev.type === 'queued') {
        // R68: the chat was still answering: the message waits in its line on the server (shown below the answer).
        setMessages((m) => m.filter((x) => !x.id.startsWith('tmp-')));
        setQueue(ev.queue);
        return;
      }
      if (ev.type === 'user') {
        // The stored user message (pictures saved as files) replaces the one shown while sending.
        setMessages((m) => [...m.filter((x) => !x.id.startsWith('tmp-') && x.id !== ev.message.id), ev.message]);
        return;
      }
      // R164: live text comes in small pieces: joined per stream, only the newest 60 KB of each kept.
      if (ev.type === 'live') liveJoin.add(ev);
      else events.push(ev);
      setLive([...events]);
    });
    abort.current = turn.abort;
    sentAt.current = Date.now();
    let end: TurnEnd = 'done';
    let again = false;
    try {
      end = await turn.done;
    } catch (e) {
      // A network error (sleep, Wi-Fi switch) is a dropped line: the answer goes on on the server.
      if ((e as Error).name === 'TypeError') end = 'dropped';
      else if ((e as Error).name !== 'AbortError' && mine()) toast(`Chat: ${(e as Error).message}`);
    } finally {
      if (!mine()) {
        void loadChats();
        return; // another chat is shown now: leave its live answer, busy state and Stop alone
      }
      abort.current = null;
      try {
        const { chat: fresh, messages } = await getChat(chat.id);
        // The user may have opened another chat meanwhile: only refresh the one that is shown.
        if (openId.current === fresh.id && mine()) {
          setCurrent(fresh);
          setMessages(messages);
          void getQueue(fresh.id)
            .then((r) => openId.current === fresh.id && setQueue(r.queue))
            .catch(() => undefined);
          // The line dropped while the server still works on the answer — or the server started the next queued
          // message: attach again (never looks stopped). R68: it stays busy until then, so nothing is sent over it.
          if (shouldReattach(end, messages.at(-1)?.role, reattachTries.current)) {
            reattachTries.current++;
            again = true;
            setTimeout(() => {
              if (openId.current === fresh.id && !abort.current) void streamRef.current?.(fresh, (on) => attachTurn(fresh.id, on));
              else if (openId.current === fresh.id && mine()) {
                setLive(null);
                setBusy(false);
              }
            }, end === 'done' ? 300 : 2000);
          } else if (end !== 'dropped') reattachTries.current = 0;
        }
        void loadChats();
      } catch {
        /* keep what is shown */
      }
      if (mine() && !again) {
        setLive(null);
        setBusy(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  streamRef.current = stream;
  messagesRef.current = messages;
  // R184: read the running answer aloud (the 🔈 toggle or conversation mode) and play the agent's read_aloud, once.
  const [autoRead, setAutoRead] = useAutoRead();
  const [talkOpen, setTalkOpen] = useState(false);
  const [chatVoice] = useChatVoice();
  const readKey = live && current ? `${current.id}:${[...messages].reverse().find((m) => m.role === 'user')?.id ?? ''}` : undefined;
  useReadAlong(speech, readKey, live, {
    auto: autoRead || talkOpen,
    voice: chatVoice,
    lastAnswer: () => [...messagesRef.current].reverse().find((m) => m.role === 'assistant')?.text ?? '',
  });
  // Back on the page (tab visible again, phone awake, network back): attach to an answer still running on the server.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      const c = current;
      if (!c || messagesRef.current.at(-1)?.role !== 'user') return;
      // R30: the stream is still open but has been quiet a while (a background tab, a proxy that stalls): attach again,
      // which replays everything the server did meanwhile. The old stream is closed after (the run itself goes on).
      const old = abort.current;
      // R68: the keep-alive pings count: a quiet tool or GPU wait is not a dead line.
      if (old && Date.now() - Math.max(lastEventAt.current, lastStreamAlive()) < STALE_STREAM_MS) return;
      void stream(c, (on) => attachTurn(c.id, on));
      old?.();
    };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('online', back);
    return () => {
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('online', back);
    };
  }, [current, stream]);

  /** R218: turns on ways of working ("/plan", "/prompt"…) on a chat (a new agent chat when none is open yet). */
  // R229: your skills by name after "/" ("/image-prompt a red fox"); fresh each time the page comes back in view.
  const [skillWays, setSkillWays] = useState<SlashWay[]>([]);
  useEffect(() => {
    const load = () => void api<{ id: string; name: string; description?: string }[]>('/api/skills', { quiet: true }).then((l) => setSkillWays(l.map(skillWay))).catch(() => {});
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [unlockState.unlocked]);
  const applyWays = async (ways: SlashWay[]): Promise<Chat | undefined> => {
    try {
      let chat = current ?? (await createChat('locked'));
      chat = await patchChat(chat.id, { attachments: ways.reduce(withWay, chat.attachments) });
      setCurrent(chat);
      setCurrentId(chat.id);
      void loadChats();
      return chat;
    } catch {
      return undefined;
    }
  };

  const sendNow = async (text: string, images: string[], files: File[] = [], marks?: Model3dMarks, spoken = false, ways: SlashWay[] = []) => {
    // A new message is fresh intent: clear any auto-continue block and budget.
    autoChain.current = 0;
    userStopped.current = false;
    cancelAuto();
    let chat = current;
    if (ways.length) {
      chat = (await applyWays(ways)) ?? null;
      if (!chat) return;
    }
    if (!chat) {
      try {
        chat = await createChat('locked');
        await loadChats();
        setCurrent(chat);
        setCurrentId(chat.id);
      } catch {
        return;
      }
    }
    const c = chat;
    const tmpId = `tmp-${Date.now()}`;
    const shown: ChatFile[] = files.map((f) => ({ path: '', name: f.name, size: f.size }));
    const meta = { ...(shown.length && { files: shown }), ...(marks && { marks }) };
    setMessages((m) => [...m, { id: tmpId, role: 'user', text, ...(images.length ? { images } : {}), ...(Object.keys(meta).length && { meta }), createdAt: new Date().toISOString() } as StoredMessage]);
    // R59: the files go into the chat's own files first; the message then names them.
    let sent: ChatFile[] = [];
    try {
      sent = await Promise.all(files.map((f) => uploadChatFile(c.id, f)));
    } catch {
      // The api shows the error; the message and its files go back into the box to try again.
      setMessages((m) => m.filter((x) => x.id !== tmpId));
      setInput((v) => v || text);
      setPendingFiles((l) => [...files.map((file, i) => ({ id: `${tmpId}-${i}`, file })), ...l]);
      return;
    }
    await stream(c, (on) => runTurn(c.id, { text, images, ...(sent.length && { files: sent }), ...(marks && { marks }), ...(spoken && { spoken: true }) }, on));
  };

  // Typing never stops: a message sent while an answer is running waits in line and goes out right after.
  const send = (typed: string) => {
    if (making.current) return; // the text stays in the box for the new chat
    // R218: "/plan make a website" turns Plan on and sends "make a website" (also "/deep /prompt …"). Only known words
    // at the very start count; a path or an unknown "/word" stays in the text.
    const { ways, rest: text } = leadingWays(typed, skillWays);
    // R159: marks painted on a 3D model go with this message: their snapshot as its first picture, the default
    // sentence when nothing is typed. An edit of an older message (boxEdit) keeps the draft for the next message.
    const draft = boxEdit ? null : marksDraft;
    const q = text.trim() || (draft ? MARKS_DEFAULT_TEXT : '');
    const images = [...(draft ? [draft.snapshot] : []), ...pending.map((p) => p.src)];
    const files = pendingFiles.map((p) => p.file);
    if (ways.length && !q && !images.length && !files.length) {
      // Only "/plan": turn it on, nothing to send.
      setInput('');
      saveDraft(current?.id ?? '', '');
      setMenu(null);
      void applyWays(ways).then(() => box.current?.focus());
      return;
    }
    if (!q && !images.length && !files.length) return;
    if (draft) {
      setMarksDraft(null);
      clearPaint(draft.marks.path);
    }
    setInput('');
    saveDraft(current?.id ?? '', '');
    setPending([]);
    setPendingFiles([]);
    setMenu(null);
    if (box.current) box.current.style.height = 'auto';
    // R77: the box holds your last message again (after Stop): Send replaces it, with its pictures and files kept.
    const editing = boxEdit ? messages.find((m) => m.id === boxEdit) : undefined;
    setBoxEdit(null);
    if (editing) {
      void (ways.length ? applyWays(ways) : Promise.resolve()).then(() => saveEdit(editing, { text: q, images: [...(editing.images ?? []), ...images], files: (editing.meta?.files ?? []).filter((f) => f.path), newFiles: files }));
      return;
    }
    // R41: "stop" / "cancel" / "wait" while an answer runs is the Stop button, at once, not a message that waits in line
    // and then became a new task.
    if (busy && !draft && !images.length && !files.length && isStopMessage(q)) {
      userStopped.current = true;
      cancelAuto();
      if (current) void stopTurn(current.id, q).catch(() => undefined);
      return;
    }
    const marks = draft?.marks;
    if (busy && current) void (ways.length ? applyWays(ways) : Promise.resolve()).then(() => enqueue(current.id, q, images, files, marks));
    else void sendNow(q, images, files, marks, false, ways);
  };
  /** R68: a message while the answer runs waits in this chat's line on the server; it goes out when the answer ends. */
  const enqueue = async (chatId: string, text: string, images: string[], files: File[], marks?: Model3dMarks) => {
    try {
      const sent = await Promise.all(files.map((f) => uploadChatFile(chatId, f)));
      const r = await queueMessage(chatId, { text, images, files: sent, ...(marks && { marks }) });
      if (openId.current === chatId) setQueue(r.queue);
    } catch {
      // The api shows the error; the text goes back into the box.
      if (openId.current === chatId) setInput((v) => v || text);
    }
  };

  /**
   * R77: Save & send of an edited message: a running answer is stopped by the server first (cleanly, kept with the old
   * version); the edited message and what came after it are replaced by the new turn, and stay as an earlier version.
   */
  const saveEdit = async (m: StoredMessage, e: EditedMessage) => {
    const c = current;
    if (!c) return;
    setEditingId(null);
    setBoxEdit(null);
    setViewVer((v) => {
      const { [m.id]: _drop, ...rest } = v;
      return rest;
    });
    autoChain.current = 0;
    userStopped.current = false;
    cancelAuto();
    let sent: ChatFile[] = [];
    try {
      sent = await Promise.all(e.newFiles.map((f) => uploadChatFile(c.id, f)));
    } catch {
      return; // the api shows the error; the message stays as it was
    }
    // This page stops following the old answer (the server stops it as part of the edit).
    const cut = abort.current;
    abort.current = null;
    cut?.();
    const tmp: StoredMessage = {
      id: `tmp-${Date.now()}`,
      role: 'user',
      text: e.text,
      ...(e.images.length ? { images: e.images } : {}),
      ...(e.files.length || e.newFiles.length || m.meta?.marks ? { meta: { ...(e.files.length || e.newFiles.length ? { files: [...e.files, ...sent] } : {}), ...(m.meta?.marks && { marks: m.meta.marks }) } } : {}),
      createdAt: new Date().toISOString(),
    };
    setMessages((ms) => {
      const idx = ms.findIndex((x) => x.id === m.id);
      return [...(idx >= 0 ? ms.slice(0, idx) : ms), tmp];
    });
    setLive(null);
    await stream(c, (on) => editTurn(c.id, m.id, { text: e.text, images: e.images, files: [...e.files, ...sent] }, on));
  };

  /** R77: Save a changed waiting message (it went out already: the api says so, edit it in the chat instead). */
  const saveQueued = () => {
    const c = current;
    const qe = queueEdit;
    if (!c || !qe) return;
    setQueueEdit(null);
    setQueue((l) => l.map((x) => (x.id === qe.id ? { ...x, text: qe.text.trim() } : x)));
    void editQueuedMessage(c.id, qe.id, qe.text.trim())
      .then((r) => openId.current === c.id && setQueue(r.queue))
      .catch(() => void getQueue(c.id).then((r) => openId.current === c.id && setQueue(r.queue)).catch(() => undefined));
  };

  const retry = (messageId?: string) => {
    if (!current || busy) return;
    autoChain.current = 0;
    userStopped.current = false;
    cancelAuto();
    // Drop the old answer from view right away; the server drops it too.
    setMessages((m) => {
      const idx = messageId ? m.findIndex((x) => x.id === messageId) : m.map((x) => x.role).lastIndexOf('user');
      return idx >= 0 ? m.slice(0, idx + 1) : m;
    });
    const c = current;
    void stream(c, (on) => retryTurn(c.id, on, messageId));
  };

  /** R126: 👍/👎 on an answer; a bad one is answered again (in Auto with another model) once the rating is saved. */
  const rate = (messageId: string): OnRate => (vote, why, again) => {
    const id = current?.id;
    if (!id) return;
    void rateAnswer(id, messageId, vote, why)
      .then(() => {
        if (openId.current !== id) return;
        setMessages((l) => l.map((x) => (x.id === messageId ? { ...x, events: [...(x.events ?? []), { type: 'rating', vote, ...(why && { why }) }] } : x)));
        if (again && lastUserId) retry(lastUserId);
      })
      .catch(() => toast('Your rating could not be saved right now — try again in a moment.', 'info'));
  };

  /** ▶ Continue: keeps the stopped answer and its results; a new turn does only what is left. `auto` = fired by the
   * auto-continue watcher below, not by a click (a click is fresh intent and resets the budget). */
  const continueFrom = (messageId: string, auto = false) => {
    if (!current || busy) return;
    if (!auto) {
      autoChain.current = 0;
      userStopped.current = false;
    }
    cancelAuto();
    const c = current;
    setMessages((m) => [...m, { id: `tmp-${Date.now()}`, role: 'user', text: auto ? '▶ Continue (auto)' : '▶ Continue', createdAt: new Date().toISOString() } as StoredMessage]);
    void stream(c, (on) => continueTurn(c.id, on, messageId, auto));
  };

  // Keeps going on its own: when a turn stops for a transient reason (so ▶ Continue would show) and the user did not stop
  // it, pick it up again after a short pause — up to AUTO_CONTINUE_MAX times — so picture/game work does not need a manual
  // click each time. A real question to the user is NOT "unfinished" (turnUnfinished is false), so this never talks over
  // one; a finished turn resets the budget; a queued user message wins over auto-continue.
  useEffect(() => {
    if (busy || live || queue.length) return;
    const last = messages.at(-1);
    if (!last || last.role !== 'assistant') return;
    if (!turnUnfinished(last)) {
      autoChain.current = 0;
      return;
    }
    // A question with buttons waits for the user: never auto-continued (R14).
    if (asksUser(last) || last.id === noAutoFor.current || last.meta?.userStopped || userStopped.current || autoChain.current >= AUTO_CONTINUE_MAX) return;
    // No-progress guard: if this stopped turn looks exactly like the one we already auto-continued (same text size, same
    // number of finished tools, same error), another continue would just repeat it — stop and let the user take over.
    const toolsDone = (last.events ?? []).filter((e) => e.type === 'tool' && e.status === 'done').length;
    const sig = `${(last.text ?? '').trim().length}:${toolsDone}:${last.meta?.error ?? ''}`;
    if (autoChain.current > 0 && sig === lastSig.current) {
      autoChain.current = AUTO_CONTINUE_MAX; // block further auto-continue; the ▶ Continue button still works
      return;
    }
    lastSig.current = sig;
    setAutoWaiting(true);
    // R112: the SERVER continues (also with this page closed or in another chat); the page only follows it: once the
    // server's pause is over, it looks whether a new turn started and attaches to it.
    const c = current;
    autoTimer.current = setTimeout(() => {
      autoTimer.current = null;
      setAutoWaiting(false);
      autoChain.current += 1;
      if (!c || openId.current !== c.id) return;
      void getChat(c.id)
        .then(({ chat: fresh, messages: ms }) => {
          if (openId.current !== fresh.id || abort.current) return;
          setMessages(ms);
          if (ms.at(-1)?.role === 'user') void streamRef.current?.(fresh, (on) => attachTurn(fresh.id, on));
        })
        .catch(() => undefined);
    }, 12_000);
    return () => {
      if (autoTimer.current) {
        clearTimeout(autoTimer.current);
        autoTimer.current = null;
      }
      setAutoWaiting(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, live, messages, queue]);

  const patchCurrent = async (body: Parameters<typeof patchChat>[1]) => {
    if (!current) return;
    try {
      const chat = await patchChat(current.id, body);
      setCurrent(chat);
      void loadChats();
    } catch {
      /* toast shown */
    }
  };

  /** "/" commands that do something instead of attaching: compact, save as .md, export as zip. */
  const runCommand = async (cmd: string) => {
    if (!current) return;
    if (cmd === 'md' || cmd === 'zip') {
      const a = document.createElement('a');
      a.href = `/api/chats/${current.id}/export.${cmd}`;
      a.download = '';
      a.click();
      return;
    }
    if (cmd === 'compact') {
      if (busy) return toast('Wait until the answer is done');
      setBusy(true);
      toast('Compacting the chat…', 'ok');
      try {
        await compactChat(current.id);
        const { messages } = await getChat(current.id);
        setMessages(messages);
        toast('Chat compacted: the model now reads a summary of the older messages', 'ok');
      } catch {
        /* toast shown */
      } finally {
        setBusy(false);
      }
    }
  };

  const addAttachment = (a: ChatAttachment) => {
    if (menu?.slashStart !== undefined) {
      const before = input.slice(0, menu.slashStart).trimEnd();
      setInput(before ? `${before} ` : '');
    }
    setMenu(null);
    setModelOpen(false);
    box.current?.focus();
    if (!current) return;
    if (a.kind === 'mode' && a.id.startsWith('cmd:')) return void runCommand(a.id.slice(4));
    if (current.attachments.some((x) => x.kind === a.kind && x.id === a.id)) return;
    // One model, one mode, one behaviour and one way of working at a time: a new one replaces the old one.
    const rest = a.kind === 'model' || a.kind === 'mode' || a.kind === 'behavior' || a.kind === 'work' ? current.attachments.filter((x) => x.kind !== a.kind) : current.attachments;
    void patchCurrent({ attachments: [...rest, a] });
  };
  /** R218: a way of working picked in the "/" menu: on for this chat; the text typed after "/plan " stays in the box. */
  const pickWay = (way: SlashWay) => {
    if (menu?.slashStart !== undefined) {
      const before = input.slice(0, menu.slashStart).trimEnd();
      const tail = input.slice(menu.slashStart).replace(/^\/[\w-]*\s*/, '');
      const next = [before, tail].filter(Boolean).join(' ');
      setInput(next ? `${next}${tail ? '' : ' '}` : '');
      saveDraft(current?.id ?? '', next);
    }
    setMenu(null);
    box.current?.focus();
    if (current) void patchCurrent({ attachments: withWay(current.attachments, way) });
  };
  /** A list picked in the main "/" menu while typing: its word goes into the box ("/skill "), which opens that list. */
  const openSlashKind = (word: string) => {
    if (menu?.slashStart === undefined) return;
    onType(`${input.slice(0, menu.slashStart)}/${word} `);
    box.current?.focus();
  };
  const removeAttachment = (a: ChatAttachment) => {
    if (current) void patchCurrent({ attachments: current.attachments.filter((x) => !(x.kind === a.kind && x.id === a.id)) });
  };

  const onTrash = async (c: Chat) => {
    await trashChat(c.id).catch(() => {});
    if (current?.id === c.id) {
      setCurrent(null);
      setMessages([]);
      setCurrentId('');
    }
    void loadChats();
    void loadTrash();
  };
  const runArchive = async (all: boolean) => {
    const pickIds = [...(archivePick ?? [])];
    const count = all ? (chats ?? []).filter((c) => !c.pinned && c.id !== current?.id).length : pickIds.length;
    if (!count) return toast(all ? 'Nothing to archive: pinned chats and the open one stay' : 'Tick the chats to archive first');
    if (!confirm(`Archive ${count} chat${count === 1 ? '' : 's'}? Each gets a summary and a compressed copy in Memory → chat-archive (unlocked chats in the hidden memory) and leaves this list. Files and pictures stay; Restore brings a chat back.${all ? ' Pinned chats, the open one and any that is running stay.' : ''}`)) return;
    try {
      const r = await archiveChats(all ? { all: true, ...(current && { open: current.id }) } : { ids: pickIds });
      if (current && r.archived.some((a) => a.id === current.id)) {
        setCurrent(null);
        setMessages([]);
        setCurrentId('');
      }
      toast(`Archived ${r.archived.length} chat${r.archived.length === 1 ? '' : 's'}${r.skipped.length ? ` · kept ${r.skipped.length} (${r.skipped.map((x) => x.why).filter((w, i, a) => a.indexOf(w) === i).join(', ')})` : ''}`, 'ok');
      setArchivePick(null);
    } catch {
      /* the api shows the error */
    }
    void loadChats();
  };
  const onRestore = async (c: Chat) => {
    await restoreChat(c.id).catch(() => {});
    void loadChats();
    void loadTrash();
  };
  const onDelete = async (c: Chat, artifactIds: string[]) => {
    setConfirmDelete(null);
    await deleteChat(c.id, artifactIds).catch(() => {});
    void loadTrash();
  };
  const emptyTrash = async (withArtifacts: boolean) => {
    setConfirmEmpty(false);
    for (const c of trash ?? []) await deleteChat(c.id, withArtifacts ? c.artifacts.map((a) => a.id) : []).catch(() => {});
    void loadTrash();
  };

  const rename = () => {
    if (!current) return;
    const title = window.prompt('Rename chat', current.title);
    if (title != null && title.trim()) void patchCurrent({ title: title.trim() });
  };

  const addPictures = async (dt: DataTransfer) => {
    const pics = await picturesFrom(dt).catch(() => [] as string[]);
    if (!pics.length) return false;
    setPending((p) => [...p, ...pics.map((src, i) => ({ id: `${Date.now()}-${i}`, src }))].slice(0, 8));
    box.current?.focus();
    return true;
  };

  /** R59: files from the PC (picked, dropped, pasted): pictures as pictures, the rest as file chips. */
  const addFiles = async (list: File[]) => {
    const r = sortFiles(list, pendingFiles.length);
    if (r.problem) toast(r.problem);
    if (r.files.length) setPendingFiles((p) => [...p, ...r.files.map((file, i) => ({ id: `${Date.now()}-${i}-${file.name}`, file }))]);
    if (r.pictures.length) {
      const pics = await Promise.all(r.pictures.map(toDataUrl)).catch(() => [] as string[]);
      setPending((p) => [...p, ...pics.map((src, i) => ({ id: `${Date.now()}-p${i}`, src }))].slice(0, 8));
    }
    box.current?.focus();
    return r.files.length + r.pictures.length > 0;
  };
  const pickFiles = () => {
    setFileChoice(false);
    setMenu(null);
    fileInput.current?.click();
  };

  const onType = (v: string) => {
    setInput(v);
    if (!v.trim()) setBoxEdit(null);
    saveDraft(current?.id ?? '', v);
    const s = slashAt(v, skillWays);
    if (s) setMenu({ kind: s.kind, search: s.search, slashStart: s.start });
    else if (menu?.slashStart !== undefined) setMenu(null);
  };

  const list = useMemo(() => {
    const l = showTrash ? trash ?? [] : chats ?? [];
    const f = filter.trim().toLowerCase();
    return f ? l.filter((c) => c.title.toLowerCase().includes(f)) : l;
  }, [showTrash, trash, chats, filter]);

  // R73: 👍/👎 per picture: the stored votes of the chat, with the ones just given on top (null = taken back).
  const votes = useMemo(() => {
    // R76: also the running turn's votes (a page that attached again after a reload sees them before the save).
    const m = votesOf([...messages.flatMap((x) => (x.role === 'assistant' ? (x.events ?? []) : [])), ...(live ?? [])]);
    for (const [p, v] of myVotes) {
      if (v) m.set(p, v);
      else m.delete(p);
    }
    return m;
  }, [messages, myVotes, live]);
  const onVote = useCallback(
    (path: string, vote: PictureVote | 'none', why?: string) => {
      const id = current?.id;
      if (!id) return;
      setMyVotes((m) => new Map(m).set(path, vote === 'none' ? null : { vote, ...(why && { why }) }));
      void votePicture(id, path, vote, why)
        .then((r) => {
          if (r.note) toast(r.note, 'info');
          else if (r.saved && vote === 'up') toast(r.saved.replace(/^🧠\s*/, ''), 'ok');
        })
        // R76: the vote stays shown; a failed save says so calmly (no red error) and keeps the choice on the page.
        .catch(() => toast('Your vote could not be saved right now — it is still shown here; try again in a moment.', 'info'));
    },
    [current?.id],
  );
  if (chats === null) return <div ref={root} />;
  const model = current?.attachments.find((a) => a.kind === 'model');
  // 'behavior' has its own button by Send; don't also list it among the attached chips.
  const others = current?.attachments.filter((a) => a.kind !== 'model' && a.kind !== 'behavior') ?? [];
  const lastUserId = [...messages].reverse().find((m) => m.role === 'user')?.id;
  const lastAssistantId = [...messages].reverse().find((m) => m.role === 'assistant')?.id;

  // R181: which list is shown. Switching closes the archive picker and the trash: they work only on "My chats".
  const setListMode = (m: ListMode) => {
    setListModeState(m);
    saveListMode(m);
    setArchivePick(null);
    setShowTrash(false);
  };
  const listSwitch = (
    <div className="flex shrink-0 gap-1 rounded-lg border border-[#30363d] p-0.5 text-xs" role="tablist" aria-label="Which chats">
      {(
        [
          ['mine', 'My chats'],
          ['hivebot', 'HiveBot'],
          ['extern', 'External'],
        ] as const
      ).map(([m, label]) => (
        <button key={m} type="button" role="tab" aria-selected={listMode === m} className={`min-h-9 flex-1 rounded-md px-2 py-1.5 ${listMode === m ? 'bg-[#30363d] text-slate-100' : 'text-slate-400 hover:text-slate-200'}`} onClick={() => setListMode(m)}>
          {label}
        </button>
      ))}
    </div>
  );

  // ---- Left: chats + trash ----
  const left = (
    <aside className={`${phone ? 'fixed inset-x-0 top-[3.75rem] bottom-0 z-40 bg-[#0d1117] p-3 pb-[calc(4.5rem+env(safe-area-inset-bottom))]' : 'w-64 shrink-0'} flex min-h-0 flex-col gap-2`}>
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <button className="btn min-h-10 w-full text-sm" onClick={() => void newChat()} data-testid="new-chat">
            ＋ New chat
          </button>
        </div>
        {phone && (
          <button className="btn-ghost px-2 text-sm" onClick={() => setShowLeft(false)}>
            ✕
          </button>
        )}
      </div>
      <input className="input w-full text-sm" placeholder="Search chats…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="flex gap-1 text-xs">
        <button className={`flex-1 rounded px-2 py-1 ${!showTrash ? 'bg-[#21262d] text-slate-100' : 'text-slate-400'}`} onClick={() => setShowTrash(false)}>
          Chats
        </button>
        <button
          className={`flex-1 rounded px-2 py-1 ${showTrash ? 'bg-[#21262d] text-slate-100' : 'text-slate-400'}`}
          onClick={() => {
            setShowTrash(true);
            void loadTrash();
          }}
        >
          Bin{trash?.length ? ` (${trash.length})` : ''}
        </button>
        {!showTrash && (
          <button className={`rounded px-2 py-1 ${archivePick ? 'bg-[#21262d] text-slate-100' : 'text-slate-400 hover:text-slate-200'}`} title="Archive chats: a summary + the whole chat compressed, in Memory" onClick={() => setArchivePick((p) => (p ? null : new Set()))}>
            🗄 Archive
          </button>
        )}
      </div>
      {archivePick && !showTrash && (
        <div className="space-y-1 rounded-md border border-[#30363d] p-2 text-xs">
          <p className="text-slate-400">Tick chats to archive, or archive all (pinned chats, the open one and running ones stay). Archived chats live in Memory → chat-archive.</p>
          <div className="flex flex-wrap gap-1">
            <button className="btn px-2 py-1 text-xs" disabled={!archivePick.size} onClick={() => void runArchive(false)}>
              Archive selected ({archivePick.size})
            </button>
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void runArchive(true)}>
              Archive all
            </button>
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setArchivePick(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-0.5 overflow-auto">
        {list.length === 0 && <div className="px-2 py-4 text-center text-xs text-slate-500">{showTrash ? 'The bin is empty.' : filter ? 'No chat matches.' : 'No chats yet.'}</div>}
        {list.map((c) => (
          <div key={c.id} aria-current={current?.id === c.id && !showTrash ? 'true' : undefined} className={`hm-side-item group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm ${current?.id === c.id && !showTrash ? 'bg-[#21262d]' : 'hover:bg-[#161b22]'}`}>
            {archivePick && !showTrash && (
              <input
                type="checkbox"
                aria-label={`Archive ${c.title}`}
                checked={archivePick.has(c.id)}
                onChange={(e) =>
                  setArchivePick((p) => {
                    const n = new Set(p ?? []);
                    if (e.target.checked) n.add(c.id);
                    else n.delete(c.id);
                    return n;
                  })
                }
              />
            )}
            <button className="min-w-0 flex-1 truncate text-left text-slate-200" onClick={() => !showTrash && openChat(c.id)} title={c.title}>
              {c.pinned && !showTrash && <span className="mr-1">📌</span>}
              {c.lock === 'unlocked' && <span className="mr-1">🔓</span>}
              {c.title}
            </button>
            {showTrash ? (
              <>
                <button className="text-xs text-slate-400 hover:text-emerald-300" title="Put back" onClick={() => onRestore(c)}>
                  ↩
                </button>
                <button className="text-xs text-slate-400 hover:text-red-300" title="Delete for good" onClick={() => setConfirmDelete(c)}>
                  ✕
                </button>
              </>
            ) : (
              <>
                <button className="text-xs text-slate-500 opacity-0 hover:text-amber-300 group-hover:opacity-100" title={c.pinned ? 'Unpin' : 'Pin'} onClick={() => patchChat(c.id, { pinned: !c.pinned }).then(() => loadChats())}>
                  📌
                </button>
                <button className="text-xs text-slate-500 opacity-0 hover:text-red-300 group-hover:opacity-100" title="To the bin (you can put it back)" onClick={() => onTrash(c)}>
                  🗑
                </button>
              </>
            )}
          </div>
        ))}
      </div>
      {showTrash && (trash?.length ?? 0) > 0 && (
        <button className="btn-ghost w-full text-xs text-red-300" onClick={() => setConfirmEmpty(true)}>
          Empty bin ({trash!.length})
        </button>
      )}
      {listSwitch}
    </aside>
  );

  // ---- Right: what is attached and what it made ----
  const section = (title: string, children: React.ReactNode, action?: React.ReactNode) => (
    <div className="space-y-1.5">
      <div className="flex items-center text-xs font-medium uppercase tracking-wide text-slate-500">
        {title}
        <span className="ml-auto normal-case tracking-normal">{action}</span>
      </div>
      {children}
    </div>
  );
  const right = current && (
    // P6/P7: on a phone a sheet over the chat that ends above the bottom bar, so every picture can be scrolled into view.
    <aside
      className={`${phone ? 'fixed inset-x-0 top-[3.75rem] bottom-[var(--hm-bar)] z-40 rounded-b-none rounded-t-xl pb-8 shadow-2xl' : 'w-72 shrink-0'} min-h-0 space-y-4 overflow-auto rounded-lg border border-[#30363d] bg-[#0d1117] p-3`}
      data-testid="chat-right-panel"
    >
      {phone && (
        <div className="sticky -top-3 z-10 -mx-3 -mt-3 flex items-center border-b border-[#30363d] bg-[#0d1117] px-3 py-1">
          <span className="text-sm font-medium text-slate-300">Chat details</span>
          <button className="btn-ghost ml-auto px-3 text-sm" onClick={() => setShowRight(false)}>
            ✕ Close
          </button>
        </div>
      )}
      {section('Agent', <AgentPanel events={live} skills={current.attachments.filter((a) => a.kind === 'skill').map((a) => a.name)} />)}
      <ChatJobsPanel kind="chat" chatId={current.id} />{/* R181: the workflow jobs this chat started */}
      {section('Usage', <UsagePanel messages={messages} live={live} attachments={current.attachments} />)}
      {section(
        'Model',
        <>
          <div className="rounded-md border border-[#30363d] px-2 py-1.5 text-sm">
            {model ? (
              <div className="flex items-center gap-1">
                <span className="truncate text-slate-200" title={model.id}>
                  ◆ {model.name}
                </span>
                <button className="ml-auto text-xs text-slate-500 hover:text-red-300" title="Back to automatic" onClick={() => removeAttachment(model)}>
                  ✕
                </button>
              </div>
            ) : (
              <div className="text-xs text-slate-500">One model for the whole chat, picked by the mode below (Settings → Chat sets which model each mode uses).</div>
            )}
            {current && (
              <div className="mt-2 grid grid-cols-2 gap-1">
                {CHAT_MODES.map((m) => {
                  const on = chatModeOf(current.attachments) === m.id;
                  return (
                    <button
                      key={m.id}
                      title={m.hint}
                      onClick={() => addAttachment({ kind: 'mode', id: m.id, name: m.label })}
                      className={`rounded-md border px-2 py-1 text-left text-xs ${on ? 'border-indigo-500 bg-indigo-600/25 text-slate-100' : 'border-[#30363d] text-slate-400 hover:bg-[#161b22]'}`}
                    >
                      {m.id === 'ultra' ? '⚡ ' : m.id === 'deep' ? '🧠 ' : m.id === 'fast' ? '🐇 ' : m.id === 'plan' ? '📝 ' : m.id === 'auto' ? '🤖 ' : '● '}
                      {m.label}
                    </button>
                  );
                })}
              </div>
            )}
            {current && (
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-slate-400" title="Right after each answer the chat's model leaves the GPU, so pictures and other chats get it at once. The next message loads it again (a few seconds).">
                <input type="checkbox" checked={current.unloadWhenDone !== false} onChange={(e) => void patchCurrent({ unloadWhenDone: e.target.checked })} />
                Unload the model when done
              </label>
            )}
          </div>
          {modelOpen && (
            <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && setModelOpen(false)}>
              <div className="card w-full max-w-2xl space-y-2">
                <div className="flex items-center">
                  <h3 className="text-sm font-semibold">Pin a model to this chat</h3>
                  <button className="btn-ghost ml-auto px-2 text-xs" onClick={() => setModelOpen(false)}>
                    ✕
                  </button>
                </div>
                <p className="text-xs text-slate-500">Without a pinned model the desk model picks easy, normal or hard for every message. One model at a time: picking another replaces it.</p>
                <ModelChooser value={model?.id} onPick={(id, name) => addAttachment({ kind: 'model', id, name })} autoFocus />
              </div>
            </div>
          )}
        </>,
        <button className="text-xs text-indigo-300 hover:underline" onClick={() => setModelOpen((o) => !o)}>
          {modelOpen ? 'Close' : model ? 'Change' : 'Pin a model'}
        </button>,
      )}
      {section(
        'Attached',
        <>
          {others.length === 0 && <p className="text-xs text-slate-500">Nothing yet. Type “/” in the message box or use the buttons below.</p>}
          {others.map((a) => (
            <div key={`${a.kind}:${a.id}`} className="flex items-center gap-1.5 rounded-md bg-[#161b22] px-2 py-1 text-sm">
              <span title={a.kind}>{GLYPH[a.kind]}</span>
              <span className="min-w-0 flex-1 truncate text-slate-200" title={a.id}>
                {a.name}
              </span>
              <button className="text-xs text-slate-500 hover:text-red-300" title="Remove" onClick={() => removeAttachment(a)}>
                ✕
              </button>
            </div>
          ))}
          <div className="flex flex-wrap gap-1 pt-1">
            {KINDS.filter((k) => k.kind !== 'model').map((k) =>
              k.kind === 'file' ? (
                // R59: "+ File" opens the PC's own file picker; "From HiveMind Files" picks one already on the server.
                <span key={k.kind} className="relative">
                  <button className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-slate-400 hover:bg-[#161b22] hover:text-slate-200" onClick={() => setFileChoice((o) => !o)}>
                    ＋ {k.label}
                  </button>
                  {fileChoice && (
                    <span className="absolute left-0 top-7 z-50 flex w-52 flex-col rounded-md border border-[#30363d] bg-[#0d1117] p-1 shadow-xl">
                      <button className="rounded px-2 py-2 text-left text-xs text-slate-200 hover:bg-[#161b22]" onClick={pickFiles}>
                        📎 From this device…
                      </button>
                      <button
                        className="rounded px-2 py-2 text-left text-xs text-slate-200 hover:bg-[#161b22]"
                        onClick={() => {
                          setFileChoice(false);
                          setMenu({ kind: 'file', search: '' });
                        }}
                      >
                        🗂 From HiveMind Files
                      </button>
                    </span>
                  )}
                </span>
              ) : (
                <button key={k.kind} className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-slate-400 hover:bg-[#161b22] hover:text-slate-200" onClick={() => setMenu({ kind: k.kind, search: '' })}>
                  ＋ {k.label}
                </button>
              ),
            )}
          </div>
        </>,
      )}
      {section('Chat files', <ChatFilesPanel chatId={current.id} refresh={messages.length} onPicture={setLightbox} unlocked={current.lock === 'unlocked'} />)}
      {section(
        'Made in this chat',
        current.artifacts.length === 0 ? (
          <p className="text-xs text-slate-500">Pictures, files and workflows it makes show up here.</p>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            {current.artifacts.map((a) =>
              a.kind === 'image' && a.path ? (
                <button key={a.id} className="overflow-hidden rounded border border-[#30363d]" onClick={() => setLightbox(a.path!)} title={a.name}>
                  <img src={fileUrl(a.path)} alt={a.name} className="aspect-square w-full object-cover" loading="lazy" />
                </button>
              ) : (
                <span key={a.id} className="col-span-3 truncate rounded bg-[#161b22] px-2 py-1 text-xs text-slate-300" title={a.name}>
                  {a.kind === 'skill' ? (
                    <a href="/?tab=skills" className="hover:underline">
                      🧩 Skills → {a.name}
                    </a>
                  ) : (
                    <>
                      {a.kind === 'workflow' ? '⚙️' : '📄'} {a.name}
                    </>
                  )}
                </span>
              ),
            )}
          </div>
        ),
      )}
    </aside>
  );

  // R320: what programs outside HiveMind asked through /v1, read only.
  if (listMode === 'extern')
    return (
      <div ref={root} className="flex gap-3 overflow-hidden" style={{ height }}>
        <ExternChats
          active={active}
          phone={phone}
          listSwitch={listSwitch}
          onContinue={(id) => {
            setListMode('mine');
            openRef.current(id);
          }}
        />
      </div>
    );

  // R181: the HiveBot chats in the same page: their own list (search, character, lock mark, guests) and chat view.
  if (listMode === 'hivebot') {
    const hbLeft = (
      <aside className={`${phone ? 'fixed inset-x-0 top-[3.75rem] bottom-0 z-40 bg-[#0d1117] p-3 pb-[calc(4.5rem+env(safe-area-inset-bottom))]' : 'w-64 shrink-0'} flex min-h-0 flex-col gap-2`}>
        <div className="min-h-0 flex-1">
          <HiveBotChatList
            device={CHAT_PAGE_DEVICE}
            look={HIVEBOT_LOOK}
            activeId={hbChatId}
            refreshKey={hbKey}
            onOpen={(c) => {
              setHbChatId(c.id);
              if (phone) setShowLeft(false);
            }}
            onNew={() => {
              setHbChatId(undefined);
              void api('/api/hivebot/chats/new', { body: { device: CHAT_PAGE_DEVICE }, quiet: true }).catch(() => undefined);
              if (phone) setShowLeft(false);
            }}
            {...(phone && { onClose: () => setShowLeft(false) })}
          />
        </div>
        {listSwitch}
      </aside>
    );
    return (
      <div ref={root} className="flex gap-3 overflow-hidden" style={{ height }}>
        {(showLeft || !phone) && hbLeft}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-[#30363d] bg-[#0d1117] p-3">
          <HiveBotChatView chatId={hbChatId} onChatId={setHbChatId} onStarted={saveHiveBotChat} onChanged={() => setHbKey((k) => k + 1)} phone={phone} onShowList={() => setShowLeft(true)} />
        </main>
      </div>
    );
  }

  return (
    <div ref={root} className="flex gap-3 overflow-hidden" style={{ height }}>
      {(showLeft || !phone) && left}

      <main
        className={`relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-[#30363d] bg-[#0d1117] ${phone ? 'hm-phone-tap' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          // R59: any file from the PC; with no files, a picture dragged out of another tab.
          const dropped = [...e.dataTransfer.files];
          void (dropped.length ? addFiles(dropped) : addPictures(e.dataTransfer)).then((ok) => {
            if (!ok && !dropped.length) toast('Drop a file or a picture (from the PC, or a picture from another tab).');
          });
        }}
      >
        {dragging && <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-lg border-2 border-dashed border-indigo-400 bg-indigo-500/10 text-indigo-100">Drop files or pictures here</div>}
        {/* Header */}
        {/* On a phone: the title on its own row, the actions in a second row of 40 px buttons (they ran off the screen). */}
        <div className={`flex shrink-0 items-center gap-2 border-b border-[#30363d] px-3 py-2 ${phone ? 'flex-wrap' : ''}`}>
          {phone && (
            <button className="btn-ghost min-h-10 min-w-10 px-2 text-sm" aria-label="Chats" onClick={() => setShowLeft(true)}>
              ☰
            </button>
          )}
          {current ? (
            <>
              <button className={`min-w-0 truncate text-sm font-medium text-slate-100 hover:underline ${phone ? 'flex-1 text-left' : ''}`} onClick={rename} title="Rename">
                {current.title}
              </button>
              <div className={phone ? 'hm-phone-actions flex w-full items-center justify-end gap-2' : 'ml-auto flex shrink-0 items-center gap-2'}>
                <button
                  // R65: the lock goes one way — an unlocked chat stays unlocked (what it holds is private), and unlocking
                  // needs unlock mode.
                  onClick={() =>
                    current.lock === 'unlocked'
                      ? toast('An unlocked chat stays unlocked (what it holds is private). Start a new chat for a locked one.', 'info')
                      : !unlockState.unlocked
                        ? toast('Turn on unlock mode first (🔒 in the top bar), then unlock this chat.', 'info')
                        : void patchCurrent({ lock: 'unlocked' })
                  }
                  className={`rounded-full border px-3 py-1 text-xs ${current.lock === 'unlocked' ? 'border-amber-500/50 bg-amber-500/15 text-amber-200' : 'border-[#30363d] text-slate-300'}`}
                  title={current.lock === 'unlocked' ? 'Unlocked (stays unlocked): uncensored models plus your hidden skills, memory and files — private to unlock mode' : 'Locked: no NSFW, normal data only. Click to unlock (needs unlock mode)'}
                  aria-label={current.lock === 'unlocked' ? 'Unlocked' : 'Locked'}
                >
                  {phone ? (current.lock === 'unlocked' ? '🔓' : '🔒') : current.lock === 'unlocked' ? '🔓 Unlocked' : '🔒 Locked'}
                </button>
                {phone ? (
                  <>
                    <button className="btn-ghost px-3 text-xs" onClick={() => setShowRight((v) => !v)} aria-pressed={showRight}>
                      {showRight ? 'Hide details' : 'Details'}
                    </button>
                    <PhoneMoreMenu>
                      <MapButton chatId={current.id} labels />
                      <ExportMenu chatId={current.id} labels />
                      <ShareButton chat={current} />
                      <TrashButton onTrash={() => onTrash(current)} labels />
                    </PhoneMoreMenu>
                  </>
                ) : (
                  <>
                    <MapButton chatId={current.id} />
                    <ExportMenu chatId={current.id} />
                    <ShareButton chat={current} />
                    <TrashButton onTrash={() => onTrash(current)} />
                    <PanelToggle open={showRight} onToggle={() => setShowRight((v) => !v)} />
                  </>
                )}
              </div>
            </>
          ) : (
            <span className="text-sm text-slate-400">New chat</span>
          )}
        </div>

        {/* R154: a graphics card that dropped out or runs too hot — above the conversation, so it is seen without scrolling. */}
        <GpuNotice />
        {/* Conversation: the only part that scrolls. */}
        <div ref={scroller} onScroll={onScroll} className="hm-convo min-h-0 flex-1 space-y-4 overflow-auto px-4 py-4">
          {current && messages.length === 0 && !live && (
            <div className="hm-empty mx-auto max-w-md py-16 text-center text-sm text-slate-500">
              <div className="mb-2 text-3xl">🤖</div>
              Ask for anything: the agent plans, uses tools and workflows, and checks its work.
              <div className="mt-2 text-xs">Type “/” to pick a way of working (Plan, Deep thinking, Fast, Ultra, Prompt, Picture prompt, Skill maker, Builder) or to attach a skill, project, memory note, file, workflow or model — it stays on this chat. Drop, paste or ＋ a picture or any file to add it.</div>
            </div>
          )}
          {!current && (
            <div className="hm-empty mx-auto max-w-md py-16 text-center text-sm text-slate-400">
              <p className="mb-3">Start a chat — or just type below.</p>
              <div className="flex flex-wrap justify-center gap-2">
                <button onClick={() => void newChat()} className="min-h-10 rounded-full border border-[#30363d] px-4 py-1 text-sm hover:bg-[#161b22]">
                  ＋ New chat
                </button>
              </div>
            </div>
          )}
          {shownMessages(messages, viewVer).map((sm) => {
            const m = sm.msg;
            if (m.role === 'summary')
              return (
                <details key={m.id} className="rounded-xl border border-dashed border-[#30363d] px-4 py-2 text-xs text-slate-400">
                  <summary className="cursor-pointer select-none">🗜 Chat compacted here: the model reads this summary instead of the messages above</summary>
                  <div className="mt-2 whitespace-pre-wrap text-slate-300">{m.text}</div>
                </details>
              );
            if (m.role === 'user')
              return (
                <UserMessage
                  key={m.id}
                  m={m}
                  phone={phone}
                  {...(sm.nav && { nav: sm.nav })}
                  {...(sm.old && { old: true })}
                  editable={canEdit(sm)}
                  editing={editingId === m.id && canEdit(sm)}
                  onStartEdit={() => {
                    setBoxEdit(null);
                    setEditingId(m.id);
                  }}
                  onCancelEdit={() => setEditingId(null)}
                  onSave={(e) => void saveEdit(m, e)}
                  onNav={(at) => setViewVer((v) => ({ ...v, [m.id]: at }))}
                  onOpenImage={setLightbox}
                  readPicture={toDataUrl}
                />
              );
            return (
              <div key={m.id} className={`hm-bubble max-w-[92%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-3 ${sm.old ? 'opacity-75' : ''}`}>
                {sm.old ? (
                  <TurnView own events={[...(m.events ?? []), { type: 'done', message: m }]} onOpenImage={setLightbox} votes={votes} />
                ) : (
                  <TurnView
                    own
                    events={[...(m.events ?? []), { type: 'done', message: m }]}
                    newest={!busy && m.id === lastAssistantId && m.id === messages.at(-1)?.id}
                    onAnswer={busy ? undefined : send}
                    onRetry={!busy && m.id === lastAssistantId && lastUserId ? () => retry(lastUserId) : undefined}
                    onContinue={!busy && m.id === lastAssistantId && turnUnfinished(m) ? () => continueFrom(m.id) : undefined}
                    onOpenImage={setLightbox}
                    votes={votes}
                    onVote={onVote}
                    onRate={!busy && m.id === lastAssistantId ? rate(m.id) : undefined}
                  />
                )}
              </div>
            );
          })}
          {/* Auto-continue is waiting to pick a stopped turn back up; the user can stop it and continue by hand instead. */}
          {autoWaiting && (
            <div className="flex items-center gap-2 text-xs text-amber-300/90">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-400" />
              Continuing automatically ({autoChain.current + 1}/{AUTO_CONTINUE_MAX})…
              <button
                className="rounded border border-[#30363d] px-2 py-0.5 text-slate-300 hover:bg-[#21262d]"
                onClick={() => {
                  userStopped.current = true;
                  cancelAuto();
                }}
              >
                Stop
              </button>
            </div>
          )}
          {/* A question that never got an answer (the server restarted, the line broke): ask it again in one click. */}
          {!busy && !live && messages.at(-1)?.role === 'user' && !messages.at(-1)!.id.startsWith('tmp-') && (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              No answer to this yet.
              <button className="rounded border border-[#30363d] px-2 py-0.5 text-slate-300 hover:bg-[#21262d]" onClick={() => retry(lastUserId)}>
                ↻ Answer it now
              </button>
            </div>
          )}
          {live && (
            <div className="hm-bubble hm-bubble-live max-w-[92%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-3">
              <TurnView own events={live} live onOpenImage={setLightbox} votes={votes} onVote={current ? onVote : undefined} />
            </div>
          )}
          {queue.map((q) => (
            <div key={q.id} className={`ml-auto max-w-[80%] ${queueEdit?.id === q.id ? 'w-[min(42rem,90%)]' : 'w-fit opacity-60'}`}>
              {queueEdit?.id === q.id ? (
                <div className="space-y-1.5 rounded-2xl border border-indigo-500/50 bg-[#0d1117] p-2">
                  <textarea
                    className="input min-h-11 w-full resize-none py-2 text-sm"
                    value={queueEdit.text}
                    autoFocus
                    aria-label="Edit the waiting message"
                    onChange={(e) => setQueueEdit({ id: q.id, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setQueueEdit(null);
                      else if (e.key === 'Enter' && !e.shiftKey && !phone) {
                        e.preventDefault();
                        saveQueued();
                      }
                    }}
                  />
                  <div className="flex justify-end gap-2">
                    <button type="button" className="btn-ghost h-9 px-3 text-sm" onClick={() => setQueueEdit(null)}>
                      Cancel
                    </button>
                    <button type="button" className="btn h-9 px-3 text-sm" disabled={!queueEdit.text.trim() && !q.images.length && !q.files.length} onClick={saveQueued}>
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <div className="whitespace-pre-wrap rounded-2xl border border-dashed border-indigo-500/40 px-4 py-2 text-sm text-slate-200">{q.text || (q.files.length ? `(${q.files.map((f) => f.name).join(', ')})` : `(${q.images.length} picture${q.images.length > 1 ? 's' : ''})`)}</div>
              )}
              <div className="mt-0.5 flex items-center justify-end gap-2 text-[11px] text-slate-500">
                waiting — goes out when the answer above is done
                <button type="button" className={`hover:text-slate-200 ${phone ? 'h-8 px-1' : ''}`} title="Change this message before it goes out" aria-label="Edit waiting message" onClick={() => setQueueEdit({ id: q.id, text: q.text })}>
                  ✏️
                </button>
                <button
                  className={`hover:text-red-300 ${phone ? 'h-8 px-1' : ''}`}
                  aria-label="Remove waiting message"
                  onClick={() => {
                    setQueue((l) => l.filter((x) => x.id !== q.id));
                    if (current) void unqueueMessage(current.id, q.id).then((r) => setQueue(r.queue)).catch(() => undefined);
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
          ))}
        </div>
        <ScrollDown scroller={scroller} />

        {/* Message box: always there, always usable. */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
          className="@container shrink-0 border-t border-[#30363d] p-2"
        >
          {boxEdit && (
            <div className="mb-2 flex items-center gap-2 rounded-md border border-indigo-500/40 bg-indigo-600/10 px-2 py-1 text-xs text-slate-300" data-testid="box-edit">
              <span className="min-w-0 flex-1">✏️ Editing your last message — {busy ? 'Save stops the answer and' : 'Save'} replaces it (pictures and files stay; the old answer is kept as an earlier version).</span>
              <button
                type="button"
                className={`shrink-0 rounded px-2 hover:bg-[#21262d] ${phone ? 'h-8' : 'py-0.5'}`}
                onClick={() => {
                  setBoxEdit(null);
                  onType('');
                }}
                aria-label="Cancel editing"
              >
                ✕
              </button>
            </div>
          )}
          {marksDraft && !boxEdit && (
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="marks-draft">
              <span className="flex max-w-full items-center gap-1.5 rounded-md border border-indigo-500/50 bg-indigo-600/10 py-1 pl-2 pr-1 text-xs text-slate-200" title="Red = wrong / remove · Green = add / fill / make higher. A picture of the marks goes with the message.">
                <span>🎨</span>
                <span className="min-w-0 truncate">{marksChipLabel(marksDraft.marks)}</span>
                <button type="button" className="h-6 w-6 shrink-0 rounded-full text-slate-400 hover:bg-red-700 hover:text-white" aria-label="Remove the marks from this message (the paint stays on the model)" onClick={() => setMarksDraft(null)}>
                  ✕
                </button>
              </span>
            </div>
          )}
          {current && waysOn(current.attachments).length > 0 && (
            // R218: the ways of working that are on ("/plan", "/deep", "/prompt"…): a chip each, ✕ takes it off.
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="ways-on">
              {waysOn(current.attachments).map(({ way, attachment }) => (
                <span key={`${attachment.kind}:${attachment.id}`} className="flex max-w-full items-center gap-1.5 rounded-md border border-indigo-500/50 bg-indigo-600/10 py-1 pl-2 pr-1 text-xs text-slate-200" title={way.hint}>
                  <span>{way.glyph}</span>
                  <span className="min-w-0 truncate">{way.label}</span>
                  <button type="button" className="h-6 w-6 shrink-0 rounded-full text-slate-400 hover:bg-red-700 hover:text-white" aria-label={`Turn off ${way.label}`} onClick={() => removeAttachment(attachment)}>
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          {pending.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {pending.map((p) => (
                <div key={p.id} className="relative">
                  <img src={p.src} alt="" className="h-16 w-16 rounded-md border border-[#30363d] object-cover" />
                  <button type="button" className="absolute -right-1.5 -top-1.5 h-5 w-5 rounded-full bg-[#30363d] text-xs text-slate-200 hover:bg-red-700" onClick={() => setPending((l) => l.filter((x) => x.id !== p.id))}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          {pendingFiles.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="pending-files">
              {pendingFiles.map((p) => (
                <span key={p.id} className="flex max-w-full items-center gap-1.5 rounded-md border border-[#30363d] bg-[#161b22] py-1 pl-2 pr-1 text-xs text-slate-200">
                  <span>{fileGlyph(p.file.name)}</span>
                  <span className="min-w-0 max-w-[14rem] truncate" title={p.file.name}>
                    {p.file.name}
                  </span>
                  <span className="shrink-0 text-slate-500">{fileSizeLabel(p.file.size)}</span>
                  <button type="button" className="h-6 w-6 shrink-0 rounded-full text-slate-400 hover:bg-red-700 hover:text-white" aria-label={`Remove ${p.file.name}`} onClick={() => setPendingFiles((l) => l.filter((x) => x.id !== p.id))}>
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* On a phone the message box gets its own full-width row; +, mic, Auto and Send go in the row below it. */}
          {/* The same in a narrow chat column on a desktop (side lists open): it was squeezed to nothing. */}
          {/* The "/" menu opens above this whole row (not above the + button): on a phone it covered the words being typed. */}
          <div className={`relative flex items-end ${phone ? 'flex-wrap gap-1.5' : 'gap-2'} ${phone ? '' : '@max-2xl:flex-wrap'}`}>
            {busy && (
              // R79: Stop sits at the START of the row, never where Send/Queue is (a "send" click hit Stop and ended the
              // answer); Send/Queue keeps its place. With a message typed, Stop asks first and the text stays in the box.
              // P5: on a phone Stop is just ■, so Stop, Queue and the mode picker stay on one row.
              <div className="relative shrink-0">
                <button
                  type="button"
                  className={`btn hm-stop h-11 shrink-0 bg-red-600 hover:bg-red-500 ${phone ? 'px-3' : 'px-4'}`}
                  onClick={() => (input.trim() ? setStopAsk((v) => !v) : stop())}
                  title="Stop this answer"
                  aria-label="Stop"
                  data-testid="stop-answer"
                >
                  {phone ? '■' : '■ Stop'}
                </button>
                {stopAsk && (
                  <div className="absolute bottom-12 left-0 z-50 w-56 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-xs text-slate-200 shadow-xl" role="dialog" data-testid="stop-ask">
                    <div className="mb-2">Stop this answer? Your typed message stays in the box.</div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn h-8 flex-1 bg-red-600 px-2 hover:bg-red-500"
                        onClick={() => {
                          setStopAsk(false);
                          stop();
                        }}
                      >
                        ■ Stop
                      </button>
                      <button type="button" className="btn-ghost h-8 flex-1 px-2" onClick={() => setStopAsk(false)}>
                        Keep going
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div>
              {/* R59: + opens the device's own file picker (any file; on a phone also camera / gallery). "/" attaches a
                  skill, project, memory note, HiveMind file, workflow or model. */}
              <button type="button" className="btn-ghost h-11 px-3" title="Add files or pictures from this device (type “/” to attach a skill, project, memory note, workflow or model)" aria-label="Add files" onClick={pickFiles}>
                ＋
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                className="hidden"
                data-testid="chat-file-input"
                onChange={(e) => {
                  const picked = [...(e.target.files ?? [])];
                  e.target.value = '';
                  if (picked.length) void addFiles(picked);
                }}
              />
              {menu && current && (
                <AttachMenu
                  lock={current.lock}
                  skills={skillWays}
                  attached={current.attachments}
                  initialKind={menu.kind}
                  initialSearch={menu.search}
                  onPick={addAttachment}
                  onWay={pickWay}
                  {...(menu.slashStart !== undefined && { onSlashKind: openSlashKind })}
                  onClose={() => setMenu(null)}
                  {...(menu.slashStart !== undefined && { keys: menuKeys })}
                />
              )}
            </div>
            <textarea
              ref={box}
              className={`input max-h-48 min-h-11 flex-1 resize-none py-2.5 ${phone ? 'order-first w-full basis-full' : '@max-2xl:order-first @max-2xl:basis-full'}`}
              rows={1}
              placeholder={busy ? (phone ? 'Next message…' : 'Type your next message — it goes out when this answer is done…') : phone ? 'Message…' : 'Message… (“/” to attach, drop or paste files)'}
              value={input}
              onChange={(e) => {
                onType(e.target.value);
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(192, e.target.scrollHeight)}px`;
              }}
              onPaste={(e) => {
                // R59: a pasted file of any kind (a copied picture, or a file copied in Explorer).
                const pasted = [...e.clipboardData.files];
                if (pasted.length) {
                  e.preventDefault();
                  void addFiles(pasted);
                }
              }}
              onKeyDown={(e) => {
                const slash = menu?.slashStart !== undefined;
                // R218: "/plan make a website" + Enter: Plan on and the text sent, also with the "/" menu open.
                if (slash && e.key === 'Enter' && !e.shiftKey && leadingWays(input, skillWays).ways.length && leadingWays(input, skillWays).rest.trim()) {
                  e.preventDefault();
                  send(input);
                } else if (slash && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab'].includes(e.key) && menuKeys.current?.(e.key)) {
                  e.preventDefault();
                } else if (e.key === 'Enter' && !e.shiftKey && !slash) {
                  e.preventDefault();
                  send(input);
                } else if (e.key === 'Enter' && slash) {
                  e.preventDefault();
                } else if (e.key === 'Escape' && menu) setMenu(null);
                else if (e.key === 'Escape' && boxEdit) {
                  setBoxEdit(null);
                  onType('');
                } else if (e.key === 'ArrowUp' && !input && !pending.length && !pendingFiles.length && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                  // R77: ↑ in an empty box opens your last message for editing (like Claude/ChatGPT).
                  const last = lastEditable(messages);
                  if (last) {
                    e.preventDefault();
                    setViewVer((v) => {
                      const { [last.id]: _drop, ...rest } = v;
                      return rest;
                    });
                    setEditingId(last.id);
                  }
                }
              }}
              autoFocus={!phone}
            />
            <MicButton onText={(t) => setInput((v) => (v.trim() ? `${v.trimEnd()} ${t}` : t))} />
            <ChatVoiceControls auto={autoRead} setAuto={setAutoRead} onTalk={() => setTalkOpen(true)} />
            {talkOpen && (
              <TalkView
                answering={busy}
                answer={live ? answerSoFar(live) : ''}
                // Into this chat, as a spoken turn (a message while it still answers waits in line, like typing).
                onSend={(t) => (busy && current ? void enqueue(current.id, t, [], []) : void sendNow(t, [], [], undefined, true))}
                onClose={() => setTalkOpen(false)}
              />
            )}
            {current && (
              <div className="relative shrink-0">
                {(() => {
                  const b = chatBehaviorOf(current.attachments);
                  const bIcon = (id: string) => (id === 'wait' ? '✋' : id === 'ask' ? '❓' : id === 'plan' ? '📝' : '🤖');
                  const bItem = CHAT_BEHAVIORS.find((x) => x.id === b)!;
                  return (
                    <>
                      <button
                        type="button"
                        className={`btn-ghost h-11 whitespace-nowrap px-3 ${b !== 'auto' ? 'text-indigo-300' : ''}`}
                        title={`Behaviour: ${bItem.label} — ${bItem.hint}. Click to change (this only sets how it behaves, not which model).`}
                        aria-label={`Behaviour: ${bItem.label}`}
                        onClick={() => setBehaviorOpen((o) => !o)}
                      >
                        {/* On a phone only the sign: with the word, Send fell onto a row of its own. */}
                        {bIcon(b)} {phone ? '' : b === 'auto' ? 'Auto' : bItem.label.split(' ')[0]} ▾
                      </button>
                      {behaviorOpen && (
                        <div className="absolute bottom-12 right-0 z-50 w-60 rounded-md border border-[#30363d] bg-[#0d1117] p-1 shadow-xl">
                          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-slate-500">How it behaves</div>
                          {CHAT_BEHAVIORS.map((x) => (
                            <button
                              key={x.id}
                              type="button"
                              className={`block w-full rounded px-2 py-1.5 text-left text-xs ${x.id === b ? 'bg-indigo-600/25 text-slate-100' : 'text-slate-300 hover:bg-[#161b22]'}`}
                              onClick={() => {
                                addAttachment({ kind: 'behavior', id: x.id, name: x.label });
                                setBehaviorOpen(false);
                              }}
                            >
                              <div className="font-medium">{bIcon(x.id)} {x.label}</div>
                              <div className="text-[11px] text-slate-500">{x.hint}</div>
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
            <button className={`btn hm-send h-11 shrink-0 ${phone ? 'ml-auto px-4' : 'px-5'}`} disabled={opening || (!input.trim() && !pending.length && !pendingFiles.length && !(marksDraft && !boxEdit))}>
              {boxEdit ? 'Save' : busy ? 'Queue' : 'Send'}
            </button>
          </div>
        </form>
      </main>

      {showRight && current && right}

      {confirmDelete && <DeleteDialog chat={confirmDelete} onCancel={() => setConfirmDelete(null)} onDelete={(ids) => onDelete(confirmDelete, ids)} />}
      {current && <Model3dHost chatId={current.id} />}
      {confirmEmpty && <EmptyTrashDialog count={trash?.length ?? 0} chatIds={(trash ?? []).map((c) => c.id)} onCancel={() => setConfirmEmpty(false)} onEmpty={emptyTrash} />}

      {lightbox && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/85 p-6" onClick={() => setLightbox(null)}>
          <img src={isLink(lightbox) ? lightbox : fileUrl(lightbox)} alt="" className="max-h-[85vh] max-w-full rounded-lg" />
          {!isLink(lightbox) && (
            <a href={fileUrl(lightbox, false)} className="btn-ghost text-sm" onClick={(e) => e.stopPropagation()}>
              ⬇ Download
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function DeleteDialog({ chat, onCancel, onDelete }: { chat: Chat; onCancel: () => void; onDelete: (artifactIds: string[]) => void }) {
  // R60: the chat's own folder always goes with it; project files always stay. Only files elsewhere are asked about.
  const files = chat.artifacts.filter((a: ChatArtifact) => (a.kind === 'image' || a.kind === 'file') && !(a.path && (inChatFolder(chat.id, a.path) || inProject(a.path))));
  const [del, setDel] = useState<Record<string, boolean>>({});
  const [folder, setFolder] = useState<{ count: number; bytes: number } | null>(null);
  useEffect(() => {
    loadChatFolder(chat.id)
      .then((f) => setFolder({ count: f.count, bytes: f.bytes }))
      .catch(() => setFolder({ count: 0, bytes: 0 }));
  }, [chat.id]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onCancel}>
      <div className="card w-full max-w-md space-y-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-sm text-slate-200">Delete “{chat.title}” for good? This can't be undone.</p>
        <p className="text-xs text-slate-400" data-testid="chat-files-line">
          {deleteFolderLine(folder)}
        </p>
        {files.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs text-slate-400">
              It made {files.length} other file{files.length > 1 ? 's' : ''} outside its folder. Delete each one too?
            </p>
            <div className="max-h-64 space-y-1 overflow-auto">
              {files.map((a) => (
                <div key={a.id} className="flex items-center gap-2 rounded bg-[#0d1117] px-2 py-1">
                  {a.kind === 'image' && a.path && <img src={fileUrl(a.path)} alt="" className="h-9 w-9 rounded object-cover" />}
                  <span className="min-w-0 flex-1 truncate text-xs text-slate-300" title={a.path}>
                    {a.name}
                  </span>
                  <button className={`rounded px-2 py-0.5 text-xs ${del[a.id] ? 'bg-red-700 text-white' : 'text-slate-400 hover:bg-[#21262d]'}`} onClick={() => setDel((d) => ({ ...d, [a.id]: true }))}>
                    Yes, delete
                  </button>
                  <button className={`rounded px-2 py-0.5 text-xs ${!del[a.id] ? 'bg-emerald-800 text-white' : 'text-slate-400 hover:bg-[#21262d]'}`} onClick={() => setDel((d) => ({ ...d, [a.id]: false }))}>
                    No, keep
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-ghost px-3 text-sm" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn bg-red-600 px-3 text-sm hover:bg-red-500" onClick={() => onDelete(files.filter((a) => del[a.id]).map((a) => a.id))}>
            Delete chat
          </button>
        </div>
      </div>
    </div>
  );
}

function EmptyTrashDialog({ count, chatIds, onCancel, onEmpty }: { count: number; chatIds: string[]; onCancel: () => void; onEmpty: (withArtifacts: boolean) => void }) {
  const [withArtifacts, setWithArtifacts] = useState(false);
  // R60: every chat's own folder goes; say how much.
  const [folder, setFolder] = useState<{ count: number; bytes: number } | null>(null);
  const key = chatIds.join(',');
  useEffect(() => {
    let off = false;
    void Promise.all(key.split(',').filter(Boolean).map((id) => loadChatFolder(id).catch(() => ({ count: 0, bytes: 0 }))))
      .then((all) => !off && setFolder(all.reduce((t, f) => ({ count: t.count + f.count, bytes: t.bytes + f.bytes }), { count: 0, bytes: 0 })));
    return () => {
      off = true;
    };
  }, [key]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onCancel}>
      <div className="card w-full max-w-sm space-y-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-sm text-slate-200">
          Delete all {count} chat{count === 1 ? '' : 's'} in the bin for good? This can't be undone.
        </p>
        <p className="text-xs text-slate-400" data-testid="chat-files-line">
          {deleteFolderLine(folder, count)}
        </p>
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={withArtifacts} onChange={(e) => setWithArtifacts(e.target.checked)} />
          Also delete the other pictures and files they made (outside their chat folders; project files always stay)
        </label>
        <div className="flex justify-end gap-2">
          <button className="btn-ghost px-3 text-sm" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn bg-red-600 px-3 text-sm hover:bg-red-500" onClick={() => onEmpty(withArtifacts)}>
            Empty bin
          </button>
        </div>
      </div>
    </div>
  );
}
