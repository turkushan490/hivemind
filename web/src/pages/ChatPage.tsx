import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { AnswerView } from '../components/AnswerView';
import { toast } from '../notify';
import { useIsPhone } from '../phone';
import { useStored } from '../stored';
import { useOnUnlockChange } from '../unlock';
import { buildChatBody, CHAT_MODES, type ChatMode, type ChatTarget } from '../chat/request';

/**
 * Track C: a personal typed chat ("like Claude's chat") in the Use area. One continuous conversation that keeps
 * context across messages AND across agent/model switches, using one stable `vars.session` id on top of the
 * memory backbone (hivebotSessions + the /v1 chat endpoint). Pick an agent (canvas) or a raw model and a mode
 * (Unlocked / Picture prompt / Locked / Talk & build) that stay active for the whole conversation.
 */

/** One /v1 model entry: a canvas (agent) has no `hivemind.kind`; a single model has `hivemind.kind === 'model'`. */
interface ModelItem {
  id: string;
  name?: string;
  slug?: string;
  description?: string;
  hivemind?: { kind?: string; local?: boolean };
}

interface Msg {
  role: 'user' | 'assistant' | 'note';
  content: string;
  /** Who answered (a HiveBot character), for the label + colour. */
  who?: string;
}

/** HiveBot character colours (same as the HiveBot page). */
const LOOK: Record<string, { color: string; title: string }> = {
  jev: { color: '#a78bfa', title: 'Jev' },
  jarvis: { color: '#fb923c', title: 'Jarvis' },
  ultron: { color: '#ef4444', title: 'Ultron' },
  vision: { color: '#facc15', title: 'Vision' },
  ghost: { color: '#22d3ee', title: 'Ghost' },
  friday: { color: '#f472b6', title: 'Friday' },
};
const CHARACTERS = ['auto', 'vision', 'jarvis', 'ultron', 'jev', 'ghost'];

const newSession = () => `chat-${Math.random().toString(36).slice(2, 10)}`;

/** A canvas is a HiveBot "brain" (routes by character) when its id/slug/name mentions hivebot. */
const looksHiveBot = (m: ModelItem) =>
  /hivebot/i.test(m.id) || /hivebot/i.test(m.slug ?? '') || /hivebot/i.test(m.name ?? '');

