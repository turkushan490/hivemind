// R159: the chat's one 3D view, over the chat (full screen on a phone). Any 3D file opens here: a card's model, a file
// in "Chat files", an STL the user uploaded. The viewer and its loaders are one lazy chunk, loaded only when opened.
// "Use these marks" puts the marks above the message box and closes the view (the paint stays until sent or cleared).
import type { Model3dMarks } from '@hivemind/shared';
import { lazy, Suspense, useCallback } from 'react';
import { ChunkBoundary } from '../components/ChunkBoundary';
import { cardViewFile, close3d, open3d, setMarksDraft, useChatCards, useOpen3d, versionsOf } from './model3dView';

const Viewer = lazy(() => import('./Model3dViewer'));

export function Model3dHost({ chatId }: { chatId?: string }) {
  const target = useOpen3d();
  const { cards } = useChatCards();
  const onMarks = useCallback(
    (marks: Model3dMarks, snapshot: string) => {
      if (!target) return;
      setMarksDraft({ chatId: target.chatId, marks, snapshot });
      close3d();
    },
    [target],
  );
  if (!target || (chatId && target.chatId !== chatId)) return null;
  const versions = versionsOf(cards, target.card).map((c) => ({
    version: c.version,
    open: () => {
      const f = cardViewFile(c);
      if (f) open3d({ chatId: target.chatId, path: f.path, name: f.path.split('/').pop() ?? f.path, bytes: f.bytes, card: c });
    },
  }));
  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/70 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="3D view" onClick={(e) => e.target === e.currentTarget && close3d()}>
      <div className="flex h-full w-full flex-col bg-[#0d1117] p-2 sm:h-[min(92vh,52rem)] sm:max-w-5xl sm:rounded-xl sm:border sm:border-[#30363d] sm:p-3">
        {/* R219: an old 3D file gone after an update reloads the page once, not the whole page crashing. */}
        <ChunkBoundary onClose={close3d}>
          <Suspense fallback={<div className="p-3 text-sm text-slate-400">Loading the 3D view…</div>}>
            <Viewer key={target.path} target={target} versions={versions} onClose={close3d} onMarks={onMarks} />
          </Suspense>
        </ChunkBoundary>
      </div>
    </div>
  );
}
