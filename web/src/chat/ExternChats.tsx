import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { AnswerView } from '../components/AnswerView';
import { ApiConfig } from '../components/ApiConfig';

/** R320: the External tab: what programs outside HiveMind (Claude Code, games, scripts) asked through /v1. Read only. */

interface Chat { id: string; title: string; client: string; createdAt: number; updatedAt: number; messages: number; busy: boolean }
export interface ExternRow {
  id: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  tools?: { name: string; arguments: string }[];
  model?: string;
  tokensPerSec?: number;
  ms?: number;
  status: string;
  at: number;
  /** While it runs: "writing", "waiting for the GPU"… */
  state?: string;
}

export const duration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};

/** The line above a chat: who is connected, and the numbers of its newest answer. */
export function connectedLine(client: string, rows: ExternRow[]): string {
  const last = rows.filter((r) => r.role === 'assistant').at(-1);
  return [`Connected from outside: ${client}`, last?.model, last?.tokensPerSec && `${Math.round(last.tokensPerSec)} tokens/s`, last?.ms !== undefined && duration(last.ms)].filter(Boolean).join(' · ');
}

/** The rows from `from` on came in again; the ones before it stay as they are. */
export const mergeRows = (old: ExternRow[], from: number, fresh: ExternRow[]) => [...old.filter((r) => r.id < from), ...fresh];
/** Where the next refresh starts: the first answer still running, else the newest row. */
export const refreshFrom = (rows: ExternRow[]) => (rows.find((r) => r.status === 'running') ?? rows.at(-1))?.id ?? 0;

