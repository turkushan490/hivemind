import { useEffect, useState } from 'react';
import { api } from '../api';

interface Notice {
  id: string;
  chatId?: string;
  text: string;
  at: number;
}

/**
 * R294: messages from chats (a reminder, a planned task that is done, notify_me). Unlike a toast they stay until they
 * are read, on every tab and after a reload.
 */
export function ChatNotices() {
  const [list, setList] = useState<Notice[]>([]);
  useEffect(() => {
    const load = () => api<{ notices: Notice[] }>('/api/chat-notices', { quiet: true }).then((r) => setList(r.notices)).catch(() => {});
    void load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  if (!list.length) return null;
  const read = (n: Notice) => {
    setList((l) => l.filter((x) => x.id !== n.id));
    void api(`/api/chat-notices/${n.id}/seen`, { method: 'POST' }).catch(() => {});
  };
  const open = (n: Notice) => {
    read(n);
    // R302: a HiveBot chat opens on its own page.
    if (n.chatId?.startsWith('hb-')) return void location.assign(`/?tab=hivebot&hivebot=${encodeURIComponent(n.chatId)}`);
    try {
      localStorage.setItem('hm.chatv2.current', JSON.stringify(n.chatId));
    } catch {}
    window.dispatchEvent(new CustomEvent('hm:open-chat', { detail: { id: n.chatId } }));
  };
  return (
    <div className="fixed top-16 right-2 z-[55] flex max-h-[60vh] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto sm:right-4" aria-label="Messages from your chats">
      {list.slice(0, 5).map((n) => (
        <div key={n.id} role="status" className="rounded-lg border border-indigo-500/60 bg-[#161b22] p-3 text-sm text-slate-200 shadow-2xl">
          <p className="break-words whitespace-pre-line">{n.text}</p>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-xs text-slate-500">{new Date(n.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>
            {n.chatId && (
              <button className="btn-ghost ml-auto min-h-9 text-xs" onClick={() => open(n)}>
                Open chat
              </button>
            )}
            <button className={`btn-ghost min-h-9 text-xs ${n.chatId ? '' : 'ml-auto'}`} onClick={() => read(n)}>
              OK
            </button>
          </div>
        </div>
      ))}
      {list.length > 5 && <p className="rounded bg-[#161b22] px-3 py-1 text-xs text-slate-400">{list.length - 5} more</p>}
    </div>
  );
}
