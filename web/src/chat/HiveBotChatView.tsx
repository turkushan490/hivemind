import type { ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';
import { HIVEBOT_LOOK, type HiveBotChat, type HiveBotMessage } from '../pages/HiveBotChatList';
import { ChatJobsPanel } from './ChatJobsPanel';
import { answerSoFar, attachHiveBot, getHiveBotChat, sendHiveBotMessage, stopHiveBot } from './hivebotChatApi';
import { LiveNowBox } from './LiveStream';
import { TurnView } from './TurnView';
import { speech } from '../voice';
import { ChatVoiceControls } from './talk/ChatVoiceControls';
import { TalkView } from './talk/TalkView';
import { useAutoRead, useReadAlong } from './talk/readAlong';

/**
 * R181 (C6): on the HiveBot page, what HiveBot is doing now in the open chat (the normal chat's live view) and the
 * workflow jobs it started. Joins the chat's live answer again whenever it ends; nothing to show: nothing is drawn.
 */
export function HiveBotLiveWork({ chatId, onDone }: { chatId: string; onDone?: () => void }) {
  const [live, setLive] = useState<ChatEvent[] | null>(null);
  const [now, setNow] = useState(Date.now());
  const [round, setRound] = useState(0);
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
export function HiveBotChatView({ chatId, onChatId, onChanged, phone, onShowList }: {
  /** undefined: a new HiveBot chat (made by the first message). */
  chatId?: string;
  onChatId?: (id: string) => void;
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
  const [input, setInput] = useState('');
  const [now, setNow] = useState(Date.now());
  const [cantSend, setCantSend] = useState(false);
  const [picture, setPicture] = useState<string | null>(null);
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

  const send = async (text: string, spoken = false) => {
    const t = text.trim();
    if (!t || busy) return;
    setInput('');
    setBusy(true);
    setMine(t);
    setLive([]);
    let id = chatId;
    running.current = chatId;
    const turn = sendHiveBotMessage(id ?? '', t, (ev) => {
      // The stream starts with the chat it runs in (a new chat gets its id here, so Stop works at once).
      const head = ev as unknown as { type: string; chatId?: string };
      if (head.type === 'chat' && head.chatId) running.current = id = head.chatId;
      setLive((l) => [...(l ?? []), ev]);
    }, spoken);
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
      </div>
      {problem && <p className="rounded-md border border-amber-700/50 bg-amber-900/20 px-2 py-1.5 text-xs text-amber-200">{problem}</p>}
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
                <TurnView own events={turnOf(m)} onAnswer={busy || m.id !== lastId ? undefined : (t) => void send(t)} onOpenImage={setPicture} speakVoice={m.character ?? ''} />
              ) : (
                <div className="whitespace-pre-wrap break-words">{m.text || (m.status === 'running' && !live ? 'Working on it…' : '')}</div>
              )}
            </div>
          );
        })}
        {mine && <div className="ml-auto max-w-[85%] rounded-lg bg-[#1f2a44] px-3 py-2 text-sm text-slate-100">{mine}</div>}
        {live && (
          <div className="space-y-2" data-testid="hivebot-live">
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
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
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
          <button type="submit" className="btn min-h-10 px-3 text-sm" disabled={!input.trim()}>
            Send
          </button>
        )}
      </form>
    </div>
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
