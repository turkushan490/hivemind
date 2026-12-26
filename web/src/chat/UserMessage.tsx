// R77: one message you sent, with ✏️ Edit (opens it in place: text, pictures and files — remove or add — then Save &
// send or Cancel) and, for an edited message, its versions ("‹ 1/2 ›"). Old versions are read only.
import type { ChatFile } from '@hivemind/shared';
import { fileSizeLabel, marksChipLabel } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { fileUrl } from '../components/AnswerView';
import { fileGlyph } from './attachFiles';
import type { StoredMessage } from './chatApi';
import { chatIdOfPath } from './model3d';
import { open3d, view3dFormat } from './model3dView';
import { useEnterOnce } from '../components/enterOnce';

const isLink = (p: string) => p.startsWith('data:') || /^https?:/.test(p);

/** What Save & send hands back: the new text, the pictures (kept paths + new data URLs), kept files and new files. */
export interface EditedMessage {
  text: string;
  images: string[];
  files: ChatFile[];
  newFiles: File[];
}

export function UserMessage({
  m,
  phone,
  nav,
  old,
  editable,
  editing,
  onStartEdit,
  onCancelEdit,
  onSave,
  onNav,
  onOpenImage,
  readPicture,
}: {
  m: StoredMessage;
  phone: boolean;
  nav?: { at: number; total: number };
  old?: boolean;
  editable: boolean;
  editing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSave: (e: EditedMessage) => void;
  onNav: (at: number) => void;
  onOpenImage: (path: string) => void;
  readPicture: (f: File) => Promise<string>;
}) {
  // R198: slides in once when it is sent (New look).
  const root = useRef<HTMLDivElement>(null);
  useEnterOnce(root, 'user');
  if (editing) return <EditBox m={m} phone={phone} onCancel={onCancelEdit} onSave={onSave} readPicture={readPicture} />;
  return (
    <div ref={root} className="group ml-auto w-fit max-w-[80%] space-y-1.5" data-testid="user-message">
      {m.images?.length ? (
        <div className="flex flex-wrap justify-end gap-1.5">
          {m.images.map((p) => (
            <button key={p} onClick={() => onOpenImage(p)} className="hm-tile overflow-hidden rounded-lg border border-[#30363d]">
              <img src={isLink(p) ? p : fileUrl(p)} alt="" className="h-28 w-auto object-cover" />
            </button>
          ))}
        </div>
      ) : null}
      {m.meta?.files?.length ? (
        <div className="flex flex-wrap justify-end gap-1.5">
          {m.meta.files.map((f, i) => {
            const inner = (
              <>
                <span>{fileGlyph(f.name)}</span>
                <span className="min-w-0 max-w-[14rem] truncate">{f.name}</span>
                <span className="shrink-0 text-slate-500">{f.path ? fileSizeLabel(f.size) : 'uploading…'}</span>
              </>
            );
            const cls = 'flex max-w-full items-center gap-1.5 rounded-md border border-[#30363d] bg-[#161b22] px-2 py-1 text-xs text-slate-200';
            const chatId = f.path ? chatIdOfPath(f.path) : '';
            if (f.path && chatId && view3dFormat(f.path))
              // R159: an uploaded STL / GLB / OBJ / 3MF opens in the chat's 3D view.
              return (
                <button key={f.path} type="button" className={`${cls} hover:border-indigo-400`} title={`${f.name}: open in the 3D view`} aria-label={`Open ${f.name} in the 3D view`} onClick={() => open3d({ chatId, path: f.path!, name: f.name, bytes: f.size })}>
                  {inner}
                  <span className="shrink-0 text-indigo-300">🧊 View</span>
                </button>
              );
            return f.path ? (
              <a key={f.path} href={fileUrl(f.path)} target="_blank" rel="noreferrer" className={`${cls} hover:border-indigo-400`} title={f.path}>
                {inner}
              </a>
            ) : (
              <span key={i} className={cls}>
                {inner}
              </span>
            );
          })}
        </div>
      ) : null}
      {m.meta?.marks && !m.meta.continueFrom && (
        <div className="flex justify-end">
          <span className="rounded-md border border-[#30363d] bg-[#161b22] px-2 py-1 text-xs text-slate-200" data-testid="marks-chip" title="Marks painted on the 3D model (red = wrong / remove, green = add / fill / make higher)">
            🎨 {marksChipLabel(m.meta.marks)}
          </span>
        </div>
      )}
      {m.text && <div className={`whitespace-pre-wrap rounded-2xl px-4 py-2 text-sm text-slate-100 ${old ? 'border border-dashed border-[#30363d] bg-indigo-600/10' : 'hm-user-bubble bg-indigo-600/25'}`}>{m.text}</div>}
      {(editable || nav) && (
        // Desktop: shows on hover. Phone: always there (no hover), big enough to tap.
        <div className={`flex items-center justify-end gap-1 text-xs text-slate-500 ${phone || nav ? '' : 'opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100'}`}>
          {nav && (
            <span className="flex items-center" data-testid="version-nav">
              <button type="button" className={`rounded px-1.5 hover:bg-[#21262d] disabled:opacity-30 ${phone ? 'h-8 min-w-8' : 'py-0.5'}`} disabled={nav.at === 0} onClick={() => onNav(nav.at - 1)} aria-label="Earlier version" title="Earlier version">
                ‹
              </button>
              <span className="tabular-nums">
                {nav.at + 1}/{nav.total}
              </span>
              <button type="button" className={`rounded px-1.5 hover:bg-[#21262d] disabled:opacity-30 ${phone ? 'h-8 min-w-8' : 'py-0.5'}`} disabled={nav.at === nav.total - 1} onClick={() => onNav(nav.at + 1)} aria-label="Newer version" title="Newer version">
                ›
              </button>
            </span>
          )}
          {editable && (
            <button type="button" className={`rounded px-1.5 hover:bg-[#21262d] hover:text-slate-200 ${phone ? 'h-8' : 'py-0.5'}`} onClick={onStartEdit} title="Edit this message (the answer after it is made again; the old one is kept as an earlier version)" aria-label="Edit message">
              ✏️ Edit
            </button>
          )}
        </div>
      )}
      {old && nav && <div className="text-right text-[11px] text-amber-300/80">Earlier version — read only. › shows the newest.</div>}
    </div>
  );
}