/** A tool's arguments readable: a file it wrote as lines, not as one JSON string. */
export function argsText(json: string): string {
  try {
    const v = JSON.parse(json) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.entries(v).map(([k, x]) => `${k}: ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n');
  } catch {
    /* cut off or not JSON: as it came */
  }
  return json;
}

const when = (ms: number) => {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
};

function Folded({ title, text }: { title: string; text: string }) {
  return (
    <details className="max-w-[95%] rounded-md border border-[#30363d] px-2 py-1.5 text-xs text-slate-400">
      <summary className="cursor-pointer break-words">{title}</summary>
      <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words text-slate-300">{text}</pre>
    </details>
  );
}

const Row = memo(function Row({ m }: { m: ExternRow }) {
  if (m.role === 'system') return <Folded title="System text" text={m.text} />;
  if (m.role === 'tool') return <Folded title="Tool result" text={m.text} />;
  if (m.role === 'user') return <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-[#1f2a44] px-3 py-2 text-sm text-slate-100">{m.text}</div>;
  const running = m.status === 'running';
  return (
    <div className={`min-w-0 max-w-[95%] space-y-1.5 text-sm text-slate-200 ${m.status === 'failed' ? 'rounded-md border border-red-800/60 bg-red-950/30 px-3 py-2' : ''}`}>
      {m.text && <AnswerView text={m.text} live={running} />}
      {m.tools?.map((t, i) => <Folded key={i} title={`Used ${t.name}`} text={argsText(t.arguments)} />)}
      {running && <p className="animate-pulse text-xs text-emerald-300">{m.state ?? 'working'}…</p>}
      {m.status === 'restarted' && <p className="text-xs text-amber-300">HiveMind restarted here. Asked again, it goes on below.</p>}
      {m.status === 'stopped' && <p className="text-xs text-amber-300">Stopped before it was done.</p>}
      {m.status === 'failed' && <p className="text-xs text-red-300">This request failed.</p>}
    </div>
  );
});

export function ExternChats({ active, phone, listSwitch, onContinue }: { active: boolean; phone: boolean; listSwitch: ReactNode; onContinue: (chatId: string) => void }) {
  const [chats, setChats] = useState<Chat[]>();
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [archived, setArchived] = useState(false);
  const [openId, setOpenId] = useState('');
  const [open, setOpen] = useState<{ chat: Chat; rows: ExternRow[] }>();
  const [binned, setBinned] = useState<Chat>();
  const [round, setRound] = useState(0);
  const [making, setMaking] = useState(false);
  const [connect, setConnect] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const rows = open?.rows ?? [];

  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  // The list: again every few seconds while the tab is looked at.
  useEffect(() => {
    if (!active) return;
    let gone = false;
    let t: ReturnType<typeof setTimeout>;
    const load = async () => {
      if (!document.hidden) {
        const r = await api<{ chats: Chat[] }>(`/api/extern?q=${encodeURIComponent(query)}${archived ? '&archived=1' : ''}`, { quiet: true }).catch(() => undefined);
        if (gone) return;
        if (r) setChats(r.chats);
      }
      t = setTimeout(load, 3000);
    };
    void load();
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [active, query, round, archived]);

  // The open chat: whole when opened, then every second what is new.
  useEffect(() => {
    if (!openId || !active) return;
    let gone = false;
    let t: ReturnType<typeof setTimeout>;
    let have: ExternRow[] = [];
    const load = async () => {
      if (!document.hidden) {
        const from = refreshFrom(have);
        try {
          const r = await api<{ chat: Chat; messages: ExternRow[] }>(`/api/extern/${openId}?from=${from}`, { quiet: true });
          if (gone) return;
          const same = JSON.stringify(have.filter((x) => x.id >= from)) === JSON.stringify(r.messages);
          if (!same) have = mergeRows(have, from, r.messages);
          setOpen({ chat: r.chat, rows: have });
        } catch {
          if (gone) return;
        }
      }
      t = setTimeout(load, have.some((x) => x.status === 'running') ? 1000 : 3000);
    };
    void load();
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [openId, active]);

  useEffect(() => {
    if (stick.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [open?.rows]);

  const show = (id: string) => {
    if (id === openId) return;
    stick.current = true;
    setOpen(undefined);
    setOpenId(id);
  };
  const bin = async (c: Chat, away: boolean) => {
    if (!(await api(`/api/extern/${c.id}/bin`, { body: { away } }).catch(() => undefined))) return;
    setBinned(away ? c : undefined);
    show(away ? '' : c.id);
    setRound((n) => n + 1);
  };
  const goOn = async () => {
    setMaking(true);
    const r = await api<{ id: string }>(`/api/extern/${openId}/continue`, { method: 'POST' }).catch(() => undefined);
    setMaking(false);
    if (r) onContinue(r.id);
  };

  const list = (
    <aside className={`${phone ? 'w-full' : 'w-64 shrink-0'} flex min-h-0 flex-col gap-2`} data-testid="extern-list">
      <input className="input w-full text-sm" placeholder="Search titles and text" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the external chats" />
      {phone && !!chats?.length && (
        <button type="button" className="btn min-h-10 text-sm" onClick={() => setConnect(true)}>
          Connect a program
        </button>
      )}
      {binned && (
        <div className="flex items-center gap-2 rounded-md border border-[#30363d] px-2 py-1.5 text-xs text-slate-400">
          <span className="min-w-0 flex-1 truncate">In the bin: {binned.title}</span>
          <button type="button" className="shrink-0 text-sky-300 hover:underline" onClick={() => void bin(binned, false)}>
            Put back
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {chats?.map((c) => (
          <button key={c.id} type="button" aria-current={c.id === openId} onClick={() => show(c.id)} className={`block w-full rounded-lg border px-2 py-1.5 text-left ${c.id === openId ? 'border-indigo-500 bg-indigo-600/15' : 'border-transparent hover:border-[#30363d] hover:bg-[#161b22]'}`}>
            <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
              {c.busy && <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-400" role="img" aria-label="Busy now" title="Busy now" />}
              <span className="min-w-0 flex-1 truncate font-semibold text-indigo-300">{c.client}</span>
              <span className="shrink-0">{when(c.updatedAt)}</span>
            </span>
            <span className="block truncate text-sm text-slate-200">{c.title}</span>
          </button>
        ))}
        {chats?.length === 0 && query && <p className="px-1 py-4 text-center text-xs text-slate-500">No chat matches.</p>}
        {archived && chats?.length === 0 && !query && <p className="px-1 py-4 text-center text-xs text-slate-500">Nothing archived yet.</p>}
        {phone && !archived && chats?.length === 0 && !query && <HowTo onConnect={() => setConnect(true)} />}
      </div>
      <button
        type="button"
        className="min-h-9 text-xs text-slate-400 hover:text-white"
        title="A chat goes to the archive after a day without questions, and into the memory"
        onClick={() => {
          setChats(undefined);
          show('');
          setArchived(!archived);
        }}
      >
        {archived ? '← Back to the last day' : '🗄 Archive (older than a day)'}
      </button>
      {listSwitch}
    </aside>
  );
  const config = connect && <ApiConfig onClose={() => setConnect(false)} />;
  if (phone && !openId) return <>{list}{config}</>;

  return (
    <>
      {!phone && list}
      {config}
      <main className="flex min-w-0 flex-1 flex-col gap-2 overflow-hidden rounded-lg border border-[#30363d] bg-[#0d1117] p-3" data-testid="extern-chat">
        {!openId && !!chats?.length && (
          <button type="button" className="btn min-h-9 self-end px-3 text-xs" onClick={() => setConnect(true)}>
            Connect a program
          </button>
        )}
        {!openId && (chats?.length === 0 && !query && !archived ? <HowTo onConnect={() => setConnect(true)} /> : <p className="py-6 text-center text-xs text-slate-500">Pick a chat on the left.</p>)}
        {openId && (
          <div className="flex flex-wrap items-center gap-2 border-b border-[#30363d] pb-2">
            {phone && (
              <button type="button" className="btn-ghost min-h-10 px-2 text-sm" onClick={() => show('')} aria-label="Back to the list">
                ←
              </button>
            )}
            <div className="min-w-0 flex-1 basis-48">
              <h2 className="truncate text-sm font-semibold text-slate-200">{open?.chat.title}</h2>
              {open && (
                <p className="break-words text-xs text-slate-400">
                  {open.chat.busy && <span className="mr-1.5 inline-block h-2 w-2 animate-pulse rounded-full bg-emerald-400" role="img" aria-label="Busy now" />}
                  {connectedLine(open.chat.client, rows)}
                </p>
              )}
            </div>
            {open && (
              <div className="flex shrink-0 gap-2">
                <button type="button" className="btn min-h-9 px-3 text-xs" disabled={making || open.chat.busy} onClick={() => void goOn()} title={open.chat.busy ? 'It is still busy' : 'Makes a normal chat with these messages'}>
                  Go on in a chat
                </button>
                <button type="button" className="btn-ghost min-h-9 px-3 text-xs" onClick={() => setConnect(true)}>
                  API key
                </button>
                <button type="button" className="btn-ghost min-h-9 px-3 text-xs" onClick={() => void bin(open.chat, true)}>
                  Move to bin
                </button>
              </div>
            )}
          </div>
        )}
        {openId && (
          <div
            ref={scroller}
            className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1"
            onScroll={(e) => {
              const b = e.currentTarget;
              stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 60;
            }}
          >
            {rows.map((m) => (
              <Row key={m.id} m={m} />
            ))}
          </div>
        )}
      </main>
    </>
  );
}

function HowTo({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="mx-auto max-w-xl space-y-3 py-6 text-center text-sm text-slate-400" data-testid="extern-howto">
      <p>Connect a program, and what it asks your models shows up here.</p>
      <button type="button" className="btn min-h-10 px-4" onClick={onConnect}>
        Connect a program
      </button>
    </div>
  );
}
