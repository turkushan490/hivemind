import { useEffect, useState } from 'react';
import { toast } from '../notify';
import { deleteAllShares, deleteShare, KIND_LABEL, listShares, setShareActive, shareUrl, stopAllShares, when, type ChatShare } from '../chat/shareApi';

/** Shared links tab: every chat link you made; turn them on/off, delete them, or stop/delete all at once. */
export function SharedLinks({ active }: { active: boolean }) {
  const [list, setList] = useState<ChatShare[]>([]);
  const load = () => listShares().then(setList, () => {});
  useEffect(() => {
    if (active) void load();
  }, [active]);

  const copy = (s: ChatShare) =>
    void navigator.clipboard?.writeText(shareUrl(s.token)).then(
      () => toast('Link copied'),
      () => window.prompt('Copy the link', shareUrl(s.token)),
    );

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Shared links</h2>
        <span className="text-sm text-slate-400">Links to your chats. People with a link need no login and see only that chat.</span>
        <span className="ml-auto flex gap-2">
          <button className="btn-ghost" onClick={load}>
            Refresh
          </button>
          <button
            className="btn-ghost text-amber-300"
            disabled={!list.some((s) => s.active)}
            onClick={async () => {
              if (!confirm('Turn off all shared links? Anyone using one is cut off.')) return;
              await stopAllShares();
              void load();
            }}
          >
            Stop all
          </button>
          <button
            className="btn-ghost text-red-400"
            disabled={!list.length}
            onClick={async () => {
              if (!confirm('Delete all shared links? This cannot be undone.')) return;
              await deleteAllShares();
              void load();
            }}
          >
            Delete all
          </button>
        </span>
      </div>
      {list.length === 0 ? (
        <p className="text-sm text-slate-400">No shared links. Make one with 🔗 Share in a chat.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="py-1 pr-3 font-normal">Chat</th>
                <th className="py-1 pr-3 font-normal">Kind</th>
                <th className="py-1 pr-3 font-normal">Status</th>
                <th className="py-1 pr-3 font-normal">Created</th>
                <th className="py-1 pr-3 font-normal">Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id} className="border-t border-[#30363d]">
                  <td className="max-w-xs truncate py-1.5 pr-3 text-slate-200" title={s.chatTitle}>
                    {s.chatTitle}
                  </td>
                  <td className="py-1.5 pr-3 text-slate-300">{KIND_LABEL[s.kind]}</td>
                  <td className={`py-1.5 pr-3 ${s.active ? 'text-emerald-300' : 'text-slate-500'}`}>{s.active ? 'Active' : 'Off'}</td>
                  <td className="whitespace-nowrap py-1.5 pr-3 text-xs text-slate-400">{when(s.createdAt)}</td>
                  <td className="whitespace-nowrap py-1.5 pr-3 text-xs text-slate-400">{when(s.lastUsedAt)}</td>
                  <td className="whitespace-nowrap py-1.5 text-right">
                    <button className="btn-ghost px-2 text-xs" onClick={() => copy(s)}>
                      Copy link
                    </button>
                    <button className="btn-ghost px-2 text-xs" onClick={() => void setShareActive(s.id, !s.active).then(load)}>
                      {s.active ? 'Turn off' : 'Turn on'}
                    </button>
                    <button className="btn-ghost px-2 text-xs text-red-400" onClick={() => void deleteShare(s.id).then(load)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
