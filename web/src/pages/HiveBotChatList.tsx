import type { ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';

/**
 * R173: the HiveBot chats next to the talk — every talk with the robot, the Windows app or this page, kept until
 * deleted and strictly apart from the own chats. Search, filter by character, guest talks in their own tab, new chat,
 * open (and go on with it), rename, pin and delete.
 */

export interface HiveBotChat {
  id: string;
  title: string;
  kind: 'robot' | 'pc' | 'browser';
  device: string;
  character?: string;
  guest: boolean;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  messages?: number;
  archived?: boolean;
  /** A search hit: a short piece around the match. */
  snippet?: string;
}
export interface HiveBotMessage {
  id: number;
  role: 'user' | 'assistant';
  character?: string;
  text: string;
  createdAt: number;
  /** R180: the agent's answers. */
  status?: 'done' | 'running' | 'stopped' | 'error';
  events?: ChatEvent[];
  /** R187: a user message's pictures are in meta.images. */
  meta?: ChatTurnMessage['meta'] & { images?: string[] };
}

/** One line of the delete log (never a title or text). */
interface BinLog {
  kind: 'chat' | 'hivebot';
  chatId: string;
  what: 'bin' | 'restored' | 'deleted';
  byWhat: string;
  at: number;
}

/** The characters' colours and names (the HiveBot page and the HiveBot list on the Chat page). */
export const HIVEBOT_LOOK: Record<string, { color: string; title: string }> = {
  jev: { color: '#a78bfa', title: 'Jev' },
  jarvis: { color: '#fb923c', title: 'Jarvis' },
  ultron: { color: '#ef4444', title: 'Ultron' },
  vision: { color: '#facc15', title: 'Vision' },
  ghost: { color: '#22d3ee', title: 'Ghost' },
  friday: { color: '#f472b6', title: 'Friday' },
};

const KIND_MARK: Record<HiveBotChat['kind'], { icon: string; title: string } | undefined> = {
  robot: { icon: '🤖', title: 'A talk with the robot' },
  pc: { icon: '🖥', title: 'A talk with the Windows app' },
  browser: undefined,
};

const when = (ms: number) => {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
};

export function HiveBotChatList({
  device,
  look,
  activeId,
  refreshKey,
  onOpen,
  onNew,
  onClose,
}: {
  /** This tab's session: an opened chat becomes its current chat. */
  device: string;
  look: Record<string, { color: string; title: string }>;
  activeId?: string;
  /** Bumped after each answer, so the list shows the newest talk. */
  refreshKey: number;
  onOpen: (chat: HiveBotChat, messages: HiveBotMessage[]) => void;
  onNew: () => void;
  /** On a phone: closes the list. */
  onClose?: () => void;
}) {
  const [tab, setTab] = useState<'mine' | 'guests' | 'archive' | 'bin'>('mine');
  const [inArchive, setInArchive] = useState(true);
  const [log, setLog] = useState<BinLog[]>([]);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [character, setCharacter] = useState('');
  const [chats, setChats] = useState<HiveBotChat[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);

  // Search after a short pause in typing.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const urlFor = (before?: number) => {
    if (tab === 'bin') return '/api/hivebot/bin';
    const p = new URLSearchParams({ limit: '40' });
    if (tab !== 'archive') p.set('guest', tab === 'guests' ? '1' : '0');
    // A search looks in the archive too, unless that is switched off.
    if (tab === 'archive') p.set('archived', '1');
    else if (query && inArchive) p.set('archived', 'all');
    if (query) p.set('q', query);
    if (character) p.set('character', character);
    if (before) p.set('before', String(before));
    return `/api/hivebot/chats?${p}`;
  };

  useEffect(() => {
    let gone = false;
    setLoading(true);
    api<{ chats: HiveBotChat[]; more: boolean; log?: BinLog[] }>(urlFor(), { quiet: true })
      .then((r) => {
        if (gone) return;
        setChats(r.chats);
        setMore(r.more && tab !== 'bin');
        setLog(r.log ?? []);
      })
      .catch(() => {})
      .finally(() => !gone && setLoading(false));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, character, refreshKey, inArchive]);

  const loadMore = () => {
    const last = chats.filter((c) => !c.pinned).at(-1);
    if (!last) return;
    api<{ chats: HiveBotChat[]; more: boolean }>(urlFor(last.updatedAt))
      .then((r) => {
        setChats((list) => [...list, ...r.chats.filter((c) => !list.some((x) => x.id === c.id))]);
        setMore(r.more);
      })
      .catch(() => {});
  };

  const open = async (c: HiveBotChat) => {
    const r = await api<{ chat: HiveBotChat; messages: HiveBotMessage[] }>('/api/hivebot/chats/open', { body: { device, chatId: c.id, last: 200 } }).catch(() => undefined);
    if (r) onOpen(r.chat, r.messages);
  };
  const rename = async (c: HiveBotChat) => {
    const title = prompt('New name for this chat', c.title)?.trim();
    if (!title || title === c.title) return;
    const r = await api<{ chat: HiveBotChat }>(`/api/hivebot/chats/${c.id}`, { method: 'PATCH', body: { title } }).catch(() => undefined);
    if (r) setChats((list) => list.map((x) => (x.id === c.id ? { ...x, title: r.chat.title } : x)));
  };
  const pin = async (c: HiveBotChat) => {
    const r = await api<{ chat: HiveBotChat }>(`/api/hivebot/chats/${c.id}`, { method: 'PATCH', body: { pinned: !c.pinned } }).catch(() => undefined);
    if (!r) return;
    // Pinned ones go on top.
    setChats((list) => {
      const next = list.map((x) => (x.id === c.id ? { ...x, pinned: r.chat.pinned } : x));
      return [...next.filter((x) => x.pinned), ...next.filter((x) => !x.pinned).sort((a, b) => b.updatedAt - a.updatedAt)];
    });
  };
  const gone = (id: string) => setChats((list) => list.filter((x) => x.id !== id));
  const did = (p: Promise<unknown>) => p.then(() => true).catch(() => false);
  /** To the bin: it can be put back, and stays there until it is deleted for good. */
  const remove = async (c: HiveBotChat) => {
    if (await did(api(`/api/hivebot/chats/${c.id}`, { method: 'DELETE' }))) gone(c.id);
  };
  const archive = async (c: HiveBotChat) => {
    const on = !c.archived;
    if (!(await did(api(`/api/hivebot/chats/${c.id}`, { method: 'PATCH', body: { archived: on } })))) return;
    if (query && inArchive && tab !== 'archive') setChats((list) => list.map((x) => (x.id === c.id ? { ...x, archived: on } : x)));
    else gone(c.id);
  };
  const restore = async (c: HiveBotChat) => {
    if (await did(api(`/api/hivebot/bin/${c.id}/restore`, { method: 'POST' }))) gone(c.id);
  };
  const purge = async (c: HiveBotChat) => {
    if (!confirm(`Delete "${c.title}" for good, with its files? This can't be undone.`)) return;
    if (await did(api(`/api/hivebot/bin/${c.id}`, { method: 'DELETE' }))) gone(c.id);
  };
  const emptyBin = async () => {
    if (!confirm(`Delete all ${chats.length} chats in the bin for good, with their files? This can't be undone.`)) return;
    if (await did(api('/api/hivebot/bin', { method: 'DELETE' }))) setChats([]);
  };

  const tabClass = (on: boolean) => `flex-1 rounded-md px-2 py-1.5 text-xs ${on ? 'bg-[#30363d] text-slate-100' : 'text-slate-400 hover:text-slate-200'}`;
  const small = 'rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-[#30363d] hover:text-slate-200';
  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-sm font-semibold text-slate-200">HiveBot chats</h2>
        <button type="button" className="btn min-h-9 px-3 text-xs" onClick={onNew} title="The next question starts a new chat">
          + New chat
        </button>
        {onClose && (
          <button type="button" className="btn-ghost min-h-9 px-3 text-xs md:hidden" onClick={onClose} aria-label="Close the chat list">
            ✕
          </button>
        )}
      </div>
      <div className="flex gap-1 rounded-lg border border-[#30363d] p-0.5" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'mine'} className={tabClass(tab === 'mine')} onClick={() => setTab('mine')}>
          Mine
        </button>
        <button type="button" role="tab" aria-selected={tab === 'guests'} className={tabClass(tab === 'guests')} onClick={() => setTab('guests')} title="Talks in guest (locked) mode">
          Guests
        </button>
        <button type="button" role="tab" aria-selected={tab === 'archive'} className={tabClass(tab === 'archive')} onClick={() => setTab('archive')} title="Older chats. They stay forever; talking in one puts it back in the list">
          Archive
        </button>
        <button type="button" role="tab" aria-selected={tab === 'bin'} className={tabClass(tab === 'bin')} onClick={() => setTab('bin')} title="Chats you deleted. They stay here until you delete them for good">
          Bin
        </button>
      </div>
      {tab !== 'bin' && (
        <>
      <input className="input text-xs" placeholder="Search titles and text" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the HiveBot chats" />
      <select className="input text-xs" value={character} onChange={(e) => setCharacter(e.target.value)} aria-label="Who answered">
        <option value="">Everyone</option>
        {Object.entries(look).map(([id, l]) => (
          <option key={id} value={id}>
            {l.title}
          </option>
        ))}
      </select>
      {query && tab !== 'archive' && (
        <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
          <input type="checkbox" checked={inArchive} onChange={(e) => setInArchive(e.target.checked)} /> Also in the archive
        </label>
      )}
        </>
      )}
      {tab === 'bin' && (
        <div className="flex items-center gap-2 text-[11px] text-slate-400">
          <span className="flex-1">Nothing leaves the bin by itself.</span>
          {chats.length > 0 && (
            <button type="button" className="rounded px-1.5 py-1 text-red-300 hover:bg-red-900/30" onClick={() => void emptyBin()}>
              Empty bin
            </button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {!loading && chats.length === 0 && (
          <p className="px-1 py-4 text-center text-xs text-slate-500">
            {tab === 'bin' ? 'The bin is empty.' : query || character ? 'No chat matches.' : tab === 'archive' ? 'Nothing in the archive yet.' : tab === 'guests' ? 'No guest talks yet.' : 'No talks yet. What you ask here is kept as a chat.'}
          </p>
        )}
        {chats.map((c) => {
          const mark = KIND_MARK[c.kind];
          const who = c.character ? look[c.character] : undefined;
          return (
            <div key={c.id} className={`rounded-lg border px-2 py-1.5 ${c.id === activeId ? 'border-indigo-500 bg-indigo-600/15' : 'border-transparent hover:border-[#30363d] hover:bg-[#161b22]'}`}>
              <button type="button" className="block w-full text-left" disabled={tab === 'bin'} onClick={() => void open(c)} title={tab === 'bin' ? 'Put it back to open it' : 'Open and go on with this chat'}>
                <div className="flex items-center gap-1.5">
                  {c.pinned && (
                    <span className="text-xs text-amber-300" aria-label="Pinned">
                      ★
                    </span>
                  )}
                  {c.guest && (
                    <span className="text-xs" title="Locked: a guest talk" aria-label="Locked: a guest talk">
                      🔒
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-sm text-slate-200">{c.title}</span>
                  {mark && (
                    <span className="text-xs" title={mark.title} aria-label={mark.title}>
                      {mark.icon}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                  {who && <span style={{ color: who.color }}>{who.title}</span>}
                  <span>{when(c.updatedAt)}</span>
                  {c.messages !== undefined && <span>
                      · {Math.ceil(c.messages / 2)} {c.messages <= 2 ? 'turn' : 'turns'}
                    </span>}
                </div>
                {c.archived && tab !== 'archive' && <div className="text-[11px] text-slate-500">In the archive</div>}
                {c.snippet && <div className="line-clamp-2 break-words text-[11px] text-slate-400">{c.snippet}</div>}
              </button>
              {tab === 'bin' ? (
                <div className="mt-1 flex gap-1">
                  <button type="button" className={small} onClick={() => void restore(c)}>
                    Put back
                  </button>
                  <button type="button" className="rounded px-1.5 py-0.5 text-[11px] text-red-300/80 hover:bg-red-900/30 hover:text-red-200" onClick={() => void purge(c)}>
                    Delete for good
                  </button>
                </div>
              ) : (
              <div className="mt-1 flex flex-wrap gap-1">
                <button type="button" className={small} onClick={() => void rename(c)}>
                  Rename
                </button>
                <button type="button" className={small} onClick={() => void pin(c)}>
                  {c.pinned ? 'Unpin' : 'Pin'}
                </button>
                <button type="button" className={small} onClick={() => void archive(c)}>
                  {c.archived ? 'Back to the list' : 'Archive'}
                </button>
                <button type="button" className="rounded px-1.5 py-0.5 text-[11px] text-red-300/80 hover:bg-red-900/30 hover:text-red-200" onClick={() => void remove(c)} title="To the bin (you can put it back)">
                  Delete
                </button>
              </div>
              )}
            </div>
          );
        })}
        {more && (
          <button type="button" className="btn-ghost w-full text-xs" onClick={loadMore}>
            Show older chats
          </button>
        )}
        {tab === 'bin' && log.length > 0 && (
          <details className="px-1 pt-2 text-[11px] text-slate-500">
            <summary className="cursor-pointer">What happened to deleted chats</summary>
            {log.map((l, i) => (
              <div key={i} className="break-words">
                {new Date(l.at).toLocaleString()}: {l.what === 'bin' ? 'to the bin' : l.what === 'restored' ? 'put back' : 'deleted for good'} by {l.byWhat} ({l.kind === 'chat' ? 'own chat' : 'HiveBot chat'} {l.chatId})
              </div>
            ))}
          </details>
        )}
      </div>
    </div>
  );
}

interface NightView {
  mode: 'archive' | 'memory' | 'off';
  archiveDays: number;
  running?: boolean;
  log: { at: string; chats: number; facts: number; archived: number; stopped?: string; note?: string }[];
}

/** R191: what HiveMind does with the HiveBot chats at night: memory from the talks, then the archive. */
export function HiveBotNightSettings() {
  const [n, setN] = useState<NightView>();
  const load = () => api<{ night?: NightView }>('/api/hivebot/chats/settings', { quiet: true }).then((r) => setN(r.night)).catch(() => {});
  useEffect(() => void load(), []);
  if (!n) return null;
  const save = (night: { mode?: string; archiveDays?: number }) =>
    api<{ night?: NightView }>('/api/hivebot/chats/settings', { method: 'PUT', body: { night } }).then((r) => setN(r.night)).catch(() => {});
  const last = n.log[0];
  return (
    <details className="w-full rounded-lg border border-[#30363d] p-3 text-sm">
      <summary className="cursor-pointer text-slate-200">Memory and archive of the chats</summary>
      <p className="mt-2 text-xs text-slate-400">
        At night HiveMind reads your HiveBot chats of that day and keeps what matters in memory, with a link to the chat. The chats stay in the list; pick "Make memory, then archive" to clear the list every night (an archived chat
        stays forever: you can search it, open it and go on with it). Guest talks never go into memory.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-300">
        <label className="flex items-center gap-1.5">
          At night
          <select className="input w-auto text-xs" value={n.mode} onChange={(e) => void save({ mode: e.target.value })}>
            <option value="memory">Make memory, keep the chats in the list</option>
            <option value="archive">Make memory, then archive</option>
            <option value="off">Nothing</option>
          </select>
        </label>
        {n.mode === 'archive' && <label className="flex items-center gap-1.5">
          Archive after
          <input className="input w-16 text-xs" type="number" min={1} max={3650} defaultValue={n.archiveDays} onBlur={(e) => Number(e.target.value) >= 1 && Number(e.target.value) !== n.archiveDays && void save({ archiveDays: Number(e.target.value) })} />
          days without use
        </label>}
      </div>
      {last && (
        <p className="mt-2 text-[11px] text-slate-500">
          Last time ({new Date(last.at).toLocaleString()}): {last.chats} chats read, {last.facts} facts kept, {last.archived} archived.{last.stopped ? ` ${last.stopped}.` : ''}
          {last.note ? ` ${last.note}` : ''}
        </p>
      )}
    </details>
  );
}