export function ChatPage({ active }: { active: boolean }) {
  const phone = useIsPhone();
  const [items, setItems] = useState<ModelItem[] | null>(null);
  const [targetId, setTargetId] = useStored('chat.target', '');
  const [character, setCharacter] = useStored('chat.character', 'auto');
  const [mode, setMode] = useStored<ChatMode>('chat.mode', 'unlocked');
  const [session, setSession] = useStored('chat.session', '');
  const [messages, setMessages] = useStored<Msg[]>('chat.log', []);
  const [input, setInput] = useState('');
  const [live, setLive] = useState(''); // the answer as it streams in
  const [liveWho, setLiveWho] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const abort = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // A session id the moment we first need one, so the server keeps this chat's memory.
  useEffect(() => {
    if (!session) setSession(newSession());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadModels = () =>
    api<{ data: ModelItem[] }>('/v1/models', { quiet: true })
      .then((r) => setItems(r.data ?? []))
      .catch(() => setItems([]));
  useEffect(() => {
    if (active && !items) loadModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  // Unlock mode switched: hidden canvases come or go.
  useOnUnlockChange(() => void loadModels());

  const agents = useMemo(() => (items ?? []).filter((m) => m.hivemind?.kind !== 'model'), [items]);
  const models = useMemo(() => (items ?? []).filter((m) => m.hivemind?.kind === 'model'), [items]);

  // The chosen target, falling back to a HiveBot brain, then the first agent, then the first model.
  const target = useMemo(() => {
    const all = [...agents, ...models];
    return all.find((m) => m.id === targetId) ?? agents.find(looksHiveBot) ?? all[0];
  }, [agents, models, targetId]);
  const isHiveBot = !!target && agents.includes(target) && looksHiveBot(target);

  // Keep the newest message in view.
  useEffect(() => {
    if (active) endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages, live, active]);

  const modeInfo = CHAT_MODES.find((m) => m.id === mode)!;

  const stop = () => {
    abort.current?.abort();
    abort.current = null;
    setBusy(false);
  };

  const newChat = () => {
    stop();
    setMessages([]);
    setLive('');
    setErr('');
    setSession(newSession());
  };

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy || !target) return;
    setErr('');
    const chatTarget: ChatTarget = { id: target.id, isAgent: agents.includes(target), isHiveBot };
    const transcript = messages.filter((m): m is Msg & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant');
    setMessages([...messages, { role: 'user', content: q }]);
    setInput('');
    setBusy(true);
    setLive('');
    setLiveWho(isHiveBot && character !== 'auto' ? character : undefined);
    const ctl = new AbortController();
    abort.current = ctl;
    let who = isHiveBot && character !== 'auto' ? character : undefined;
    let out = '';
    let skip = '';
    try {
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildChatBody({ target: chatTarget, character, mode, session, transcript, question: q })),
      });
      if (!res.ok || !res.body) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error?.message ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const lineStr = buf.slice(0, i).trim();
          buf = buf.slice(i + 2);
          if (!lineStr.startsWith('data:') || lineStr.endsWith('[DONE]')) continue;
          const d = JSON.parse(lineStr.slice(5)) as {
            type?: string;
            character?: string;
            choices?: { delta?: { content?: string } }[];
            hivemind?: { skip?: string; character?: string };
          };
          // Who answers, shown right away (HiveBot picks a character).
          if ((d.type === 'route' && d.character) || d.hivemind?.character) {
            who = (d.type === 'route' ? d.character : d.hivemind?.character) || who;
            setLiveWho(who);
          }
          if (d.hivemind?.skip) skip = d.hivemind.skip;
          const c = d.choices?.[0]?.delta?.content;
          if (c) {
            out += c;
            setLive(out);
          }
        }
      }
      if (out.trim()) setMessages((m) => [...m, { role: 'assistant', content: out.trim(), who }]);
      else if (skip)
        setMessages((m) => [...m, { role: 'note', content: skip === 'tv' ? '(ignored — that looked like background talk)' : "(didn't catch that — try rephrasing)" }]);
      else setErr('No answer came back.');
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setErr((e as Error).message);
        toast(`Chat: ${(e as Error).message}`);
      }
    } finally {
      setLive('');
      setLiveWho(undefined);
      setBusy(false);
      abort.current = null;
    }
  };

  if (items === null) return null;
  const targetName = (m: ModelItem) => m.name || m.id;

  return (
    <div className={`mx-auto flex max-w-3xl flex-col gap-3 ${phone ? 'pb-28' : ''}`}>
      {/* Pick an agent/model and a mode that stay active for the whole conversation. */}
      <div className="card space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Chat with
            <select
              className="input min-w-52"
              value={target?.id ?? ''}
              onChange={(e) => setTargetId(e.target.value)}
            >
              {agents.length > 0 && (
                <optgroup label="Agents (workflows)">
                  {agents.map((m) => (
                    <option key={m.id} value={m.id}>
                      {targetName(m)}
                    </option>
                  ))}
                </optgroup>
              )}
              {models.length > 0 && (
                <optgroup label="Models">
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {targetName(m)}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>

          {isHiveBot && (
            <label className="flex flex-col gap-1 text-xs text-slate-400">
              Who answers
              <select className="input" value={character} onChange={(e) => setCharacter(e.target.value)}>
                {CHARACTERS.map((c) => (
                  <option key={c} value={c}>
                    {c === 'auto' ? 'Auto (HiveMind picks)' : LOOK[c]?.title ?? c}
                  </option>
                ))}
              </select>
            </label>
          )}

          <button className="btn-ghost ml-auto h-9 self-end px-3 text-sm" onClick={newChat} title="Start a fresh conversation (new memory)">
            ＋ New chat
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {CHAT_MODES.map((m) => (
            <button
              key={m.id}
              onClick={() => setMode(m.id)}
              className={`rounded-full border px-3 py-1 text-sm ${
                mode === m.id ? 'border-indigo-500 bg-indigo-500/20 font-medium text-indigo-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'
              }`}
            >
              {m.label}
            </button>
          ))}
          <span className="w-full text-xs text-slate-500 sm:w-auto sm:pl-2">{modeInfo.hint}</span>
        </div>
      </div>

      {items.length === 0 && (
        <div className="card text-center text-sm text-slate-400">No agents or models available yet. Build a workflow (or enable models) and it shows up here.</div>
      )}

      {/* The conversation. */}
      <div className="min-h-40 space-y-3">
        {messages.length === 0 && !live && (
          <div className="py-10 text-center text-sm text-slate-500">
            Start chatting. This conversation remembers what you talked about — even if you switch agent or model.
          </div>
        )}
        {messages.map((m, i) =>
          m.role === 'note' ? (
            <div key={i} className="text-center text-xs text-slate-500">
              {m.content}
            </div>
          ) : m.role === 'user' ? (
            <div key={i} className="ml-auto max-w-[85%] rounded-2xl bg-indigo-600/25 px-4 py-2 text-sm whitespace-pre-wrap">
              {m.content}
            </div>
          ) : (
            <div key={i} className="max-w-[90%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-2">
              {m.who && LOOK[m.who] && (
                <div className="mb-1 text-xs font-semibold" style={{ color: LOOK[m.who].color }}>
                  {LOOK[m.who].title}
                </div>
              )}
              <AnswerView text={m.content} compact />
            </div>
          ),
        )}
        {busy && (
          <div className="max-w-[90%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-2">
            {liveWho && LOOK[liveWho] && (
              <div className="mb-1 text-xs font-semibold" style={{ color: LOOK[liveWho].color }}>
                {LOOK[liveWho].title}
              </div>
            )}
            {live ? <AnswerView text={live} compact /> : <span className="text-sm text-slate-500">Thinking…</span>}
          </div>
        )}
        {err && <div className="rounded-md border border-red-800 bg-red-950/40 p-2 text-xs text-red-200">{err}</div>}
        <div ref={endRef} />
      </div>

      {/* The message box, pinned to the bottom on a phone like a chat app. */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
        className={`flex items-end gap-2 ${phone ? 'fixed inset-x-0 bottom-14 z-30 border-t border-[#30363d] bg-[#0d1117] p-2' : ''}`}
      >
        <textarea
          className="input flex-1 resize-none"
          rows={phone ? 1 : 2}
          placeholder={mode === 'talkbuild' ? 'Tell it what to build — it can ask you questions first…' : `Message ${target ? targetName(target) : ''}…`}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter makes a new line.
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          autoFocus={!phone}
        />
        {busy ? (
          <button type="button" className="btn h-12 shrink-0 bg-red-600 px-5 hover:bg-red-500" onClick={stop}>
            Stop
          </button>
        ) : (
          <button className="btn h-12 shrink-0 px-6" disabled={!input.trim() || !target}>
            Send
          </button>
        )}
      </form>

      <p className="text-center text-xs text-slate-500">
        One conversation with its own memory (kept on the server for a week, and across agent/model switches). “New chat” starts a fresh memory.
      </p>
    </div>
  );
}
