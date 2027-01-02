import { Select } from '../components/Select';
import { useEffect, useState, type DragEvent } from 'react';
import { api } from '../api';
import { AnswerView, fileUrl, SitePreview } from '../components/AnswerView';
import { toast } from '../notify';
import { useOnUnlockFlip, useUnlock } from '../unlock';
import { countBy, filterFiles, FROM, fromOf, sortFiles, SORTS, TYPES, typeOf, type FileFrom, type FileSort, type FileType } from '../fileFilter';
import { useStored } from '../stored';

interface FileEntry {
  path: string;
  size: number;
  modified: string;
  kind: 'image' | 'text' | 'html' | 'pdf' | 'other';
  /** Admins: who it belongs to (none: put in the folder by hand, admins only). */
  owner?: string;
  /** Unlock mode: a hidden file (from a hidden workflow); only listed while unlocked. */
  hidden?: boolean;
}

const ICON: Record<FileEntry['kind'], string> = { image: '🖼️', text: '📄', html: '🌐', pdf: '📕', other: '📦' };
const size = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

/**
 * The files folder (appdata/hivemind/files): drop files in for your canvases, get what blocks saved. Everyone sees
 * only their own files; an admin sees all of them, with the owner and a filter.
 */
export function FilesPage({ active, isAdmin = false }: { active: boolean; isAdmin?: boolean }) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [q, setQ] = useState('');
  const [owner, setOwner] = useState('');
  const [type, setType] = useState<FileType | ''>('');
  const [from, setFrom] = useState<FileFrom | ''>('');
  const [sort, setSort] = useStored<FileSort>('files.sort', 'new');
  const [open, setOpen] = useState<FileEntry | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [rows, setRows] = useState(300);

  const load = () => api<FileEntry[]>('/api/files', { quiet: true }).then(setFiles).catch(() => {});
  useEffect(() => {
    if (active) load();
  }, [active]);
  // Unlock mode switched: hidden files come or go.
  useOnUnlockFlip(() => {
    setOpen(null);
    void load();
  });

  useEffect(() => {
    setText(null);
    if (open && (open.kind === 'text' || open.kind === 'html')) fetch(fileUrl(open.path)).then((r) => r.text()).then((t) => setText(t.slice(0, 200_000)));
  }, [open?.path]);

  const upload = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      setUploading((n) => n + 1);
      try {
        const res = await fetch(`/api/files?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
        toast(`Uploaded ${f.name}`, 'ok');
      } catch (err) {
        toast(`Could not upload ${f.name}: ${(err as Error).message}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    load();
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) upload(e.dataTransfer.files);
  };

  const owners = [...new Set(files.map((f) => f.owner ?? ''))].sort();
  const found = filterFiles(files, { q }).filter((f) => !isAdmin || !owner || (owner === '-' ? !f.owner : f.owner === owner));
  const shown = sortFiles(filterFiles(found, { type, from }), sort);
  // R356: the numbers follow the other choice, so a button never leads to an empty list without saying so.
  const perFrom = countBy(filterFiles(found, { type }), fromOf);
  const perType = countBy(filterFiles(found, { from }), typeOf);
  const chips = <K extends string>(name: string, all: { id: K; label: string; icon: string }[], count: Map<K, number>, on: K | '', pick: (v: K | '') => void) => (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={name}>
      {[{ id: '' as const, label: 'Everything', icon: '' }, ...all.filter((x) => count.has(x.id) || x.id === on)].map((x) => (
        <button key={x.id} aria-pressed={on === x.id} onClick={() => pick(x.id)} className={`min-h-9 rounded-md border px-2.5 text-xs ${on === x.id ? 'border-indigo-400 bg-indigo-500/20 text-white' : 'border-[#30363d] text-slate-400 hover:text-white'}`}>
          {x.icon} {x.label}
          {x.id && <span className="ml-1 text-slate-500 tabular-nums">{count.get(x.id) ?? 0}</span>}
        </button>
      ))}
    </div>
  );
  // Hidden files (unlock mode) get their own section, never mixed into the normal list.
  const lockedShown = shown.filter((f) => f.hidden);
  const normalShown = shown.filter((f) => !f.hidden);
  const unlock = useUnlock();
  const setLocked = async (f: FileEntry, hidden: boolean) => {
    const res = await fetch('/api/files/hidden', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: f.path, hidden }) });
    if (!res.ok) return toast((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    toast(hidden ? 'Locked: only shown while unlocked' : 'Unlocked: a normal file again', 'ok');
    setOpen({ ...f, hidden });
    load();
  };
  const row = (f: FileEntry) => (
    <button
      key={f.path}
      onClick={() => setOpen(f)}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${open?.path === f.path ? 'bg-indigo-500/15' : 'hover:bg-[#21262d]'}`}
    >
      <span>{ICON[f.kind]}</span>
      {/* P15: the file name first, its folder under it in small text (every path started with the same chat folder). */}
      <span className="min-w-0 flex-1" title={f.path}>
        <span className="block truncate">{f.path.split('/').pop()}</span>
        {f.path.includes('/') && <span className="block truncate text-[11px] text-slate-500">{f.path.split('/').slice(0, -1).join('/')}</span>}
      </span>
      {isAdmin && <span className="w-20 shrink-0 truncate text-xs text-slate-400" title="Owner">{f.owner ?? '—'}</span>}
      <span className="shrink-0 text-xs text-slate-500">{size(f.size)}</span>
      <span className="hidden shrink-0 text-xs text-slate-600 sm:inline">{new Date(f.modified).toLocaleDateString()}</span>
    </button>
  );

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      {/* On a phone an open file takes the place of the list; ✕ brings the list back. */}
      <div className={`min-w-0 space-y-3 ${open ? 'hidden lg:block' : ''}`}>
        <label
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center text-sm ${dragging ? 'border-indigo-400 bg-indigo-500/10' : 'border-[#30363d] text-slate-400 hover:border-slate-500'}`}
        >
          <input type="file" multiple className="hidden" onChange={(e) => e.target.files && upload(e.target.files)} />
          <span className="text-2xl">⬆️</span>
          {uploading ? `Uploading ${uploading}…` : 'Drop files here or click to upload'}
          <span className="mt-1 text-xs text-slate-500">Stored in appdata/hivemind/files · what blocks save goes to outputs/ · only you see your files{isAdmin ? ' (admins see all)' : ''}</span>
        </label>
        <div className="flex gap-2">
          <input className="input min-w-0" placeholder={`Search ${files.length} files…`} value={q} onChange={(e) => setQ(e.target.value)} />
          {isAdmin && (
            <Select className="input w-auto" value={owner} onChange={(e) => setOwner(e.target.value)} title="Owner">
              <option value="">Everyone</option>
              {owners.map((o) => (
                <option key={o || '-'} value={o || '-'}>
                  {o || 'No owner'}
                </option>
              ))}
            </Select>
          )}
          <Select className="input w-auto" value={sort} onChange={(e) => setSort(e.target.value as FileSort)} title="Sort by">
            {SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
        </div>
        {chips('Made in', FROM, perFrom, from, setFrom)}
        {chips('Kind of file', TYPES, perType, type, setType)}
        {lockedShown.length > 0 && (
          <div className="card max-h-[40vh] space-y-0.5 overflow-y-auto border-amber-700/60 p-1">
            <p className="px-2 py-1 text-xs font-semibold text-amber-300">🔒 Unlocked files ({lockedShown.length}): only you, only while unlocked</p>
            {lockedShown.map(row)}
          </div>
        )}
        <div className="card max-h-[60vh] space-y-0.5 overflow-y-auto p-1">
          {normalShown.length === 0 && <p className="p-3 text-sm text-slate-500">{files.length ? 'No files with this choice.' : 'No files yet.'}</p>}
          {normalShown.slice(0, rows).map(row)}
          {normalShown.length > rows && (
            <button className="btn-ghost w-full" onClick={() => setRows(rows + 300)}>
              Show more ({normalShown.length - rows})
            </button>
          )}
        </div>
      </div>

      <div className="card min-h-[300px] min-w-0 space-y-3">
        {!open ? (
          <p className="text-sm text-slate-500">Pick a file to preview it.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium" title={open.path}>
                {open.path}
              </span>
              <a className="btn-ghost" href={fileUrl(open.path, false)}>
                Download
              </a>
              {unlock.unlocked && (
                <button className="btn-ghost text-amber-300" onClick={() => void setLocked(open, !open.hidden)} title="Locked files only show while unlock mode is on, only for you">
                  {open.hidden ? '🔓 Unlock' : '🔒 Lock'}
                </button>
              )}
              <button
                className="btn-ghost text-red-400"
                onClick={async () => {
                  if (!confirm(`Delete ${open.path}?`)) return;
                  await api(`/api/files?path=${encodeURIComponent(open.path)}`, { method: 'DELETE' });
                  setOpen(null);
                  load();
                }}
              >
                Delete
              </button>
              <button type="button" className="btn-ghost px-2" aria-label="Close the file" title="Close" onClick={() => setOpen(null)}>
                ✕
              </button>
            </div>
            {open.kind === 'image' && <img src={fileUrl(open.path)} alt="" className="max-h-[70vh] w-full rounded-md object-contain" />}
            {open.kind === 'pdf' && <iframe title="PDF" src={fileUrl(open.path)} className="h-[70vh] w-full rounded-md bg-white" />}
            {open.kind === 'html' && text !== null && <SitePreview html={text} height={560} />}
            {open.kind === 'text' && text !== null && /\.md$/i.test(open.path) && (
              <div className="max-h-[70vh] overflow-auto break-words rounded-md bg-[#0d1117] p-3">
                <AnswerView text={text} />
              </div>
            )}
            {open.kind === 'text' && text !== null && !/\.md$/i.test(open.path) && <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-[#0d1117] p-3 text-xs text-slate-300">{text}</pre>}
            {open.kind === 'other' && <p className="text-sm text-slate-500">No preview for this type — download it.</p>}
          </>
        )}
      </div>
    </div>
  );
}
