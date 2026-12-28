import type { ChatEvent, ChatFile, ChatTurnMessage, PictureVote } from '@hivemind/shared';
import { MARKS_DEFAULT_TEXT, marksChipLabel, turnUnfinished, votesOf } from '@hivemind/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';
import { HIVEBOT_LOOK, type HiveBotChat, type HiveBotMessage } from '../pages/HiveBotChatList';
import { ChatJobsPanel } from './ChatJobsPanel';
import { HiveBotFiles } from './HiveBotFiles';
import { answerSoFar, attachHiveBot, getHiveBotChat, sendHiveBotMessage, stopHiveBot, uploadHiveBotFile, voteHiveBotPicture } from './hivebotChatApi';
import { LiveNowBox } from './LiveStream';
import { chatModels } from './model3d';
import { Model3dHost } from './Model3dHost';
import { clearPaint, setChatCards, setMarksDraft, useMarksDraft } from './model3dView';
import { TurnView } from './TurnView';
import { speech } from '../voice';
import { ChatVoiceControls } from './talk/ChatVoiceControls';
import { TalkView } from './talk/TalkView';
import { useAutoRead, useReadAlong } from './talk/readAlong';

/** R187: a picture picked on the PC as a data URL (sent along with the next message). */
const asDataUrl = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`Could not read ${f.name}`));
    r.readAsDataURL(f);
  });
const PICTURE = /^image\/(png|jpe?g|webp|gif)$/i;

/**
 * R181 (C6): on the HiveBot page, what HiveBot is doing now in the open chat (the normal chat's live view) and the
 * workflow jobs it started. Joins the chat's live answer again whenever it ends; nothing to show: nothing is drawn.
 */
/**
 * R190 (§9): who answers now in a live HiveBot answer: the newest `speak` line or `chat` head that names a character
 * (a hand-over to another character halfway shows the new one).
 */
export function liveCharacter(events: readonly { type: string }[] | null | undefined): string | undefined {
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type: string; character?: unknown };
    if ((e.type === 'speak' || e.type === 'chat') && typeof e.character === 'string' && e.character) return e.character;
  }
  return undefined;
}

