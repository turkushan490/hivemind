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
  const [tab, setTab] = useState<'mine' | 'guests'>('mine');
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
    const p = new URLSearchParams({ guest: tab === 'guests' ? '1' : '0', limit: '40' });
    if (query) p.set('q', query);
    if (character) p.set('character', character);
    if (before) p.set('before', String(before));
    return `/api/hivebot/chats?${p}`;
  };

  useEffect(() => {
    let gone = false;
    setLoading(true);
    api<{ chats: HiveBotChat[]; more: boolean }>(urlFor(), { quiet: true })
      .then((r) => {
        if (gone) return;
        setChats(r.chats);
        setMore(r.more);
      })
      .catch(() => {})
      .finally(() => !gone && setLoading(false));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, character, refreshKey]);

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
  const remove = async (c: HiveBotChat) => {
    if (!confirm(`Delete the chat "${c.title}"? This can't be undone.`)) return;
    const ok = await api(`/api/hivebot/chats/${c.id}`, { method: 'DELETE' }).then(
      () => true,
      () => false,
    );
    if (ok) setChats((list) => list.filter((x) => x.id !== c.id));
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
      </div>
      <input className="input text-xs" placeholder="Search titles and text" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the HiveBot chats" />
      <select className="input text-xs" value={character} onChange={(e) => setCharacter(e.target.value)} aria-label="Who answered">
        <option value="">Everyone</option>
        {Object.entries(look).map(([id, l]) => (
          <option key={id} value={id}>
            {l.title}
          </option>
        ))}
      </select>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {!loading && chats.length === 0 && (
          <p className="px-1 py-4 text-center text-xs text-slate-500">
            {query || character ? 'No chat matches.' : tab === 'guests' ? 'No guest talks yet.' : 'No talks yet. What you ask here is kept as a chat.'}
          </p>
        )}
        {chats.map((c) => {
          const mark = KIND_MARK[c.kind];
          const who = c.character ? look[c.character] : undefined;
          return (
            <div key={c.id} className={`rounded-lg border px-2 py-1.5 ${c.id === activeId ? 'border-indigo-500 bg-indigo-600/15' : 'border-transparent hover:border-[#30363d] hover:bg-[#161b22]'}`}>
              <button type="button" className="block w-full text-left" onClick={() => void open(c)} title="Open and go on with this chat">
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
              </button>
              <div className="mt-1 flex gap-1">
                <button type="button" className={small} onClick={() => void rename(c)}>
                  Rename
                </button>
                <button type="button" className={small} onClick={() => void pin(c)}>
                  {c.pinned ? 'Unpin' : 'Pin'}
                </button>
                <button type="button" className="rounded px-1.5 py-0.5 text-[11px] text-red-300/80 hover:bg-red-900/30 hover:text-red-200" onClick={() => void remove(c)}>
                  Delete
                </button>
              </div>
            </div>
          );
        })}
        {more && (
          <button type="button" className="btn-ghost w-full text-xs" onClick={loadMore}>
            Show older chats
          </button>
        )}
      </div>
    </div>
  );
}
