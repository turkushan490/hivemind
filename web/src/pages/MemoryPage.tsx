import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { useUnlock } from '../unlock';
import { ChatMemoryPanel } from '../components/ChatMemoryPanel';
import { ExtractToMemory } from '../components/ExtractToMemory';
import { Loading } from '../components/Motion';

interface MemFile {
  path: string;
  size: number;
  at?: string;
  by?: string;
  title?: string;
}
interface Version {
  id: string;
  at: string;
  by?: string;
}

/**
 * Settings → Memory (H11): the robot's / owner's memory as a tree of Markdown files — view, edit, search, restore a
 * version. A "Guest" switch shows the separate guest memory (used when the robot is locked).
 */
export function MemoryPage({ active }: { active: boolean }) {
  const [files, setFiles] = useState<MemFile[]>([]);
  const [guestOn, setGuest] = useState(false);
  // Unlock mode on: a switch shows the hidden memory instead; locked, it is gone.
  const unlock = useUnlock();
  const [hiddenOn, setHiddenOn] = useState(false);
  // The right side shows a file, the chat's own memory, or the archived chats (both pinned at the top of the tree).
  // A link like ?tab=memory&chatmem=locked&fact=user-name.md (the chat's "saved to memory" line) opens that fact.
  const [linked] = useState(() => {
    const u = new URLSearchParams(location.search);
    const space = u.get('chatmem');
    return space === 'locked' || space === 'unlocked' ? { space, fact: u.get('fact') ?? undefined } : undefined;
  });
  // R69: a link like ?tab=memory&archive=chat-archive/2026-12/x.md&space=locked (a "🧠 used N memories" line) opens
  // that archived chat's summary (an unlocked one only while unlocked).
  const linkedArchive = useRef<{ path: string; space: string } | undefined>(
    (() => {
      const u = new URLSearchParams(location.search);
      const path = u.get('archive');
      return path ? { path, space: u.get('space') === 'unlocked' ? 'unlocked' : 'locked' } : undefined;
    })(),
  );
  const [view, setView] = useState<'files' | 'chatmem' | 'archive'>(linked ? 'chatmem' : 'files');
  const [focusFact, setFocusFact] = useState(linked?.fact);
  const wantHidden = useRef(linked?.space === 'unlocked' || linkedArchive.current?.space === 'unlocked');
  const hidden = unlock.unlocked && hiddenOn;
  useEffect(() => {
    if (!unlock.unlocked) {
      setHiddenOn(false);
      setSel(undefined);
      setText('');
      setDirty(false);
    } else if (wantHidden.current) {
      wantHidden.current = false;
      setHiddenOn(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlock.unlocked]);
  // Unlock mode: the hidden memory (its own folder on the server); the guest switch doesn't apply there.
  const guest = !hidden && guestOn;
  const sp = hidden ? { hidden: true } : { guest };
  const spq = hidden ? '&hidden=1' : guest ? '&guest=1' : '';
  const [sel, setSel] = useState<string>();
  const [text, setText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<{ path: string; snippet: string }[] | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);

  const g = hidden ? '?hidden=1' : guest ? '?guest=1' : '';
  const loadTree = useCallback(() => api<{ files: MemFile[] }>(`/api/memory-files/tree${g}`, { quiet: true }).then((r) => setFiles(r.files)).catch(() => setFiles([])), [g]);
  useEffect(() => {
    if (active) loadTree();
  }, [active, loadTree]);

  const open = async (path: string) => {
    if (dirty && !confirm('Discard your unsaved changes?')) return;
    setView('files');
    const r = await api<{ files: { path: string; content?: string }[] }>(`/api/memory-files/read`, { body: { paths: [path], ...sp }, quiet: true }).catch(() => null);
    setSel(path);
    setText(r?.files[0]?.content ?? '');
    setDirty(false);
    api<{ versions: Version[] }>(`/api/memory-files/versions?path=${encodeURIComponent(path)}${spq}`, { quiet: true }).then((v) => setVersions(v.versions)).catch(() => setVersions([]));
  };
  useEffect(() => {
    const l = linkedArchive.current;
    if (!active || !l || (l.space === 'unlocked') !== hidden) return;
    linkedArchive.current = undefined;
    void open(l.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, hidden]);
  const save = async () => {
    if (!sel) return;
    await api(`/api/memory-files`, { method: 'PUT', body: { path: sel, text, ...sp } }).catch(() => {});
    setDirty(false);
    toast('Saved', 'ok');
    loadTree();
    api<{ versions: Version[] }>(`/api/memory-files/versions?path=${encodeURIComponent(sel)}${spq}`, { quiet: true }).then((v) => setVersions(v.versions)).catch(() => {});
  };
  const del = async () => {
    if (!sel) return;
    const forever = sel.startsWith('archive/deleted/');
    if (!confirm(forever ? `Delete ${sel} forever? This can't be undone.` : `Move ${sel} to archive/deleted?`)) return;
    await api(`/api/memory-files`, { method: 'DELETE', body: { path: sel, ...sp } }).catch(() => {});
    setSel(undefined);
    setText('');
    setDirty(false);
    loadTree();
  };
  const restore = async (id: string) => {
    if (!sel || !confirm('Restore this version? The current text is kept as a version too.')) return;
    const r = await api<{ content?: never }>(`/api/memory-files/restore`, { body: { path: sel, id, ...sp } }).catch(() => null);
    if (r) open(sel);
  };
  const newFile = async () => {
    const path = prompt('New file path, e.g. topics/food/potatoes.md');
    if (!path) return;
    await api(`/api/memory-files`, { method: 'PUT', body: { path, text: `# ${path.split('/').pop()?.replace(/\.md$/, '')}\n`, ...sp } }).catch(() => {});
    await loadTree();
    open(path);
  };
  const restoreChat = async () => {
    if (!sel || !confirm('Bring this chat back to the chat list, whole? It leaves the archive.')) return;
    const r = await api<{ chat: { title: string } }>(`/api/chat-archive/restore`, { body: { path: sel, space: hidden ? 'unlocked' : 'locked' } }).catch(() => null);
    if (!r) return;
    toast(`“${r.chat.title}” is back in the chat list`, 'ok');
    setSel(undefined);
    setText('');
    setDirty(false);
    loadTree();
  };
  const runSearch = async () => {
    if (!q.trim()) return setResults(null);
    const r = await api<{ results: { path: string; snippet: string }[] }>(`/api/memory-files/search?q=${encodeURIComponent(q)}${spq}`, { quiet: true }).catch(() => ({ results: [] }));
    setResults(r.results);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{hidden ? '🔓 Hidden memory' : 'Memory'}</h2>
        <span className="text-sm text-slate-400">
          {hidden
            ? 'Only here while unlock mode is on: hidden workflows read and write this, the normal memory never sees it.'
            : 'The characters’ memory as Markdown files. Edit anything; every save keeps versions.'}
        </span>
        {unlock.unlocked && (
          <label className={`ml-auto flex items-center gap-1.5 rounded px-2 py-0.5 text-sm ${hidden ? 'bg-rose-500/20 text-rose-200' : 'text-slate-300'}`}>
            <input type="checkbox" checked={hiddenOn} onChange={(e) => { setHiddenOn(e.target.checked); setSel(undefined); setText(''); setDirty(false); }} /> 🔓 Hidden memory
          </label>
        )}
        <label className={`flex items-center gap-1.5 text-sm text-slate-300 ${unlock.unlocked ? '' : 'ml-auto'} ${hidden ? 'hidden' : ''}`}>
          <input type="checkbox" checked={guest} onChange={(e) => { setGuest(e.target.checked); setSel(undefined); setText(''); setDirty(false); }} /> Guest memory
        </label>
        <button className="btn-ghost text-sm" onClick={newFile}>New file</button>
        {!guest && <button className="btn-ghost text-sm" onClick={() => setView('chatmem')}>💬 Chat memory</button>}
      </div>
      <div className="flex gap-1">
        <input className="input" placeholder="Search memory…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && runSearch()} />
        <button className="btn" onClick={runSearch}>Search</button>
        {results && <button className="btn-ghost" onClick={() => { setResults(null); setQ(''); }}>Clear</button>}
      </div>

      {/* minmax(0,1fr): on a phone a long archive name (one line, cut with …) stretched the page to 825px wide */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-[18rem_minmax(0,1fr)]">
        <div className="card max-h-[70vh] space-y-0.5 overflow-auto p-2">
          {!guest && (
            <div className="mb-1 space-y-0.5 border-b border-[#30363d] pb-1">
              <button className={`block w-full rounded px-1 py-1 text-left text-sm hover:bg-[#21262d] ${view === 'chatmem' ? 'bg-[#21262d]' : ''}`} onClick={() => { setView('chatmem'); setFocusFact(undefined); }}>
                💬 {hidden ? 'Chat memory (unlocked chats)' : 'Chat memory'}
                <div className="truncate pl-5 text-xs text-slate-500">What the chat remembers about you</div>
              </button>
              <button className={`block w-full rounded px-1 py-1 text-left text-sm hover:bg-[#21262d] ${view === 'archive' ? 'bg-[#21262d]' : ''}`} onClick={() => setView('archive')}>
                🗄 {hidden ? 'Archived unlocked chats' : 'Archived chats'}
                <div className="truncate pl-5 text-xs text-slate-500">Summaries in chat-archive/ · Restore brings one back</div>
              </button>
            </div>
          )}
          {results ? (
            results.length === 0 ? (
              <p className="p-2 text-sm text-slate-500">No matches.</p>
            ) : (
              results.map((r) => (
                <button key={r.path} className="block w-full rounded px-2 py-1 text-left hover:bg-[#21262d]" onClick={() => open(r.path)}>
                  <div className="truncate text-sm">{r.path}</div>
                  <div className="truncate text-xs text-slate-500">{r.snippet}</div>
                </button>
              ))
            )
          ) : files.length === 0 ? (
            <p className="p-2 text-sm text-slate-500">No memory files yet.</p>
          ) : (
            <FolderTree files={files} sel={sel} onOpen={open} />
          )}
        </div>

        <div className="card space-y-2">
          {view === 'chatmem' && !guest ? (
            <ChatMemoryPanel key={hidden ? 'u' : 'l'} unlocked={unlock.unlocked} space={hidden ? 'unlocked' : 'locked'} focus={focusFact} />
          ) : view === 'archive' && !guest ? (
            <ArchivedChats key={hidden ? 'u' : 'l'} hidden={hidden} onOpen={(p) => void open(p)} onRestored={loadTree} />
          ) : sel ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 basis-full break-all font-mono text-sm sm:basis-auto" data-testid="memory-open-path">
                  {sel}
                </span>
                <span className="ml-auto flex gap-1">
                  {/^chat-archive\/.+\.md$/.test(sel) && !guest && (
                    <button className="btn-ghost text-emerald-300" title="Bring the whole chat back to the chat list" onClick={() => void restoreChat()}>↩ Restore chat</button>
                  )}
                  <button className="btn" disabled={!dirty} onClick={save}>Save</button>
                  <button className="btn-ghost text-red-300" onClick={del}>{sel?.startsWith('archive/deleted/') ? 'Delete forever' : 'Delete'}</button>
                </span>
              </div>
              {sel.startsWith('hivebot/rules/') && <RulesHelp file={sel} />}
              <textarea
                className="input min-h-[55vh] w-full font-mono text-sm"
                value={text}
                onChange={(e) => { setText(e.target.value); setDirty(true); }}
              />
              {versions.length > 0 && (
                <div className="text-xs text-slate-400">
                  <span className="mr-1">Versions:</span>
                  {versions.map((v) => (
                    <button key={v.id} className="mr-1 rounded bg-[#21262d] px-1.5 py-0.5 hover:text-white" title={`${v.by ?? ''} ${v.at}`} onClick={() => restore(v.id)}>
                      {v.at.slice(0, 16).replace('T', ' ')}{v.by ? ` · ${v.by}` : ''}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <p className="p-4 text-sm text-slate-500">Pick a file on the left, or make a new one.</p>
          )}
        </div>
      </div>
    </div>
  );
}

interface ArchivedChat {
  id: string;
  title: string;
  path: string;
  createdAt: string;
  archivedAt: string;
  messages: number;
}

/** Memory → Archived chats: every archived chat (summary to read, Restore to bring it back whole). */
function ArchivedChats({ hidden, onOpen, onRestored }: { hidden: boolean; onOpen: (path: string) => void; onRestored: () => void }) {
  const [list, setList] = useState<ArchivedChat[] | null>(null);
  // R49: "Extract to memory" for all archived chats, or one chat (ids); run bumps to start a new run.
  const [extract, setExtract] = useState<{ ids?: string[]; run: number } | null>(null);
  const load = useCallback(
    () => api<{ chats: ArchivedChat[] }>(`/api/chat-archive${hidden ? '?space=unlocked' : ''}`, { quiet: true }).then((r) => setList(r.chats)).catch(() => setList([])),
    [hidden],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const restore = async (c: ArchivedChat) => {
    if (!confirm(`Bring “${c.title}” back to the chat list, whole?`)) return;
    const r = await api(`/api/chat-archive/restore`, { body: { path: c.path, space: hidden ? 'unlocked' : 'locked' } }).catch(() => null);
    if (!r) return;
    toast(`“${c.title}” is back in the chat list`, 'ok');
    void load();
    onRestored();
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="font-semibold">🗄 {hidden ? 'Archived unlocked chats' : 'Archived chats'}</h3>
        <span className="text-xs text-slate-400">Archive chats from the chat list (🗄 Archive). Each keeps a summary here and the whole chat compressed; the chat can look things up in them.</span>
        {!!list?.length && (
          <button className="btn-ghost text-xs text-sky-300" title="Read the archived chats and pull out what is worth keeping (preferences, corrections, what worked) into the chat memory" onClick={() => setExtract((e) => ({ run: (e?.run ?? 0) + 1 }))}>
            🧠 Extract to memory
          </button>
        )}
      </div>
      {extract && <ExtractToMemory space={hidden ? 'unlocked' : 'locked'} ids={extract.ids} run={extract.run} onClose={() => setExtract(null)} />}
      {list === null ? (
        <Loading className="text-sm text-slate-500" />
      ) : list.length === 0 ? (
        <p className="text-sm text-slate-500">No archived chats yet.</p>
      ) : (
        <ul className="space-y-1.5">
          {list.map((c) => (
            <li key={c.path} className="flex flex-wrap items-center gap-2 rounded border border-[#30363d] px-3 py-2">
              <div className="min-w-0 flex-1 basis-48">
                <div className="truncate text-sm">{c.title}</div>
                <div className="truncate text-xs text-slate-500">
                  {c.messages} messages · started {c.createdAt.slice(0, 10)} · archived {c.archivedAt.slice(0, 10)} · {c.path}
                </div>
              </div>
              <button className="btn-ghost text-xs" onClick={() => onOpen(c.path)}>Summary</button>
              <button className="btn-ghost text-xs text-sky-300" title="Pull what is worth keeping out of this chat into the chat memory" onClick={() => setExtract((e) => ({ ids: [c.id], run: (e?.run ?? 0) + 1 }))}>🧠 Extract</button>
              <button className="btn-ghost text-xs text-emerald-300" onClick={() => void restore(c)}>↩ Restore</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface TreeNode {
  name: string;
  full: string;
  file?: MemFile;
  dirs: Map<string, TreeNode>;
}

/** Build a nested folder tree from flat paths like "topics/food/potatoes.md". */
function buildTree(files: MemFile[]): TreeNode {
  const root: TreeNode = { name: '', full: '', dirs: new Map() };
  for (const f of files) {
    const parts = f.path.split('/');
    let cur = root;
    parts.forEach((p, i) => {
      let child = cur.dirs.get(p);
      if (!child) {
        child = { name: p, full: parts.slice(0, i + 1).join('/'), dirs: new Map() };
        cur.dirs.set(p, child);
      }
      if (i === parts.length - 1) child.file = f;
      cur = child;
    });
  }
  return root;
}

/** Folders first, then files, each alphabetical. */
function sortedChildren(n: TreeNode): TreeNode[] {
  return [...n.dirs.values()].sort((a, b) => {
    const af = a.dirs.size > 0;
    const bf = b.dirs.size > 0;
    if (af !== bf) return af ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** The memory files as a tree of folders you can open and close, files shown by their short name. */
function FolderTree({ files, sel, onOpen }: { files: MemFile[]; sel?: string; onOpen: (p: string) => void }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (p: string) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });
  const root = buildTree(files);
  const render = (node: TreeNode, depth: number): ReactNode[] =>
    sortedChildren(node).flatMap((child): ReactNode[] => {
      const pad = { paddingLeft: `${depth * 14 + 6}px` };
      if (child.dirs.size > 0) {
        const open = !collapsed.has(child.full);
        const count = countFiles(child);
        return [
          <button key={`d:${child.full}`} style={pad} className="flex w-full items-center gap-1 rounded px-1 py-1 text-left text-sm hover:bg-[#21262d]" onClick={() => toggle(child.full)}>
            <span className="w-3 text-xs text-slate-500">{open ? '▾' : '▸'}</span>
            <span className="truncate font-medium text-slate-200">{child.name}</span>
            <span className="ml-1 text-xs text-slate-600">{count}</span>
          </button>,
          ...(open ? render(child, depth + 1) : []),
        ];
      }
      const f = child.file!;
      return [
        <button
          key={`f:${child.full}`}
          style={pad}
          title={f.by ? `changed by ${f.by}` : undefined}
          className={`block w-full rounded px-1 py-1 text-left hover:bg-[#21262d] ${sel === f.path ? 'bg-[#21262d]' : ''}`}
          onClick={() => onOpen(f.path)}
        >
          {/* P16: a long name wraps to 2 lines instead of being cut (the whole path shows at the top once opened). */}
          <div className="flex items-start gap-1 text-sm">
            <span className="w-3 shrink-0" />
            <span className="line-clamp-2 min-w-0 break-all">{child.name.replace(/\.md$/, '')}</span>
          </div>
          {f.title && <div className="line-clamp-2 break-words pl-4 text-xs text-slate-500">{f.title}</div>}
        </button>,
      ];
    });
  return <>{render(root, 0)}</>;
}

/** How many files sit under a folder (for the little count badge). */
function countFiles(n: TreeNode): number {
  let c = n.file ? 1 : 0;
  for (const d of n.dirs.values()) c += countFiles(d);
  return c;
}

/** HiveBot's rule files (H31/H32): what each line means, and "try a sentence" to see who would answer. */
function RulesHelp({ file }: { file: string }) {
  const [text, setText] = useState('');
  const [out, setOut] = useState<string>('');
  const help = file.endsWith('names.md')
    ? 'One name per line: "- heard → character" under ## <Character>. "Word starts": "- ultr*, altr* (5-9 letters) → ultron". The robot and every HiveBot page get a change within a minute.'
    : 'Settings: "- name: value (comment)". Lists: ## Noise, ## One word that counts, ## Additions, ## Kind of question (### weather, ### web). A broken line never breaks HiveBot: the last good version is used and Problems says which line.';
  const tryIt = async () => {
    try {
      const r = await fetch('/api/robot/rules/try', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).then((x) => x.json());
      setOut(r.skip ? `Skipped: ${r.skip}` : `${r.character}${r.named ? '' : ' (no name: follow-up or default)'} → "${r.question}"${r.need ? ` · ${r.need}` : ''}${r.answer ? ` · answers: ${r.answer}` : ''}${r.problems?.length ? ` · problems: ${r.problems.join('; ')}` : ''}`);
    } catch {
      setOut('Could not check');
    }
  };
  return (
    <div className="space-y-1.5 rounded-md bg-sky-950/30 p-2 text-xs text-sky-100/90">
      <p>{help}</p>
      <div className="flex gap-2">
        <input className="input py-1 text-xs" placeholder='Try a sentence, e.g. "hey jak, lights on"' value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void tryIt()} />
        <button className="btn-ghost text-xs" disabled={!text.trim()} onClick={() => void tryIt()}>
          Try
        </button>
      </div>
      {out && <p className="font-mono">{out}</p>}
    </div>
  );
}
