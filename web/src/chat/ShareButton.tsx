import type { Chat } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { toast } from '../notify';
import { createShare, deleteShare, KIND_LABEL, listShares, setShareActive, shareUrl, when, type ChatShare, type ShareKind } from './shareApi';

/** Share button in the chat header: makes read-only or can-prompt links for this chat and lists its links. */
export function ShareButton({ chat }: { chat: Chat }) {
  const [open, setOpen] = useState(false);
  const [links, setLinks] = useState<ChatShare[]>([]);
  const locked = chat.lock === 'locked';

  const load = () => listShares(chat.id).then(setLinks, () => {});
  useEffect(() => {
    if (open) void load();
  }, [open, chat.id]);

  const copy = (s: ChatShare) =>
    void navigator.clipboard?.writeText(shareUrl(s.token)).then(
      () => toast('Link copied'),
      () => window.prompt('Copy the link', shareUrl(s.token)),
    );

  const make = async (kind: ShareKind) => {
    const s = await createShare(chat.id, kind);
    copy(s);
    await load();
  };

  return (
    <div className="relative">
      <button className="btn-ghost px-2 text-xs" title={locked ? 'Share this chat with a link' : 'Unlocked chats can never be shared'} disabled={!locked} onClick={() => setOpen((o) => !o)}>
        🔗 Share
      </button>
      {open && locked && (
        <div className="absolute right-0 top-full z-30 mt-1 w-80 space-y-2 rounded-lg border border-[#30363d] bg-[#0d1117] p-3 text-sm shadow-xl">
          <p className="text-xs text-slate-400">People with the link need no login and see only this chat.</p>
          <div className="flex gap-2">
            <button className="btn flex-1 text-xs" onClick={() => void make('read')} title="They can read the conversation">
              + Read only link
            </button>
            <button className="btn flex-1 text-xs" onClick={() => void make('prompt')} title="They can read and send prompts into this chat (your model and settings)">
              + Can prompt link
            </button>
          </div>
          {links.length > 0 && (
            <ul className="max-h-60 space-y-1 overflow-auto">
              {links.map((s) => (
                <li key={s.id} className="flex items-center gap-2 rounded border border-[#30363d] px-2 py-1 text-xs">
                  <span className={s.active ? 'text-emerald-300' : 'text-slate-500'}>{s.active ? '●' : '○'}</span>
                  <span className="min-w-0 flex-1 truncate text-slate-300" title={`Made ${when(s.createdAt)} · last used ${when(s.lastUsedAt)}`}>
                    {KIND_LABEL[s.kind]}
                  </span>
                  <button className="text-indigo-300 hover:underline" onClick={() => copy(s)}>
                    copy
                  </button>
                  <button className="text-slate-400 hover:text-slate-100" onClick={() => void setShareActive(s.id, !s.active).then(load)}>
                    {s.active ? 'turn off' : 'turn on'}
                  </button>
                  <button className="text-slate-500 hover:text-red-300" title="Delete this link" onClick={() => void deleteShare(s.id).then(load)}>
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[11px] text-slate-500">All your links: the Shared links tab.</p>
        </div>
      )}
    </div>
  );
}
