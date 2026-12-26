// R187: the files of a HiveBot chat (pictures it made, 3D models, files sent along), like "Chat files" in the own
// chats: open a picture, open a 3D model in the 3D view, download or delete. Only the owner reaches them.
import type { ChatFolderEntry } from '@hivemind/shared';
import { useCallback, useEffect, useState } from 'react';
import { fileUrl } from '../components/AnswerView';
import { deleteHiveBotFile, listHiveBotFiles } from './hivebotChatApi';
import { open3d, useChatCards, view3dFormat } from './model3dView';
import { Loading } from '../components/Motion';

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function HiveBotFiles({ chatId, refresh = 0, onPicture }: { chatId: string; refresh?: number; onPicture?: (path: string) => void }) {
  const [files, setFiles] = useState<ChatFolderEntry[] | null>(null);
  const { cards } = useChatCards();
  const load = useCallback(() => {
    listHiveBotFiles(chatId)
      .then((r) => setFiles(r.files))
      .catch(() => setFiles([]));
  }, [chatId]);
  useEffect(() => {
    load();
  }, [load, refresh]);
  if (!files) return <Loading className="text-xs text-slate-500" />;
  if (!files.length) return <p className="text-xs text-slate-500">Pictures, 3D models and files of this talk are kept here until the chat is deleted.</p>;
  const remove = async (f: ChatFolderEntry) => {
    if (!confirm(`Delete "${f.name}" from this HiveBot chat? Copies in projects stay.`)) return;
    await deleteHiveBotFile(chatId, f.path).catch(() => undefined);
    load();
  };
  return (
    <ul className="space-y-1" data-testid="hivebot-files">
      {files.map((f) => {
        const in3d = view3dFormat(f.path);
        const card = cards.find((c) => (Array.isArray(c.files) ? c.files : []).some((x) => x.path === f.path));
        return (
          <li key={f.path} className="flex min-w-0 items-center gap-2 text-xs">
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left text-sky-300 hover:underline"
              title={f.path}
              onClick={() => {
                if (f.picture) onPicture?.(f.path);
                else if (in3d) open3d({ chatId, path: f.path, name: f.name, bytes: f.size, ...(card && { card }) });
                else window.open(fileUrl(f.path), '_blank', 'noreferrer');
              }}
            >
              {f.picture ? '🖼 ' : in3d ? '🧊 ' : '📄 '}
              {f.name}
            </button>
            <span className="shrink-0 text-slate-500">{size(f.size)}</span>
            <a className="shrink-0 text-slate-400 hover:text-slate-200" href={fileUrl(f.path)} download={f.name} aria-label={`Download ${f.name}`}>
              ⬇
            </a>
            <button type="button" className="shrink-0 text-slate-500 hover:text-red-400" onClick={() => void remove(f)} aria-label={`Delete ${f.name}`}>
              ✕
            </button>
          </li>
        );
      })}
    </ul>
  );
}