export function HiveBotLiveWork({ chatId, onDone, onLive }: {
  chatId: string;
  onDone?: () => void;
  /** R190 (§9): work runs in this chat (and who answers), so the HiveBot page keeps the right face moving. */
  onLive?: (s: { working: boolean; character?: string }) => void;
}) {
  const [live, setLive] = useState<ChatEvent[] | null>(null);
  const [now, setNow] = useState(Date.now());
  const [round, setRound] = useState(0);
  const who = liveCharacter(live as { type: string }[] | null);
  const working = !!live;
  useEffect(() => {
    onLive?.({ working, ...(who && { character: who }) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working, who]);
  useEffect(() => {
    let gone = false;
    let started = false;
    const t = attachHiveBot(chatId, (ev) => {
      if (gone) return;
      started = true;
      setLive((l) => [...(l ?? []), ev]);
    });
    let again: ReturnType<typeof setTimeout> | undefined;
    t.done
      .catch(() => 'gone' as const)
      .then((end) => {
        if (gone) return;
        setLive(null);
        if (started) onDone?.();
        // Something new may start by voice on the robot: look again in a while (not when the server has no /live).
        if (end !== 'gone') again = setTimeout(() => setRound((r) => r + 1), 8000);
      });
    return () => {
      gone = true;
      t.abort();
      if (again) clearTimeout(again);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, round]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  const writing = live ? answerSoFar(live) : '';
  return (
    <div className="w-full space-y-2">
      {live && live.length > 0 && (
        <div className="space-y-2 rounded-lg border border-[#30363d] p-2" data-testid="hivebot-live-work">
          <div className="text-xs font-medium uppercase tracking-wide text-slate-500">What it is doing now</div>
          <LiveNowBox events={live} now={now} />
          {writing && <div className="whitespace-pre-wrap break-words text-sm text-slate-200">{writing}</div>}
        </div>
      )}
      <ChatJobsPanel kind="hivebot" chatId={chatId} />
    </div>
  );
}

/** Events of a HiveBot stream that the normal answer view doesn't know. */
const NOT_CHAT = new Set<string>(['chat', 'queued', 'speak', 'user']);

/** A stored answer as the events the normal answer view draws. */
function turnOf(m: HiveBotMessage): ChatEvent[] {
  const message = { id: String(m.id), role: 'assistant', text: m.text, createdAt: new Date(m.createdAt).toISOString(), ...(m.meta && { meta: m.meta }) } as ChatTurnMessage;
  return [...(m.events ?? []).filter((e) => !NOT_CHAT.has(e.type)), { type: 'done', message }];
}

/**
 * R181: a HiveBot chat inside the Chat page (and the live work on the HiveBot page, C6): read it, follow what HiveBot is
 * doing now (also when it was started by voice on the robot), and go on typing. Who answered stays on each answer.
 * The spoken lines (`speak`) are not read aloud here: the full answer is in the chat.
 */
const readSession = (key: string) => {
  try {
    return sessionStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
};
const writeSession = (key: string, v: string) => {
  try {
    if (v) sessionStorage.setItem(key, v);
    else sessionStorage.removeItem(key);
  } catch {}
};

export function HiveBotChatView({ chatId, onChatId, onStarted, onChanged, phone, onShowList }: {
  /** undefined: a new HiveBot chat (made by the first message). */
  chatId?: string;
  onChatId?: (id: string) => void;
  /** A new chat got its id, while its first answer is still being made. */
  onStarted?: (id: string) => void;
  /** After an answer: the list shows the newest talk. */
  onChanged?: () => void;
  phone?: boolean;
  onShowList?: () => void;
}) {
  const [chat, setChat] = useState<HiveBotChat | null>(null);
  const [messages, setMessages] = useState<HiveBotMessage[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [live, setLive] = useState<ChatEvent[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [mine, setMine] = useState<string | null>(null);
  // R219: the typed text survives a reload of the page (it reloads itself once after a HiveMind update).
  const draftKey = `hm.hbDraft.${chatId ?? 'new'}`;
  const [input, setInputRaw] = useState(() => readSession(draftKey));
  const setInput = (v: string) => {
    setInputRaw(v);
    writeSession(draftKey, v);
  };
  const [now, setNow] = useState(Date.now());
  const [cantSend, setCantSend] = useState(false);
  const [picture, setPicture] = useState<string | null>(null);
  // R187: pictures and files waiting to go with the next message, and the chat's files panel.
  const [pics, setPics] = useState<string[]>([]);
  const [upFiles, setUpFiles] = useState<ChatFile[]>([]);
  const [showFiles, setShowFiles] = useState(false);
  const [adding, setAdding] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const marksDraft = useMarksDraft(chatId);
  const [myVotes, setMyVotes] = useState<Map<string, { vote: PictureVote; why?: string } | null>>(new Map());
  const abort = useRef<(() => void) | null>(null);
  const running = useRef<string | undefined>(undefined);
  const bottom = useRef<HTMLDivElement>(null);

  const load = useCallback(async (id: string) => {
    try {
      const r = await getHiveBotChat(id);
      setChat(r.chat);
      setMessages(r.messages);
      setProblem(null);
    } catch (e) {
      const m = (e as Error).message;
      setChat(null);
      setMessages([]);
      setProblem(/locked/i.test(m) ? 'This HiveBot chat is locked: unlock HiveBot to open it.' : 'This HiveBot chat is not there (any more).');
    }
  }, []);

  // Open: the messages, then join what it is still working on (an older server has no /live: then it just shows).
  useEffect(() => {
    setLive(null);
    setMine(null);
    setChat(null);
    setMessages([]);
    setProblem(null);
    if (!chatId) return;
    let gone = false;
    void load(chatId);
    const t = attachHiveBot(chatId, (ev) => !gone && setLive((l) => [...(l ?? []), ev]));
    abort.current = t.abort;
    t.done
      .catch(() => undefined)
      .finally(() => {
        if (gone) return;
        setLive(null);
        void load(chatId);
      });
    // Talks on the robot or in the app land here too: look again now and then.
    const poll = setInterval(() => !busy && void load(chatId), 10_000);
    return () => {
      gone = true;
      t.abort();
      clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, load]);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  useEffect(() => void bottom.current?.scrollIntoView({ block: 'end' }), [messages.length, live?.length]);
  // R187: the 3D cards of this chat, for the 3D view (versions) and the files list.
  useEffect(() => {
    if (chatId) setChatCards(chatId, chatModels(messages));
  }, [chatId, messages]);
  useEffect(() => {
    setPics([]);
    setUpFiles([]);
    setMyVotes(new Map());
  }, [chatId]);
  // Another chat with a kept draft shows that draft; otherwise the box keeps what it had (as before).
  const firstKey = useRef(draftKey);
  useEffect(() => {
    const saved = firstKey.current !== draftKey ? readSession(draftKey) : '';
    if (saved) setInputRaw(saved);
    firstKey.current = draftKey;
  }, [draftKey]);

  /** Pictures go along as pictures; other files are put in the chat's files first (a new chat: after its first message). */
  const addFiles = async (list: FileList | null) => {
    if (!list?.length) return;
    setAdding(true);
    try {
      for (const f of [...list].slice(0, 8)) {
        if (PICTURE.test(f.type)) {
          const d = await asDataUrl(f);
          setPics((p) => [...p, d].slice(0, 8));
        } else if (chatId) {
          const saved = await uploadHiveBotFile(chatId, f);
          setUpFiles((u) => [...u, saved]);
        } else setProblem('Send a first message, then add files (pictures can go along right away).');
      }
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setAdding(false);
      if (picker.current) picker.current.value = '';
    }
  };

  // R184: read answers aloud (the 🔈 toggle, conversation mode) in the character's own voice; read_aloud plays once.
  const [autoRead, setAutoRead] = useAutoRead();
  const [talkOpen, setTalkOpen] = useState(false);
  const character = [...messages].reverse().find((m) => m.role === 'assistant' && m.character)?.character;
  // One key per live answer (the 10 s reload of the messages must not make it look like a new turn).
  const liveSeq = useRef(0);
  const wasLive = useRef(false);
  if (live && !wasLive.current) liveSeq.current++;
  wasLive.current = !!live;
  const readKey = live ? `hivebot:${chatId ?? 'new'}:${liveSeq.current}` : undefined;
  useReadAlong(speech, readKey, live, {
    auto: autoRead || talkOpen,
    voice: character,
    lastAnswer: () => [...messages].reverse().find((m) => m.role === 'assistant')?.text ?? '',
  });

  /** again: Try again sends the old message's own pictures (stored paths) and files with it (R187). */
  const send = async (text: string, spoken = false, again?: { images?: string[]; files?: ChatFile[] }) => {
    // Marks painted on a 3D model go along: their snapshot as the first picture, the default sentence when nothing is typed.
    const draft = again ? null : marksDraft;
    const ownPics = again ? [] : pics;
    const ownFiles = again ? [] : upFiles;
    const t = text.trim() || (draft ? MARKS_DEFAULT_TEXT : '') || (ownPics.length || ownFiles.length || again ? 'Look at what I sent.' : '');
    if (!t || busy) return;
    const along = again
      ? { images: again.images ?? [], files: again.files ?? [] }
      : { images: [...(draft ? [draft.snapshot] : []), ...ownPics], files: ownFiles, ...(draft && { marks: draft.marks }) };
    if (draft) {
      setMarksDraft(null);
      clearPaint(draft.marks.path);
    }
    if (!again) {
      setPics([]);
      setUpFiles([]);
      setInput('');
    }
    setBusy(true);
    setMine(t);
    setLive([]);
    let id = chatId;
    running.current = chatId;
    const turn = sendHiveBotMessage(
      id ?? '',
      t,
      (ev) => {
        // The stream starts with the chat it runs in (a new chat gets its id here, so Stop works at once).
        const head = ev as unknown as { type: string; chatId?: string };
        if (head.type === 'chat' && head.chatId) {
          running.current = id = head.chatId;
          // R298: a reload during the very first answer finds this chat again.
          if (!chatId) onStarted?.(id);
        }
        setLive((l) => [...(l ?? []), ev]);
      },
      along,
      spoken,
    );
    abort.current = turn.abort;
    try {
      await turn.done;
    } catch (e) {
      if (/HTTP 404|not found/i.test((e as Error).message)) setCantSend(true);
      else setProblem((e as Error).message);
    } finally {
      setBusy(false);
      setLive(null);
      setMine(null);
      if (id && id !== chatId) onChatId?.(id);
      else if (id) void load(id);
      onChanged?.();
    }
  };
  const stop = () => {
    const id = running.current ?? chatId;
    if (id) void stopHiveBot(id).catch(() => undefined);
  };

  const lastId = messages[messages.length - 1]?.id;
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  /** R187: ↻ Try again sends the last message again, with its pictures and files; ▶ Continue asks it to go on. */
  const retry = () => lastUser && void send(lastUser.text, false, { images: lastUser.meta?.images ?? [], files: (lastUser.meta?.files ?? []).filter((f) => f.path) });
  // R187: 👍/👎 on pictures, as in the own chats (newest wins; mine shows at once).
  const votes = votesOf([...messages.flatMap((x) => (x.role === 'assistant' ? (x.events ?? []) : [])), ...(live ?? [])]);
  for (const [p, v] of myVotes) {
    if (v) votes.set(p, v);
    else votes.delete(p);
  }
  const onVote = (path: string, vote: PictureVote | 'none', why?: string) => {
    if (!chatId) return;
    setMyVotes((m) => new Map(m).set(path, vote === 'none' ? null : { vote, ...(why && { why }) }));
    void voteHiveBotPicture(chatId, path, vote, why).catch(() => setProblem('Your vote could not be saved right now; try again in a moment.'));
  };
  const unfinished = (m: HiveBotMessage) => !!turnUnfinished({ role: m.role, text: m.text, ...(m.meta && { meta: m.meta }), ...(m.events && { events: m.events }) }) || m.status === 'stopped' || m.status === 'error';
  const lock = chat ? (chat.guest ? { icon: '🔒', title: 'Locked: a guest talk' } : { icon: '🔓', title: 'Unlocked: your own HiveBot talk' }) : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="hivebot-chat-view">
      <div className="flex items-center gap-2">
        {phone && onShowList && (
          <button type="button" className="btn-ghost px-2 text-sm" onClick={onShowList} aria-label="Show the HiveBot chats">
            ☰
          </button>
        )}
        {lock && (
          <span title={lock.title} aria-label={lock.title}>
            {lock.icon}
          </span>
        )}
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-200">{chat?.title ?? (chatId ? '' : 'New HiveBot chat')}</h2>
        <span className="shrink-0 rounded bg-[#21262d] px-1.5 py-0.5 text-[11px] text-slate-400">HiveBot</span>
        {chatId && chat && !chat.guest && (
          <button type="button" className={`btn-ghost shrink-0 px-2 text-xs ${showFiles ? 'text-sky-300' : ''}`} onClick={() => setShowFiles((s) => !s)} aria-expanded={showFiles} title="Pictures, 3D models and files of this talk">
            Files
          </button>
        )}
      </div>
      {problem && <p className="rounded-md border border-amber-700/50 bg-amber-900/20 px-2 py-1.5 text-xs text-amber-200">{problem}</p>}
      {showFiles && chatId && (
        <div className="max-h-48 overflow-y-auto rounded-lg border border-[#30363d] p-2">
          <HiveBotFiles chatId={chatId} refresh={messages.length} onPicture={setPicture} />
        </div>
      )}
      {chatId && <Model3dHost chatId={chatId} />}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
        {!chatId && !mine && <p className="py-6 text-center text-xs text-slate-500">Type to start a new HiveBot chat. It is kept apart from your own chats.</p>}
        {messages.map((m) => {
          const who = m.character ? HIVEBOT_LOOK[m.character] : undefined;
          return (
            <div key={m.id} className={m.role === 'user' ? 'ml-auto max-w-[85%] rounded-lg bg-[#1f2a44] px-3 py-2 text-sm text-slate-100' : 'max-w-[95%] text-sm text-slate-200'}>
              {m.role === 'assistant' && (
                <div className="mb-0.5 text-xs font-semibold" style={{ color: who?.color ?? '#94a3b8' }}>
                  {who?.title ?? m.character ?? 'HiveBot'}
                </div>
              )}
              {m.role === 'assistant' && (m.events?.length || m.meta || m.status === 'stopped' || m.status === 'error') && m.status !== 'running' ? (
                // The agent's answers: the same view as the own chats (steps, pictures, files, question buttons, errors).
                <TurnView
                  own
                  events={turnOf(m)}
                  newest={!busy && m.id === lastId}
                  onAnswer={busy || m.id !== lastId ? undefined : (t) => void send(t)}
                  onRetry={!busy && m.id === lastId && lastUser && !chat?.guest ? retry : undefined}
                  onContinue={!busy && m.id === lastId && !chat?.guest && unfinished(m) ? () => void send('Go on where you stopped.') : undefined}
                  onOpenImage={setPicture}
                  speakVoice={m.character ?? ''}
                  votes={votes}
                  onVote={chat && !chat.guest ? onVote : undefined}
                />
              ) : (
                <>
                  {m.role === 'user' && (m.meta?.images?.length || m.meta?.files?.length) ? (
                    <div className="mb-1 flex flex-wrap gap-1">
                      {(m.meta.images ?? []).map((p) => (
                        <button key={p} type="button" onClick={() => setPicture(p)} aria-label="Open the picture">
                          <img src={fileUrl(p)} alt="" className="h-14 w-14 rounded object-cover" />
                        </button>
                      ))}
                      {(m.meta.files ?? []).map((f) => (
                        <a key={f.path} href={fileUrl(f.path)} target="_blank" rel="noreferrer" className="max-w-full truncate rounded bg-black/20 px-1.5 py-0.5 text-xs text-sky-200">
                          📄 {f.name}
                        </a>
                      ))}
                    </div>
                  ) : null}
                  <div className="whitespace-pre-wrap break-words">{m.text || (m.status === 'running' && !live ? 'Working on it…' : '')}</div>
                </>
              )}
            </div>
          );
        })}
        {mine && <div className="ml-auto max-w-[85%] rounded-lg bg-[#1f2a44] px-3 py-2 text-sm text-slate-100">{mine}</div>}
        {live && (
          <div className="space-y-2" data-testid="hivebot-live">
            {liveCharacter(live as { type: string }[]) && (
              <div className="text-xs font-semibold" style={{ color: HIVEBOT_LOOK[liveCharacter(live as { type: string }[])!]?.color ?? '#94a3b8' }}>
                {HIVEBOT_LOOK[liveCharacter(live as { type: string }[])!]?.title ?? liveCharacter(live as { type: string }[])} is answering
              </div>
            )}
            <LiveNowBox events={live} now={now} />
            <TurnView own live events={live.filter((e) => !NOT_CHAT.has(e.type))} onOpenImage={setPicture} />
          </div>
        )}
        {chatId && <ChatJobsPanel kind="hivebot" chatId={chatId} />}
        <div ref={bottom} />
      </div>
      {picture && (
        <button type="button" className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6" onClick={() => setPicture(null)} aria-label="Close the picture">
          <img src={/^https?:/.test(picture) ? picture : fileUrl(picture)} alt="" className="max-h-full max-w-full object-contain" />
        </button>
      )}
      {cantSend && <p className="text-xs text-amber-300">This HiveMind can show HiveBot chats here, but not answer in them yet (it needs the HiveBot agent update).</p>}
      {(pics.length > 0 || upFiles.length > 0 || marksDraft) && (
        <div className="flex flex-wrap gap-1 text-xs" data-testid="hivebot-along">
          {marksDraft && (
            <span className="flex max-w-full items-center gap-1 rounded-full bg-[#21262d] px-2 py-0.5 text-slate-200">
              <span className="min-w-0 truncate">{marksChipLabel(marksDraft.marks)}</span>
              <button type="button" className="text-slate-400 hover:text-red-400" aria-label="Remove the marks from this message (the paint stays on the model)" onClick={() => setMarksDraft(null)}>
                ✕
              </button>
            </span>
          )}
          {pics.map((p, i) => (
            <span key={`p${i}`} className="flex items-center gap-1 rounded-full bg-[#21262d] py-0.5 pl-0.5 pr-2">
              <img src={p} alt="" className="h-6 w-6 rounded-full object-cover" />
              <button type="button" className="text-slate-400 hover:text-red-400" aria-label="Remove this picture" onClick={() => setPics((l) => l.filter((_, k) => k !== i))}>
                ✕
              </button>
            </span>
          ))}
          {upFiles.map((f) => (
            <span key={f.path} className="flex max-w-full items-center gap-1 rounded-full bg-[#21262d] px-2 py-0.5 text-slate-200">
              <span className="min-w-0 truncate">📄 {f.name}</span>
              <button type="button" className="text-slate-400 hover:text-red-400" aria-label={`Don't send ${f.name}`} onClick={() => setUpFiles((l) => l.filter((x) => x.path !== f.path))}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
        {!chat?.guest && (
          <>
            <input ref={picker} type="file" multiple className="hidden" onChange={(e) => void addFiles(e.target.files)} />
            <button type="button" className="btn-ghost min-h-10 shrink-0 px-2 text-lg" onClick={() => picker.current?.click()} disabled={adding} aria-label="Add pictures or files to the message" title="Add pictures or files">
              {adding ? '…' : '+'}
            </button>
          </>
        )}
        <textarea
          className="input min-h-10 flex-1 resize-none text-sm"
          rows={phone ? 1 : 2}
          placeholder={chat?.guest ? 'A locked guest talk: it can only talk' : 'Type to HiveBot…'}
          value={input}
          disabled={!!problem && !!chatId}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          aria-label="Message to HiveBot"
        />
        <ChatVoiceControls auto={autoRead} setAuto={setAutoRead} onTalk={() => setTalkOpen(true)} fixedVoice={character ?? ''} />
        {talkOpen && <TalkView answering={busy || !!live} answer={live ? answerSoFar(live) : ''} onSend={(t) => void send(t, true)} onClose={() => setTalkOpen(false)} />}
        {busy || live ? (
          <button type="button" className="btn min-h-10 px-3 text-sm" onClick={stop}>
            Stop
          </button>
        ) : (
          <button type="submit" className="btn min-h-10 px-3 text-sm" disabled={!input.trim() && !pics.length && !upFiles.length && !marksDraft}>
            Send
          </button>
        )}
      </form>
    </div>
  );
}

interface ToolView {
  groups: { id: string; label: string; hint: string }[];
  characters: { name: string; groups: string[]; defaults: string[]; custom: boolean }[];
}

/**
 * R190 (§5): per character, the kinds of tools it may use in HiveBot chats (the server enforces it). A character with
 * fewer tools hands a bigger request to one that has them, in the same chat.
 */
export function HiveBotToolSettings() {
  const [v, setV] = useState<ToolView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    void api<ToolView>('/api/hivebot/tools', { quiet: true })
      .then(setV)
      .catch(() => setProblem('These settings could not be loaded. Only the owner can see them, signed in on their own screen.'));
  }, []);
  const save = async (body: { character: string; groups?: string[]; reset?: boolean }) => {
    try {
      setV(await api<ToolView>('/api/hivebot/tools', { method: 'PUT', body }));
      setProblem(null);
    } catch (e) {
      setProblem((e as Error).message);
    }
  };
  return (
    <details className="w-full rounded-lg border border-[#30363d] p-3 text-sm" data-testid="hivebot-tool-settings">
      <summary className="cursor-pointer text-slate-200">What each character may do</summary>
      <p className="mt-2 text-xs text-slate-400">
        Tick what a character may use when it works in a HiveBot chat. HiveMind checks it on every step, not only in the prompt. When a request needs something a character may not do, it says so and hands the
        request to a character that may, in the same chat. Locked chats only talk, and the vault is never used, whatever is ticked here.
      </p>
      {problem && <p className="mt-2 text-xs text-amber-300">{problem}</p>}
      {v && (
        <div className="mt-3 space-y-3">
          {v.characters.map((c) => {
            const look = HIVEBOT_LOOK[c.name];
            const all = v.groups.every((g) => c.groups.includes(g.id));
            return (
              <fieldset key={c.name} className="rounded-md border border-[#21262d] p-2">
                <legend className="flex flex-wrap items-center gap-2 px-1">
                  <span className="text-xs font-semibold" style={{ color: look?.color ?? '#94a3b8' }}>
                    {look?.title ?? c.name.charAt(0).toUpperCase() + c.name.slice(1)}
                  </span>
                  <span className="text-[11px] text-slate-500">{all ? 'everything' : `${c.groups.length} of ${v.groups.length}`}{c.custom ? '' : ' (default)'}</span>
                  {c.custom && (
                    <button type="button" className="text-[11px] text-sky-300 hover:underline" onClick={() => void save({ character: c.name, reset: true })}>
                      Back to default
                    </button>
                  )}
                </legend>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {v.groups.map((g) => (
                    <label key={g.id} className="flex min-h-8 items-center gap-1.5 text-xs text-slate-300" title={g.hint}>
                      <input
                        type="checkbox"
                        checked={c.groups.includes(g.id)}
                        onChange={(e) => void save({ character: c.name, groups: e.target.checked ? [...c.groups, g.id] : c.groups.filter((x) => x !== g.id) })}
                      />
                      {g.label}
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </div>
      )}
    </details>
  );
}

/** R180: may the HiveBot chats use cloud models? Off: nothing said to HiveBot leaves the house. */
export function HiveBotCloudSwitch() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    void api<{ cloud: boolean }>('/api/hivebot/chats/settings', { quiet: true }).then((r) => setOn(r.cloud)).catch(() => undefined);
  }, []);
  if (on === null) return null;
  return (
    <label className="flex items-center gap-1.5" title="Off: HiveBot chats only use models on your own machines. On: what is said in them may go to a cloud provider.">
      <input
        type="checkbox"
        checked={on}
        onChange={async (e) => setOn((await api<{ cloud: boolean }>('/api/hivebot/chats/settings', { method: 'PUT', body: { cloud: e.target.checked } })).cloud)}
      />{' '}
      HiveBot chats may use cloud models
    </label>
  );
}