function EditBox({ m, phone, onCancel, onSave, readPicture }: { m: StoredMessage; phone: boolean; onCancel: () => void; onSave: (e: EditedMessage) => void; readPicture: (f: File) => Promise<string> }) {
  const [text, setText] = useState(m.text);
  const [images, setImages] = useState<string[]>(m.images ?? []);
  const [files, setFiles] = useState<ChatFile[]>((m.meta?.files ?? []).filter((f) => f.path));
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.style.height = `${Math.min(320, el.scrollHeight)}px`;
  }, []);
  const empty = !text.trim() && !images.length && !files.length && !newFiles.length;
  const save = () => !empty && onSave({ text: text.trim(), images, files, newFiles });
  const add = async (list: File[]) => {
    for (const f of list) {
      if (f.type.startsWith('image/')) {
        const src = await readPicture(f).catch(() => '');
        if (src) setImages((l) => [...l, src]);
      } else setNewFiles((l) => [...l, f]);
    }
  };
  const chip = 'flex max-w-full items-center gap-1.5 rounded-md border border-[#30363d] bg-[#161b22] py-1 pl-2 pr-1 text-xs text-slate-200';
  return (
    <div className={`ml-auto space-y-2 rounded-2xl border border-indigo-500/50 bg-[#0d1117] p-2 ${phone ? 'w-full' : 'w-[min(42rem,90%)]'}`} data-testid="edit-box">
      {(images.length > 0 || files.length > 0 || newFiles.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {images.map((p, i) => (
            <div key={`${p.slice(0, 64)}-${i}`} className="relative">
              <img src={isLink(p) ? p : fileUrl(p)} alt="" className="h-16 w-16 rounded-md border border-[#30363d] object-cover" />
              <button type="button" className="absolute -right-1.5 -top-1.5 h-6 w-6 rounded-full bg-[#30363d] text-xs text-slate-200 hover:bg-red-700" aria-label="Remove picture" onClick={() => setImages((l) => l.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
          ))}
          {files.map((f) => (
            <span key={f.path} className={chip}>
              <span>{fileGlyph(f.name)}</span>
              <span className="min-w-0 max-w-[12rem] truncate">{f.name}</span>
              <button type="button" className="h-6 w-6 shrink-0 rounded-full text-slate-400 hover:bg-red-700 hover:text-white" aria-label={`Remove ${f.name}`} onClick={() => setFiles((l) => l.filter((x) => x.path !== f.path))}>
                ✕
              </button>
            </span>
          ))}
          {newFiles.map((f, i) => (
            <span key={`${f.name}-${i}`} className={chip}>
              <span>{fileGlyph(f.name)}</span>
              <span className="min-w-0 max-w-[12rem] truncate">{f.name}</span>
              <span className="shrink-0 text-slate-500">{fileSizeLabel(f.size)}</span>
              <button type="button" className="h-6 w-6 shrink-0 rounded-full text-slate-400 hover:bg-red-700 hover:text-white" aria-label={`Remove ${f.name}`} onClick={() => setNewFiles((l) => l.filter((_, j) => j !== i))}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={area}
        className="input max-h-80 min-h-11 w-full resize-none py-2 text-sm"
        value={text}
        aria-label="Edit your message"
        onChange={(e) => {
          setText(e.target.value);
          e.target.style.height = 'auto';
          e.target.style.height = `${Math.min(320, e.target.scrollHeight)}px`;
        }}
        onPaste={(e) => {
          const pasted = [...e.clipboardData.files];
          if (pasted.length) {
            e.preventDefault();
            void add(pasted);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter' && !e.shiftKey && !phone) {
            e.preventDefault();
            save();
          }
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-ghost h-9 px-3 text-sm" onClick={() => picker.current?.click()} title="Add pictures or files" aria-label="Add files">
          ＋
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const picked = [...(e.target.files ?? [])];
            e.target.value = '';
            if (picked.length) void add(picked);
          }}
        />
        {!phone && <span className="text-[11px] text-slate-500">Enter = save & send · Esc = cancel</span>}
        <span className="ml-auto flex gap-2">
          <button type="button" className="btn-ghost h-9 px-3 text-sm" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn h-9 px-3 text-sm" disabled={empty} onClick={save} title="Stops the answer if it still runs, keeps the old one as an earlier version, and answers the new text">
            Save & send
          </button>
        </span>
      </div>
    </div>
  );
}
