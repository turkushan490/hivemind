import { Select } from '../components/Select';
import type { BuildResult, GitStatus, Project, ProjectChange, ProjectFile, ProjectFolder } from '@hivemind/shared';
import { useEffect, useMemo, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { ChangeRow } from '../components/PausePanel';
import { projectNames } from '../canvas/meta';
import { useStored } from '../stored';
import { Loading } from '../components/Motion';

const SUBS = { files: 'Files', preview: 'Preview', history: 'History', github: 'GitHub', build: 'Build' } as const;
type Sub = keyof typeof SUBS;

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
/** SQLite times ("2026-12-04 10:00:00", UTC) as a Date. */
const when = (t: string) => new Date(t.includes('T') ? t : `${t.replace(' ', 'T')}Z`);
function ago(t: string) {
  const s = (Date.now() - when(t).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return when(t).toLocaleDateString();
}

/** Uploads a raw body (a file or a zip): fetch directly, the api() helper only sends JSON. */
async function upload(url: string, body: Blob, type: string) {
  const res = await fetch(url, { method: url.endsWith('/zip') || url.includes('/zip?') ? 'POST' : 'PUT', headers: { 'content-type': type }, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const SORTS = { updated: 'Last changed', name: 'Name', created: 'Created' } as const;
type Sort = keyof typeof SORTS;
/** The "No folder" group (projects in none of your folders). */
const LOOSE = '';
const DRAG_TYPE = 'application/x-hivemind-project';
/** The "Archived" section (R57): archived projects, shown only when switched on. */
const ARCHIVED = '__archived';

/** R81: the "Chat-made projects" group: projects a chat made on its own (not asked for), apart from My projects. */
const CHAT_MADE = '__chat';

/**
 * Projects: folders of files that stay between runs (a website). The overview groups them in your own folders
 * (drag a project onto a folder, or use its Move menu), with search, sort and cards or a list. A project opens with
 * its files (tree, preview, downloads), preview, history, GitHub and build.
 */
export function ProjectsPage({ active }: { active: boolean }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [folders, setFolders] = useState<ProjectFolder[]>([]);
  const [selected, setSelected] = useStored<string>('projects.selected', '');
  const [creating, setCreating] = useState(false);
  const load = () =>
    Promise.all([
      api<Project[]>('/api/projects', { quiet: true }).then((ps) => {
        ps.forEach((x) => projectNames.set(x.id, x.name));
        setProjects(ps);
      }),
      api<ProjectFolder[]>('/api/project-folders', { quiet: true }).then(setFolders),
    ]).catch(() => {});
  useEffect(() => {
    if (active) load();
  }, [active]);
  const project = projects.find((p) => p.id === selected);

  const created = async (p: Project, folderId?: string) => {
    setCreating(false);
    if (folderId) await api(`/api/projects/${p.id}/placement`, { method: 'PUT', body: { folderId } }).catch(() => {});
    await load();
    setSelected(p.id);
    toast(`Project ${p.name} made`, 'ok');
  };
  const move = async (p: Project, folderId: string) => {
    if ((p.folderId ?? LOOSE) === folderId) return;
    // Shown at once; the server's answer follows.
    setProjects((ps) => ps.map((x) => (x.id === p.id ? { ...x, folderId: folderId || undefined } : x)));
    await api(`/api/projects/${p.id}/placement`, { method: 'PUT', body: { folderId: folderId || null } }).catch(() => {});
    load();
  };

  if (project)
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <button className="btn-ghost px-2 py-1 text-sm" onClick={() => setSelected('')}>
            ← All projects
          </button>
          <span className="text-slate-500">/</span>
          <span className="text-slate-400">{folders.find((f) => f.id === project.folderId)?.name ?? 'No folder'}</span>
          <MoveMenu folders={folders} value={project.folderId ?? LOOSE} onMove={(id) => move(project, id)} />
        </div>
        <ProjectView key={project.id} project={project} onChanged={load} onDeleted={() => (setSelected(''), load())} />
      </div>
    );

  return (
    <div className="space-y-3">
      {creating && <NewProjectForm folders={folders} onCreated={created} onCancel={() => setCreating(false)} />}
      <Overview projects={projects} folders={folders} onOpen={(p) => setSelected(p.id)} onMove={move} onNew={() => setCreating(true)} reload={load} />
      {projects.length === 0 && !creating && <p className="text-sm text-slate-400">No projects yet. A project is a folder of files (a website) that workflows read, write, build and push.</p>}
      <OtherApps
        projects={projects}
        onOpened={async (id) => {
          await load();
          setSelected(id);
        }}
      />
    </div>
  );
}

/** "Move to folder" as a small menu (also how keyboard users move projects). */
function MoveMenu({ folders, value, onMove }: { folders: ProjectFolder[]; value: string; onMove: (folderId: string) => void }) {
  return (
    <Select
      className="input w-auto max-w-40 py-0.5 text-xs"
      title="Move to folder"
      aria-label="Move to folder"
      value={value}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onChange={(e) => onMove(e.target.value)}
    >
      <option value={LOOSE}>No folder</option>
      {folders.map((f) => (
        <option key={f.id} value={f.id}>
          📁 {f.name}
        </option>
      ))}
    </Select>
  );
}

function Overview({
  projects,
  folders,
  onOpen,
  onMove,
  onNew,
  reload,
}: {
  projects: Project[];
  folders: ProjectFolder[];
  onOpen: (p: Project) => void;
  onMove: (p: Project, folderId: string) => void;
  onNew: () => void;
  reload: () => void;
}) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useStored<Sort>('projects.sort', 'updated');
  const [view, setView] = useStored<'cards' | 'list'>('projects.view', 'cards');
  const [closed, setClosed] = useStored<string[]>('projects.closedFolders', []);
  const [dropOn, setDropOn] = useState<string | null>(null);
  // R57: select many (the chat list's 🗄 Archive pick pattern): tick cards, then archive / delete / move them all.
  const [pick, setPick] = useState<Set<string> | null>(null);
  const [showArchived, setShowArchived] = useStored<boolean>('projects.showArchived', false);
  const names = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);

  const groups = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const known = (p: Project) => (p.folderId && names.has(p.folderId) ? p.folderId : LOOSE);
    const hits = projects.filter((p) =>
      words.every((w) => [p.name, p.description, names.get(known(p)), p.owner, p.githubRepo, p.outside].filter(Boolean).join(' ').toLowerCase().includes(w)),
    );
    const order = (a: Project, b: Project) =>
      sort === 'name'
        ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
        : sort === 'created'
          ? b.createdAt.localeCompare(a.createdAt)
          : b.updatedAt.localeCompare(a.updatedAt);
    const live = hits.filter((p) => !p.archived && p.madeBy !== 'chat');
    // R81: chat-made projects sit in their own group (whatever folder), until "Move to My projects".
    const chatMade = hits.filter((p) => !p.archived && p.madeBy === 'chat').sort(order);
    const all = [...folders.map((f) => ({ id: f.id, name: f.name })), { id: LOOSE, name: 'No folder' }].map((g) => ({ ...g, items: live.filter((p) => known(p) === g.id).sort(order) }));
    // A search shows only folders with matches; otherwise empty folders show too (to drop projects in).
    const mine = words.length ? all.filter((g) => g.items.length) : all.filter((g) => g.id !== LOOSE || g.items.length || folders.length);
    const shown = chatMade.length ? [...mine, { id: CHAT_MADE, name: 'Chat-made projects', items: chatMade }] : mine;
    // Archived projects: one section at the end, hidden until "Archived" is switched on.
    const archived = hits.filter((p) => p.archived).sort(order);
    return showArchived && archived.length ? [...shown, { id: ARCHIVED, name: 'Archived', items: archived }] : shown;
  }, [projects, folders, names, q, sort, showArchived]);
  const archivedCount = projects.filter((p) => p.archived).length;
  const visible = groups.flatMap((g) => g.items);

  const tick = (id: string, on: boolean) =>
    setPick((p) => {
      const n = new Set(p ?? []);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  const tickAll = (ids: string[]) =>
    setPick((p) => {
      const n = new Set(p ?? []);
      const allIn = ids.every((id) => n.has(id));
      for (const id of ids) if (allIn) n.delete(id);
      else n.add(id);
      return n;
    });
  const bulk = async (action: 'archive' | 'restore' | 'delete' | 'move' | 'keep', folderId?: string, only?: string[], onlyChatMade?: boolean) => {
    const ids = only ?? [...(pick ?? [])];
    if (!ids.length) return;
    if (action === 'delete' && !onlyChatMade && !confirm(`Delete ${ids.length} project${ids.length === 1 ? '' : 's'}? Their files are removed for good (folders of other apps stay on disk).`)) return;
    try {
      const r = await api<{ done: number; failed: { id: string; error: string }[] }>('/api/projects/bulk', {
        body: { ids, action, ...(action === 'move' && { folderId: folderId || null }), ...(onlyChatMade && { onlyChatMade: true }) },
      });
      const verb = { archive: 'archived', restore: 'restored', delete: 'deleted', move: 'moved', keep: 'moved to My projects' }[action];
      toast(`${r.done} project${r.done === 1 ? '' : 's'} ${verb}${r.failed.length ? ` · ${r.failed.length} could not: ${r.failed[0].error}` : ''}`, r.failed.length ? undefined : 'ok');
      setPick(null);
      reload();
    } catch {}
  };
  // Ticked live projects can be archived, ticked archived ones restored: each button acts on its own kind only.
  const pickedLive = projects.filter((p) => !p.archived && pick?.has(p.id)).map((p) => p.id);
  const pickedArchived = projects.filter((p) => p.archived && pick?.has(p.id)).map((p) => p.id);
  const pickedChat = projects.filter((p) => p.madeBy === 'chat' && pick?.has(p.id)).map((p) => p.id);
  // R81: the whole Chat-made folder at once (archived ones are not in it): a confirm with how many and how big.
  const chatLive = projects.filter((p) => p.madeBy === 'chat' && !p.archived);
  const chatBytes = chatLive.reduce((a, p) => a + (p.sizeBytes || 0), 0);
  const allChat = async (action: 'archive' | 'delete') => {
    if (!chatLive.length) return;
    const what = `${chatLive.length} chat-made project${chatLive.length === 1 ? '' : 's'} (${size(chatBytes)})`;
    const ok =
      action === 'delete'
        ? confirm(`Delete all ${what}? Their files are removed for good. My projects are not touched.`)
        : confirm(`Archive all ${what}? They wait under 🗄 Archived and can be restored. My projects are not touched.`);
    if (ok) await bulk(action, undefined, chatLive.map((p) => p.id), true);
  };
  const removeChatPicked = async () => {
    const list = projects.filter((p) => pickedChat.includes(p.id));
    const bytes = list.reduce((a, p) => a + (p.sizeBytes || 0), 0);
    if (confirm(`Delete ${list.length} chat-made project${list.length === 1 ? '' : 's'} (${size(bytes)})? Their files are removed for good.`)) await bulk('delete', undefined, pickedChat, true);
  };
  const keep = (p: Project) => void bulk('keep', undefined, [p.id]);

  const newFolder = async () => {
    const name = prompt('New folder name', '');
    if (!name?.trim()) return;
    await api('/api/project-folders', { body: { name } }).then(reload, () => {});
  };
  const renameFolder = async (f: { id: string; name: string }) => {
    const name = prompt('Rename folder', f.name);
    if (!name?.trim() || name.trim() === f.name) return;
    await api(`/api/project-folders/${f.id}`, { method: 'PATCH', body: { name } }).then(reload, () => {});
  };
  const deleteFolder = async (f: { id: string; name: string }, count: number) => {
    const kept = count === 1 ? ' Its project stays and goes back to "No folder".' : count ? ` Its ${count} projects stay and go back to "No folder".` : '';
    if (!confirm(`Delete the folder "${f.name}"?${kept}`)) return;
    await api(`/api/project-folders/${f.id}`, { method: 'DELETE' }).then(reload, () => {});
  };

  const dragProps = (folderId: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDropOn(folderId);
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropOn((d) => (d === folderId ? null : d));
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDropOn(null);
      const p = projects.find((x) => x.id === e.dataTransfer.getData(DRAG_TYPE));
      if (p) onMove(p, folderId);
    },
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input max-w-sm min-w-48 flex-1 py-1 text-sm"
          type="search"
          placeholder="Search projects (name, description, folder)…"
          aria-label="Search projects"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <label className="flex items-center gap-1 text-xs text-slate-400">
          Sort
          <Select className="input w-auto py-1 text-xs" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            {(Object.keys(SORTS) as Sort[]).map((s) => (
              <option key={s} value={s}>
                {SORTS[s]}
              </option>
            ))}
          </Select>
        </label>
        <div className="flex overflow-hidden rounded-md border border-[#30363d] text-xs" role="group" aria-label="View">
          {(['cards', 'list'] as const).map((v) => (
            <button key={v} className={`px-2 py-1 ${view === v ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`} aria-pressed={view === v} onClick={() => setView(v)}>
              {v === 'cards' ? '▦ Cards' : '☰ List'}
            </button>
          ))}
        </div>
        <span className="ml-auto" />
        {archivedCount > 0 && (
          <button className={`btn-ghost px-3 py-1 text-sm ${showArchived ? 'bg-[#21262d] text-slate-100' : ''}`} aria-pressed={showArchived} onClick={() => setShowArchived(!showArchived)} title="Show or hide archived projects">
            🗄 Archived ({archivedCount})
          </button>
        )}
        <button className={`btn-ghost px-3 py-1 text-sm ${pick ? 'bg-[#21262d] text-slate-100' : ''}`} aria-pressed={!!pick} onClick={() => setPick((p) => (p ? null : new Set()))}>
          ☑ Select
        </button>
        <button className="btn-ghost px-3 py-1 text-sm" onClick={newFolder}>
          ＋ New folder
        </button>
        <button className="btn px-3 py-1 text-sm" onClick={onNew}>
          ＋ New project
        </button>
      </div>
      {pick && (
        <div className="sticky top-0 z-10 space-y-1 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-xs" data-testid="projects-pick">
          <p className="text-slate-400">Tick projects (or a folder&apos;s “Select all”), then archive, move or delete them all at once. Archived projects wait under 🗄 Archived and can be restored.</p>
          <div className="flex flex-wrap items-center gap-1">
            <button className="btn-ghost px-2 py-1 text-xs" disabled={!visible.length} onClick={() => setPick(visible.every((p) => pick.has(p.id)) ? new Set() : new Set(visible.map((p) => p.id)))}>
              {visible.length && visible.every((p) => pick.has(p.id)) ? 'Select none' : `Select all (${visible.length})`}
            </button>
            <button className="btn px-2 py-1 text-xs" disabled={!pickedLive.length} onClick={() => void bulk('archive', undefined, pickedLive)}>
              🗄 Archive ({pickedLive.length})
            </button>
            {pickedArchived.length > 0 && (
              <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void bulk('restore', undefined, pickedArchived)}>
                ↺ Restore ({pickedArchived.length})
              </button>
            )}
            <Select
              className="input w-auto max-w-44 py-1 text-xs"
              aria-label="Move ticked projects to folder"
              disabled={!pick.size}
              value=""
              onChange={(e) => e.target.value && void bulk('move', e.target.value === '-' ? '' : e.target.value)}
            >
              <option value="">Move to folder…</option>
              <option value="-">No folder</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  📁 {f.name}
                </option>
              ))}
            </Select>
            {pickedChat.length > 0 && (
              <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void bulk('keep', undefined, pickedChat)} title="Keep them: they become your own projects">
                ⇧ Move to My projects ({pickedChat.length})
              </button>
            )}
            <button className="btn-ghost px-2 py-1 text-xs text-red-300" disabled={!pick.size} onClick={() => void (pickedChat.length === pick.size ? removeChatPicked() : bulk('delete'))}>
              Delete ({pick.size})
            </button>
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setPick(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {q && groups.length === 0 && <p className="text-sm text-slate-500">Nothing matches “{q}”.</p>}
      {groups.some((g) => g.id === CHAT_MADE) && groups[0]?.id !== CHAT_MADE && <h3 className="px-1 text-sm font-semibold text-slate-200">My projects</h3>}
      {groups.map((g) => {
        const key = g.id || '-';
        const shut = !q && closed.includes(key);
        const chatGroup = g.id === CHAT_MADE;
        return (
          <section
            key={key}
            className={`rounded-md border ${dropOn === g.id ? 'border-indigo-400 bg-indigo-950/30' : chatGroup ? 'mt-4 border-[#30363d] bg-[#0d1117]/40' : 'border-transparent'}`}
            data-testid={chatGroup ? 'chat-made-projects' : undefined}
            {...(g.id === ARCHIVED || chatGroup ? {} : dragProps(g.id))}
          >
            <div className="group flex min-h-8 items-center gap-2 rounded px-1 hover:bg-[#161b22]">
              <button
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase"
                aria-expanded={!shut}
                aria-label={`${g.name}, ${g.items.length} project${g.items.length === 1 ? '' : 's'}`}
                onClick={() => setClosed(shut ? closed.filter((f) => f !== key) : [...closed, key])}
              >
                <span className="w-3">{shut ? '▸' : '▾'}</span>
                <span className="truncate">{g.id === ARCHIVED ? `🗄 ${g.name}` : chatGroup ? `💬 ${g.name}` : g.id ? `📁 ${g.name}` : g.name}</span>
                <span className="font-normal text-slate-600">{g.items.length}</span>
                {chatGroup && <span className="shrink-0 font-normal normal-case text-slate-500">· {size(g.items.reduce((a, p) => a + (p.sizeBytes || 0), 0))}</span>}
              </button>
              {chatGroup && !pick && (
                // Always shown (not on hover): the phone has no hover.
                <span className="flex shrink-0 gap-1">
                  <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => void allChat('archive')} title="Archive every chat-made project">
                    🗄 Archive all
                  </button>
                  <button className="btn-ghost px-2 py-0.5 text-xs text-red-300" onClick={() => void allChat('delete')} title="Delete every chat-made project">
                    Delete all
                  </button>
                </span>
              )}
              {pick && g.items.length > 0 && (
                <button className="btn-ghost shrink-0 px-2 py-0.5 text-xs" onClick={() => tickAll(g.items.map((p) => p.id))}>
                  {g.items.every((p) => pick.has(p.id)) ? 'Select none' : 'Select all'}
                </button>
              )}
              {g.id && g.id !== ARCHIVED && !chatGroup && (
                <span className="flex gap-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                  <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => renameFolder(g)}>
                    Rename
                  </button>
                  <button className="btn-ghost px-2 py-0.5 text-xs text-red-300" onClick={() => deleteFolder(g, g.items.length)}>
                    Delete
                  </button>
                </span>
              )}
            </div>
            {!shut && chatGroup && (
              <p className="px-6 pb-1 text-xs text-slate-500">Made by a chat on its own (you did not ask for a project). ⇧ moves one to My projects to keep it; deleting these never touches My projects.</p>
            )}
            {!shut &&
              (g.items.length === 0 ? (
                <p className="px-6 py-2 text-xs text-slate-600">Empty: drag projects here, or use a project's folder menu.</p>
              ) : view === 'cards' ? (
                <div className="grid grid-cols-1 gap-2 p-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                  {g.items.map((p) => (
                    <ProjectItem key={p.id} p={p} folders={folders} onOpen={onOpen} onMove={onMove} onKeep={keep} card picked={pick ? pick.has(p.id) : undefined} onPick={tick} />
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-[#21262d] p-1">
                  {g.items.map((p) => (
                    <ProjectItem key={p.id} p={p} folders={folders} onOpen={onOpen} onMove={onMove} onKeep={keep} picked={pick ? pick.has(p.id) : undefined} onPick={tick} />
                  ))}
                </div>
              ))}
          </section>
        );
      })}
    </div>
  );
}

function ProjectItem({
  p,
  folders,
  onOpen,
  onMove,
  onKeep,
  card,
  picked,
  onPick,
}: {
  p: Project;
  folders: ProjectFolder[];
  onOpen: (p: Project) => void;
  onMove: (p: Project, folderId: string) => void;
  /** R81: "Move to My projects" for a chat-made project. */
  onKeep?: (p: Project) => void;
  card?: boolean;
  /** Select mode: ticked or not (undefined: not in select mode). */
  picked?: boolean;
  onPick?: (id: string, on: boolean) => void;
}) {
  const picking = picked !== undefined;
  const meta: ReactNode = (
    <>
      {p.outside && <span className="text-sky-400">{p.outside} · </span>}
      {p.online ? <span className="text-emerald-300" title="Online: anyone with the link can open it">🌐 online · </span> : <span title="Offline: login needed">🔒 · </span>}
      {p.files} files · {size(p.sizeBytes)} · changed {ago(p.updatedAt)}
      {p.githubRepo && ` · ${p.githubRepo}`}
      {p.owner && ` · ${p.owner}`}
    </>
  );
  const common = {
    draggable: !picking,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, p.id);
      e.dataTransfer.effectAllowed = 'move';
    },
    // In select mode a click ticks the project instead of opening it.
    onClick: () => (picking ? onPick?.(p.id, !picked) : onOpen(p)),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget || !(e.key === 'Enter' || (picking && e.key === ' '))) return;
      e.preventDefault();
      if (picking) onPick?.(p.id, !picked);
      else onOpen(p);
    },
    role: 'button',
    tabIndex: 0,
    title: `${p.name}${p.description ? `\n${p.description}` : ''}\nCreated ${when(p.createdAt).toLocaleString()}`,
  };
  const box = picking ? (
    <input type="checkbox" className="mt-1 shrink-0" aria-label={`Select ${p.name}`} checked={picked} onClick={(e) => e.stopPropagation()} onChange={(e) => onPick?.(p.id, e.target.checked)} />
  ) : null;
  const menu = picking ? null : p.madeBy === 'chat' && onKeep ? (
    <button
      className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
      title="Move to My projects (keep it)"
      aria-label={`Move ${p.name} to My projects`}
      onClick={(e) => {
        e.stopPropagation();
        onKeep(p);
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      ⇧ <span className="hidden sm:inline">My projects</span>
    </button>
  ) : (
    <MoveMenu folders={folders} value={p.folderId && folders.some((f) => f.id === p.folderId) ? p.folderId : LOOSE} onMove={(id) => onMove(p, id)} />
  );
  if (card)
    return (
      // P14: a card never gets wider than its column (min-w-0) and a long name wraps to 2 lines instead of being cut.
      <div {...common} className={`card flex min-w-0 cursor-pointer flex-col gap-1 p-3 hover:border-indigo-500/60 focus:border-indigo-400 focus:outline-none ${picked ? 'border-indigo-400 bg-indigo-950/20' : ''}`}>
        <div className="flex min-w-0 items-start gap-2">
          {box}
          <div className="line-clamp-2 min-w-0 flex-1 break-words font-medium text-slate-100">{p.name}</div>
          {menu}
        </div>
        <p className="line-clamp-2 min-h-8 break-words text-xs text-slate-400">{p.description || <span className="text-slate-600">No description</span>}</p>
        <div className="min-w-0 break-words text-[11px] text-slate-500">{meta}</div>
      </div>
    );
  return (
    <div {...common} className={`flex cursor-pointer items-center gap-3 rounded px-2 py-1.5 text-sm hover:bg-[#161b22] focus:bg-[#161b22] focus:outline-none ${picked ? 'bg-indigo-950/30' : ''}`}>
      {box}
      <span className="w-48 shrink-0 truncate font-medium text-slate-100">{p.name}</span>
      <span className="hidden min-w-0 flex-1 truncate text-xs text-slate-400 md:block">{p.description}</span>
      <span className="ml-auto shrink-0 truncate text-xs text-slate-500">{meta}</span>
      {menu}
    </div>
  );
}

/** The New project form: a name (required, unique for you), an optional description (saved as README.md) and folder. */
function NewProjectForm({ folders, onCreated, onCancel }: { folders: ProjectFolder[]; onCreated: (p: Project, folderId?: string) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [folderId, setFolderId] = useState(LOOSE);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!name.trim()) return setError('Give the project a name');
    setBusy(true);
    setError('');
    try {
      onCreated(await api<Project>('/api/projects', { body: { name: name.trim(), description: description.trim() || undefined }, quiet: true }), folderId || undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card max-w-lg space-y-2 p-3" onSubmit={submit} onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <h3 className="text-sm font-semibold">New project</h3>
      <label className="block space-y-1 text-xs text-slate-400">
        <span>Name</span>
        <input className="input py-1 text-sm" autoFocus maxLength={80} placeholder="My website" value={name} onChange={(e) => (setName(e.target.value), setError(''))} />
      </label>
      <label className="block space-y-1 text-xs text-slate-400">
        <span>Description (optional, saved as README.md)</span>
        <textarea className="input min-h-16 py-1 text-sm" maxLength={4000} placeholder="What is this project for?" value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      {folders.length > 0 && (
        <label className="block space-y-1 text-xs text-slate-400">
          <span>Folder</span>
          <Select className="input py-1 text-sm" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
            <option value={LOOSE}>No folder</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </Select>
        </label>
      )}
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost px-3 py-1 text-sm" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn px-3 py-1 text-sm" disabled={busy || !name.trim()}>
          {busy ? 'Making…' : 'Create'}
        </button>
      </div>
    </form>
  );
}

function ProjectView({ project, onChanged, onDeleted }: { project: Project; onChanged: () => void; onDeleted: () => void }) {
  const [sub, setSub] = useStored<Sub>('projects.sub', 'files');
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [previewUrl, setPreviewUrl] = useState('');
  const loadTree = async () => {
    try {
      const t = await api<{ files: ProjectFile[]; folders: string[]; previewUrl: string }>(`/api/projects/${project.id}/tree`, { quiet: true });
      setFiles(t.files);
      setFolders(t.folders);
      setPreviewUrl(t.previewUrl);
    } catch {}
  };
  useEffect(() => {
    loadTree();
  }, [project.id, project.updatedAt]);

  const rename = async () => {
    const n = prompt('New name', project.name);
    if (!n?.trim()) return;
    await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { name: n } }).catch(() => {});
    onChanged();
  };
  const setOnline = async () => {
    const online = !project.online;
    if (online && !confirm(`Put "${project.name}" online? Anyone with the site link can then open the site and its files without logging in.`)) return;
    await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { online } })
      .then(() => toast(online ? 'Online: anyone with the link can open it' : 'Offline: only people logged in can open it', 'ok'))
      .catch((e: Error) => toast(e.message));
    onChanged();
  };
  const remove = async () => {
    if (!confirm(`Delete the project "${project.name}" and all its files? GitHub is not touched.`)) return;
    await api(`/api/projects/${project.id}`, { method: 'DELETE' }).catch(() => {});
    onDeleted();
  };
  const uploadZip = (f: File) =>
    upload(`/api/projects/${project.id}/zip`, f, 'application/zip')
      .then((r: { added: number; refused: string[] }) => {
        toast(`${r.added} files added${r.refused.length ? `, ${r.refused.length} refused` : ''}`, r.refused.length ? undefined : 'ok');
        loadTree();
        onChanged();
      })
      .catch((e: Error) => toast(e.message));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{project.name}</h2>
        {project.githubRepo && (
          <a className="text-xs text-sky-400 hover:underline" href={`https://github.com/${project.githubRepo}`} target="_blank" rel="noreferrer noopener">
            {project.githubRepo} ({project.githubBranch})
          </a>
        )}
        <span className="ml-auto" />
        {/* Offline (default): the preview only opens for people logged in to HiveMind. Online: anyone with the link. */}
        <button
          className={`rounded-full border px-2.5 py-1 text-xs ${project.online ? 'border-emerald-600/60 bg-emerald-900/30 text-emerald-200' : 'border-[#30363d] bg-[#0d1117] text-slate-300'}`}
          title={project.online ? 'Online: anyone with the link can open the site. Click to make it offline.' : 'Offline: only people logged in to HiveMind can open the site. Click to put it online.'}
          aria-pressed={!!project.online}
          onClick={setOnline}
        >
          {project.online ? '🌐 Online — anyone with the link' : '🔒 Offline — login needed'}
        </button>
        {/* The stable site link (never expires, unlike a preview link): the one to share once the project is online. */}
        <a className="btn-ghost text-xs" href={`/api/projects/site/${encodeURIComponent(project.id)}/`} target="_blank" rel="noreferrer noopener" title="Open the site on its own link (this link does not expire)">
          🔗 Site link
        </a>
        <label className="btn-ghost cursor-pointer text-xs">
          Upload .zip
          <input type="file" accept=".zip" hidden onChange={(e) => e.target.files?.[0] && uploadZip(e.target.files[0])} />
        </label>
        <a className="btn-ghost text-xs" href={`/api/projects/${project.id}/zip`}>
          Download .zip
        </a>
        <button className="btn-ghost text-xs" onClick={rename}>
          Rename
        </button>
        <button className="btn-ghost text-xs text-red-300" onClick={remove}>
          Delete
        </button>
      </div>
      <nav className="flex gap-1 border-b border-[#30363d]">
        {(Object.keys(SUBS) as Sub[]).map((s) => (
          <button key={s} onClick={() => setSub(s)} className={`px-3 py-1.5 text-sm ${sub === s ? 'border-b-2 border-indigo-400 text-white' : 'text-slate-400 hover:text-white'}`}>
            {SUBS[s]}
          </button>
        ))}
      </nav>
      {sub === 'files' && <FilesTab project={project} files={files} folders={folders} previewUrl={previewUrl} reload={() => (loadTree(), onChanged())} />}
      {sub === 'preview' && <PreviewTab files={files} previewUrl={previewUrl} reload={loadTree} />}
      {sub === 'history' && <HistoryTab project={project} />}
      {sub === 'github' && <GithubTab project={project} onChanged={() => (loadTree(), onChanged())} />}
      {sub === 'build' && <BuildTab project={project} hasPackage={files.some((f) => f.path === 'package.json')} onBuilt={() => (loadTree(), onChanged())} />}
    </div>
  );
}



const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|ico|bmp|svg)$/i;
const MEDIA_EXT = /\.(mp4|webm|mp3|wav|ogg)$/i;
type Kind = 'image' | 'html' | 'media' | 'text' | 'other';
const kindOf = (f: ProjectFile): Kind => (IMAGE_EXT.test(f.path) ? 'image' : /\.html?$/i.test(f.path) ? 'html' : MEDIA_EXT.test(f.path) ? 'media' : f.text ? 'text' : 'other');
const ICON: Record<Kind, string> = { image: '🖼', html: '🌐', media: '🎞', text: '📄', other: '📦' };
const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

interface TreeDir {
  name: string;
  path: string;
  dirs: TreeDir[];
  files: ProjectFile[];
  count: number;
}

/** Files and (also empty) folders as a tree: folders first, each sorted by name. */
function buildTree(files: ProjectFile[], folders: string[]): TreeDir {
  const root: TreeDir = { name: '', path: '', dirs: [], files: [], count: 0 };
  const dirOf = (path: string): TreeDir => {
    if (!path) return root;
    const i = path.lastIndexOf('/');
    const parent = dirOf(i < 0 ? '' : path.slice(0, i));
    let d = parent.dirs.find((x) => x.path === path);
    if (!d) parent.dirs.push((d = { name: path.slice(i + 1), path, dirs: [], files: [], count: 0 }));
    return d;
  };
  folders.forEach(dirOf);
  for (const f of files) {
    const i = f.path.lastIndexOf('/');
    dirOf(i < 0 ? '' : f.path.slice(0, i)).files.push(f);
  }
  const finish = (d: TreeDir): number => {
    d.dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    d.files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    return (d.count = d.files.length + d.dirs.reduce((n, x) => n + finish(x), 0));
  };
  finish(root);
  return root;
}

/**
 * The project's files as a tree: open a file to edit it (text), see it (pictures, media) or run it sandboxed (HTML);
 * download one file, one folder or the whole project as a zip.
 */
function FilesTab({ project, files, folders, previewUrl, reload }: { project: Project; files: ProjectFile[]; folders: string[]; previewUrl: string; reload: () => void }) {
  const [open, setOpen] = useState<string>();
  const [mode, setMode] = useState<'preview' | 'code'>('preview');
  const [text, setText] = useState<string>();
  const [saved, setSaved] = useState('');
  const [filter, setFilter] = useState('');
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const [n, setN] = useState(0);
  const base = `/api/projects/${project.id}`;
  const enc = encodeURIComponent;
  const dirty = text !== undefined && text !== saved;
  const file = files.find((f) => f.path === open);
  const kind = file ? kindOf(file) : undefined;
  const download = (path: string) => `${base}/file?path=${enc(path)}&raw=1`;
  const previewOf = (path: string) => (previewUrl ? `${previewUrl}${encPath(path)}` : '');

  // A small project shows every folder open; a big one starts folded (a click turns either way).
  const defaultOpen = files.length <= 60;
  const isOpen = (path: string) => !!filter || defaultOpen !== toggled.has(path);
  const toggle = (path: string) =>
    setToggled((t) => {
      const next = new Set(t);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const loadText = async (path: string) => {
    try {
      const r = await api<{ text: string }>(`${base}/file?path=${enc(path)}`);
      setText(r.text);
      setSaved(r.text);
    } catch {}
  };
  const openFile = async (f: ProjectFile) => {
    if (dirty && !confirm('Leave without saving?')) return;
    const k = kindOf(f);
    setOpen(f.path);
    setText(undefined);
    setSaved('');
    setMode(k === 'text' ? 'code' : 'preview');
    if (k === 'text') await loadText(f.path);
  };
  const showCode = async () => {
    setMode('code');
    if (open && text === undefined && file?.text) await loadText(open);
  };
  const save = async () => {
    if (!open || text === undefined) return;
    try {
      await api(`${base}/file?path=${enc(open)}`, { method: 'PUT', body: { text } });
      setSaved(text);
      setN((x) => x + 1);
      toast('Saved', 'ok');
      reload();
    } catch {}
  };
  const newFile = async (dir = '') => {
    const path = prompt('New file (path in the project)', `${dir ? `${dir}/` : ''}index.html`);
    if (!path) return;
    try {
      await api(`${base}/file?path=${enc(path)}`, { method: 'PUT', body: { text: '' } });
      reload();
      setOpen(path);
      setMode('code');
      setText('');
      setSaved('');
    } catch {}
  };
  const newFolder = async () => {
    const path = prompt('New folder', 'pages');
    if (path) await api(`${base}/folder`, { body: { path } }).then(reload, () => {});
  };
  const move = async (from: string) => {
    const to = prompt('Move or rename to', from);
    if (to && to !== from) await api(`${base}/move`, { body: { from, to } }).then(() => (open === from && setOpen(to), reload()), () => {});
  };
  const remove = async (path: string, folder?: TreeDir) => {
    if (!confirm(folder ? `Delete the folder ${path} and the ${folder.count} file${folder.count === 1 ? '' : 's'} in it?` : `Delete ${path}?`)) return;
    await api(`${base}/file?path=${enc(path)}`, { method: 'DELETE' }).then(() => ((open === path || (folder && open?.startsWith(`${path}/`))) && setOpen(undefined), reload()), () => {});
  };
  const uploadFiles = async (list: FileList) => {
    const folder = prompt('Upload into which folder? (empty: the top)', '') ?? '';
    for (const f of Array.from(list)) {
      const path = `${folder.replace(/^\/+|\/+$/g, '')}${folder ? '/' : ''}${f.name}`;
      try {
        await upload(`${base}/file?path=${enc(path)}`, f, 'application/octet-stream');
      } catch (e) {
        toast(`${path}: ${(e as Error).message}`);
      }
    }
    reload();
  };

  const tree = useMemo(() => {
    const words = filter.toLowerCase();
    return words ? buildTree(files.filter((f) => f.path.toLowerCase().includes(words)), []) : buildTree(files, folders);
  }, [files, folders, filter]);

  const action = 'rounded px-1 text-slate-400 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:text-white';
  const renderDir = (d: TreeDir, depth: number): ReactNode => (
    <>
      {d.dirs.map((x) => (
        <div key={x.path}>
          <div className="group flex items-center gap-1 py-0.5 pr-2 text-xs hover:bg-[#161b22]" style={{ paddingLeft: 6 + depth * 14 }}>
            <button className="flex min-w-0 flex-1 items-center gap-1 text-left text-slate-300" aria-expanded={isOpen(x.path)} onClick={() => toggle(x.path)} title={x.path}>
              <span className="w-3 text-slate-500">{isOpen(x.path) ? '▾' : '▸'}</span>
              <span className="truncate">📁 {x.name}</span>
              <span className="text-slate-600">{x.count}</span>
            </button>
            {x.count > 0 && (
              <a className={action} href={`${base}/zip?folder=${enc(x.path)}`} title={`Download ${x.path} as .zip`} aria-label={`Download ${x.path} as zip`}>
                ⬇
              </a>
            )}
            <button className={action} onClick={() => newFile(x.path)} title="New file here" aria-label={`New file in ${x.path}`}>
              ＋
            </button>
            <button className={`${action} text-red-400`} onClick={() => remove(x.path, x)} title="Delete folder" aria-label={`Delete ${x.path}`}>
              ✕
            </button>
          </div>
          {isOpen(x.path) && renderDir(x, depth + 1)}
        </div>
      ))}
      {d.files.map((f) => (
        <div key={f.path} className={`group flex items-center gap-1 py-0.5 pr-2 text-xs ${open === f.path ? 'bg-[#21262d]' : 'hover:bg-[#161b22]'}`} style={{ paddingLeft: 6 + depth * 14 + 16 }}>
          <button className="flex min-w-0 flex-1 items-center gap-1 text-left font-mono text-slate-200" title={f.path} onClick={() => openFile(f)}>
            <span className="font-sans">{ICON[kindOf(f)]}</span>
            <span className="truncate">{filter ? f.path : f.path.split('/').pop()}</span>
          </button>
          <span className="shrink-0 text-slate-500">{size(f.size)}</span>
          <a className={action} href={download(f.path)} title="Download" aria-label={`Download ${f.path}`}>
            ⬇
          </a>
          <button className={action} onClick={() => move(f.path)} title="Move or rename" aria-label={`Move or rename ${f.path}`}>
            ✎
          </button>
          <button className={`${action} text-red-400`} onClick={() => remove(f.path)} title="Delete" aria-label={`Delete ${f.path}`}>
            ✕
          </button>
        </div>
      ))}
    </>
  );

  const canPreview = kind === 'image' || kind === 'html' || kind === 'media';
  const canCode = !!file?.text;
  return (
    <div className="flex flex-col gap-3 lg:flex-row">
      <div className="space-y-2 lg:w-80 lg:shrink-0">
        <div className="flex flex-wrap gap-1">
          <button className="btn-ghost text-xs" onClick={() => newFile()}>
            New file
          </button>
          <button className="btn-ghost text-xs" onClick={newFolder}>
            New folder
          </button>
          <label className="btn-ghost cursor-pointer text-xs">
            Upload files
            <input type="file" multiple hidden onChange={(e) => e.target.files && uploadFiles(e.target.files)} />
          </label>
          {!filter && folders.length > 0 && (
            <button className="btn-ghost text-xs" onClick={() => setToggled(defaultOpen ? new Set(folders) : new Set())} title="Fold every folder">
              Fold all
            </button>
          )}
        </div>
        <input className="input py-1 text-xs" type="search" placeholder="Filter files…" aria-label="Filter files" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="max-h-[65vh] overflow-auto rounded border border-[#30363d] py-1">
          {tree.count === 0 && tree.dirs.length === 0 && <p className="p-2 text-xs text-slate-500">{filter ? 'No file matches.' : 'No files yet.'}</p>}
          {renderDir(tree, 0)}
        </div>
        <p className="text-[11px] text-slate-500">
          {files.length} files · {size(files.reduce((s, f) => s + f.size, 0))} ·{' '}
          <a className="text-sky-400 hover:underline" href={`${base}/zip`}>
            download all as .zip
          </a>
        </p>
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        {open && file ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate font-mono text-sm" title={open}>
                {open}
              </span>
              <span className="text-xs text-slate-500">{size(file.size)}</span>
              {dirty && <span className="text-xs text-amber-300">not saved</span>}
              <span className="ml-auto" />
              {canPreview && canCode && (
                <div className="flex overflow-hidden rounded-md border border-[#30363d] text-xs" role="group" aria-label="Show">
                  <button className={`px-2 py-1 ${mode === 'preview' ? 'bg-[#21262d] text-white' : 'text-slate-400'}`} aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>
                    Preview
                  </button>
                  <button className={`px-2 py-1 ${mode === 'code' ? 'bg-[#21262d] text-white' : 'text-slate-400'}`} aria-pressed={mode === 'code'} onClick={showCode}>
                    Code
                  </button>
                </div>
              )}
              {canPreview && mode === 'preview' && previewUrl && (
                <a className="btn-ghost text-xs" href={previewOf(open)} target="_blank" rel="noreferrer noopener">
                  Open ↗
                </a>
              )}
              <a className="btn-ghost text-xs" href={download(open)}>
                ⬇ Download
              </a>
              {mode === 'code' && canCode && (
                <button className="btn px-3 py-1 text-sm" disabled={!dirty} onClick={save}>
                  Save
                </button>
              )}
            </div>
            {mode === 'preview' && kind === 'image' && previewUrl && (
              <div className="flex min-h-48 items-center justify-center rounded border border-[#30363d] bg-[repeating-conic-gradient(#1f2937_0%_25%,#111827_0%_50%)] bg-[length:16px_16px] p-3">
                <img key={`${open}-${n}`} src={previewOf(open)} alt={open} className="max-h-[65vh] max-w-full object-contain" />
              </div>
            )}
            {mode === 'preview' && kind === 'html' && previewUrl && (
              <>
                <iframe key={`${open}-${n}`} title={`Preview of ${open}`} src={previewOf(open)} sandbox="allow-scripts allow-forms allow-modals" className="h-[65vh] w-full rounded border border-[#30363d] bg-white" />
                <p className="text-[11px] text-slate-500">Runs sandboxed: the page can't use your HiveMind login.</p>
              </>
            )}
            {mode === 'preview' &&
              kind === 'media' &&
              previewUrl &&
              (/\.(mp3|wav|ogg)$/i.test(open) ? (
                <audio key={open} controls src={previewOf(open)} className="w-full" />
              ) : (
                <video key={open} controls src={previewOf(open)} className="max-h-[65vh] max-w-full rounded border border-[#30363d]" />
              ))}
            {mode === 'code' &&
              canCode &&
              (text === undefined ? (
                <Loading className="text-sm text-slate-400" />
              ) : (
                <textarea
                  className="input min-h-[60vh] font-mono text-xs leading-5"
                  spellCheck={false}
                  aria-label={`Contents of ${open}`}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                      e.preventDefault();
                      save();
                    }
                  }}
                />
              ))}
            {kind === 'other' && (
              <div className="card space-y-2 text-sm text-slate-400">
                <p>No preview for this kind of file.</p>
                <a className="btn inline-block px-3 py-1 text-sm" href={download(open)}>
                  ⬇ Download {open.split('/').pop()}
                </a>
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-400">
            Pick a file to see or edit it: pictures and HTML pages show a preview, text files open in the editor. Workflows change files with the Write files block; each change shows under History.
          </p>
        )}
      </div>
    </div>
  );
}

function PreviewTab({ files, previewUrl, reload }: { files: ProjectFile[]; previewUrl: string; reload: () => void }) {
  const pages = files.filter((f) => /\.html?$/i.test(f.path)).map((f) => f.path);
  const start = ['index.html', 'dist/index.html', 'build/index.html'].find((p) => pages.includes(p)) ?? pages[0] ?? '';
  const [page, setPage] = useState(start);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!pages.includes(page)) setPage(start);
  }, [files]);
  if (!pages.length) return <p className="text-sm text-slate-400">No HTML pages yet.</p>;
  const url = `${previewUrl}${page}`;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select className="input w-auto py-1 text-xs" value={page} onChange={(e) => setPage(e.target.value)}>
          {pages.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </Select>
        <button className="btn-ghost text-xs" onClick={() => (reload(), setN((x) => x + 1))}>
          Reload
        </button>
        <a className="text-xs text-sky-400 hover:underline" href={url} target="_blank" rel="noreferrer noopener">
          Open in a new tab ↗
        </a>
        <span className="text-xs text-slate-500">Runs sandboxed: the page can't use your HiveMind login.</span>
      </div>
      <iframe key={`${url}-${n}`} title="Preview" src={url} sandbox="allow-scripts allow-forms allow-popups allow-modals" className="h-[70vh] w-full rounded border border-[#30363d] bg-white" />
    </div>
  );
}

function HistoryTab({ project }: { project: Project }) {
  const [h, setH] = useState<{ changes: ProjectChange[]; commits: { sha: string; message: string; at: string; author: string }[] }>();
  useEffect(() => {
    api(`/api/projects/${project.id}/history`, { quiet: true }).then(setH).catch(() => {});
  }, [project.id, project.updatedAt]);
  if (!h) return <Loading className="text-sm text-slate-400" />;
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <div className="space-y-2">
        {h.changes.length === 0 && <p className="text-sm text-slate-400">No changes yet.</p>}
        {h.changes.map((c) => (
          <div key={c.id} className="card space-y-1">
            <div className="text-xs text-slate-400">
              {new Date(`${c.at.replace(' ', 'T')}Z`).toLocaleString()} · {c.source}
              {c.runId && <span className="ml-1 font-mono text-slate-500">run {c.runId}</span>}
            </div>
            {c.changes.map((x) => (
              <ChangeRow key={x.path} c={x} />
            ))}
          </div>
        ))}
      </div>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">Commits</h3>
        {h.commits.length === 0 && <p className="text-xs text-slate-500">Not connected to GitHub, or nothing committed yet.</p>}
        {h.commits.map((c) => (
          <div key={c.sha} className="text-xs">
            <span className="font-mono text-slate-500">{c.sha.slice(0, 7)}</span> {c.message}
            <div className="text-slate-500">
              {c.author} · {new Date(c.at).toLocaleString()}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function GithubTab({ project, onChanged }: { project: Project; onChanged: () => void }) {
  const [status, setStatus] = useState<GitStatus>();
  const [repos, setRepos] = useState<{ fullName: string; private: boolean; defaultBranch: string }[]>();
  const [repo, setRepo] = useState('');
  const [newName, setNewName] = useState(project.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
  const [branch, setBranch] = useState('main');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const base = `/api/projects/${project.id}`;
  const load = () => api<GitStatus>(`${base}/git`, { quiet: true }).then(setStatus).catch(() => {});
  useEffect(() => {
    load();
  }, [project.id, project.updatedAt]);
  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await fn();
      await load();
      onChanged();
    } catch {
      // api() shows the error.
    } finally {
      setBusy('');
    }
  };

  if (!status) return <Loading className="text-sm text-slate-400" />;
  if (!status.connected)
    return (
      <div className="max-w-xl space-y-3">
        <p className="text-sm text-slate-300">
          Connect this project to a GitHub repo. It uses your token from <b>Settings → GitHub</b>. An empty project gets the repo's files; a project with files starts a branch that is still empty on
          GitHub.
        </p>
        <div className="card space-y-2">
          <div className="text-sm font-semibold">An existing repo</div>
          {repos ? (
            <Select className="input text-sm" value={repo} onChange={(e) => (setRepo(e.target.value), setBranch(repos.find((r) => r.fullName === e.target.value)?.defaultBranch ?? 'main'))}>
              <option value="">Pick a repo…</option>
              {repos.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName}
                  {r.private ? ' (private)' : ''}
                </option>
              ))}
            </Select>
          ) : (
            <button className="btn-ghost text-sm" onClick={() => api(`/api/github/repos`).then(setRepos, () => {})}>
              Load my repos
            </button>
          )}
          <input className="input text-sm" placeholder="or type owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} />
          <input className="input text-sm" placeholder="Branch" value={branch} onChange={(e) => setBranch(e.target.value)} />
          <button className="btn text-sm" disabled={!repo || !!busy} onClick={() => run('connect', () => api(`${base}/git/connect`, { body: { repo, branch } }))}>
            {busy === 'connect' ? 'Connecting…' : 'Connect'}
          </button>
        </div>
        <div className="card space-y-2">
          <div className="text-sm font-semibold">A new private repo</div>
          <input className="input text-sm" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <button className="btn text-sm" disabled={!newName || !!busy} onClick={() => run('create', () => api(`${base}/git/connect`, { body: { repo: newName, branch: 'main', create: true } }))}>
            {busy === 'create' ? 'Making it…' : 'Make the repo and connect'}
          </button>
          <p className="text-xs text-slate-500">Needs the token right "Administration: read and write" (to make repos).</p>
        </div>
      </div>
    );
  return (
    <div className="max-w-2xl space-y-3">
      <div className="card space-y-1 text-sm">
        <div>
          <a className="text-sky-400 hover:underline" href={`https://github.com/${status.repo}`} target="_blank" rel="noreferrer noopener">
            {status.repo}
          </a>{' '}
          on <b>{status.branch}</b>
        </div>
        <div className="text-xs text-slate-400">
          {status.changes.length} uncommitted change{status.changes.length === 1 ? '' : 's'} · {status.ahead} commit{status.ahead === 1 ? '' : 's'} not on GitHub yet
        </div>
        {status.lastCommit && (
          <div className="text-xs text-slate-500">
            Last: <span className="font-mono">{status.lastCommit.sha.slice(0, 7)}</span> {status.lastCommit.message}
          </div>
        )}
        {status.changes.length > 0 && <pre className="max-h-32 overflow-auto rounded bg-[#0d1117] p-2 font-mono text-[11px] text-slate-400">{status.changes.join('\n')}</pre>}
      </div>
      <div className="flex flex-wrap gap-2">
        <input className="input max-w-sm flex-1 py-1 text-sm" placeholder="Commit message" value={message} onChange={(e) => setMessage(e.target.value)} />
        <button className="btn px-3 py-1 text-sm" disabled={!!busy || !status.changes.length} onClick={() => run('commit', () => api(`${base}/git/commit`, { body: { message } }).then(() => setMessage('')))}>
          Commit
        </button>
        <button className="btn px-3 py-1 text-sm" disabled={!!busy} onClick={() => run('push', () => api(`${base}/git/push`, { method: 'POST' }).then(() => toast('Pushed', 'ok')))}>
          {busy === 'push' ? 'Pushing…' : 'Push'}
        </button>
        <button className="btn-ghost px-3 py-1 text-sm" disabled={!!busy} onClick={() => run('pull', () => api(`${base}/git/pull`, { method: 'POST' }).then(() => toast('Pulled', 'ok')))}>
          {busy === 'pull' ? 'Pulling…' : 'Pull'}
        </button>
        <button
          className="btn-ghost px-3 py-1 text-sm"
          disabled={!!busy}
          onClick={() =>
            run('pr', () =>
              api<{ url: string }>(`${base}/git/pr`, { body: { title: message || 'Changes from HiveMind' } }).then((r) => {
                toast('Pull request made', 'ok');
                window.open(r.url, '_blank', 'noopener');
              }),
            )
          }
        >
          Pull request
        </button>
        <button className="btn-ghost ml-auto px-3 py-1 text-sm text-red-300" disabled={!!busy} onClick={() => confirm('Disconnect? The files stay; the git history in this project is removed (GitHub keeps everything).') && run('disconnect', () => api(`${base}/git/disconnect`, { method: 'POST' }))}>
          Disconnect
        </button>
      </div>
      <p className="text-xs text-slate-500">
        Push never forces: when GitHub has newer commits, Pull first (your commits go on top of GitHub's). After a pull request the project shows its own branch again; Pull once the request is merged.
      </p>
    </div>
  );
}

function BuildTab({ project, hasPackage, onBuilt }: { project: Project; hasPackage: boolean; onBuilt: () => void }) {
  const [script, setScript] = useState('build');
  const [result, setResult] = useState<BuildResult>();
  const [busy, setBusy] = useState(false);
  const build = async () => {
    setBusy(true);
    try {
      const r = await api<BuildResult>(`/api/projects/${project.id}/build`, { body: { script } });
      setResult(r);
      if (r.ok) onBuilt();
    } catch {
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="max-w-3xl space-y-3">
      {!hasPackage && <p className="text-sm text-slate-400">This project has no package.json: a plain HTML site needs no build. Projects with React, Vite and the like build here.</p>}
      <div className="flex items-center gap-2">
        <span className="text-sm text-slate-300">npm run</span>
        <input className="input w-40 py-1 font-mono text-sm" value={script} onChange={(e) => setScript(e.target.value)} />
        <button className="btn px-3 py-1 text-sm" disabled={busy || !hasPackage} onClick={build}>
          {busy ? 'Building…' : 'Build'}
        </button>
      </div>
      <p className="text-xs text-slate-500">Runs npm install and the script inside HiveMind, on a copy of the project, without HiveMind's keys, for at most 10 minutes. The output folder (dist/) is copied into the project.</p>
      {result && (
        <div className={`card space-y-1 ${result.ok ? 'border-emerald-800' : 'border-red-800'}`}>
          <div className="text-sm">
            {result.ok ? `Built in ${Math.round(result.ms / 1000)} s → ${result.outDir}/` : 'The build failed'}
          </div>
          <pre className="max-h-96 overflow-auto rounded bg-[#0d1117] p-2 font-mono text-[11px] text-slate-300">{result.log}</pre>
        </div>
      )}
    </div>
  );
}

interface Outside {
  enabled: boolean;
  roots: string[];
  list: { root: string; mounted: boolean; folders: { name: string; path: string; git: boolean }[] }[];
}

/**
 * Folders of other apps (admins): e.g. T3 Code's projects, mounted into the HiveMind container as /projects. Switched
 * on, each folder there can be opened as a project in place, so workflows read and change the same files.
 */
function OtherApps({ projects, onOpened }: { projects: Project[]; onOpened: (id: string) => void }) {
  const [o, setO] = useState<Outside | null>(null);
  const [roots, setRoots] = useState('');
  useEffect(() => {
    api<Outside>('/api/outside-folders', { quiet: true })
      .then((x) => {
        setO(x);
        setRoots(x.roots.join(', '));
      })
      .catch(() => setO(null));
  }, []);
  if (!o) return null;
  const save = async (patch: Partial<Outside>) => {
    try {
      const x = await api<Outside>('/api/outside-folders', { method: 'PUT', body: patch });
      setO(x);
      setRoots(x.roots.join(', '));
    } catch {}
  };
  const opened = new Map(projects.filter((p) => p.outside).map((p) => [p.outside!, p.id]));
  return (
    <details className="mt-4 rounded-md border border-[#30363d] p-2 text-sm" open={o.enabled}>
      <summary className="cursor-pointer text-slate-300">Folders of other apps</summary>
      <p className="mt-1 text-xs text-slate-500">
        Folders of other apps (like T3 Code) mounted into HiveMind in its Docker template. Switched on, you can open them here as projects: workflows then read and change the same files. Deleting such a
        project only removes it from HiveMind; the folder stays.
      </p>
      <label className="mt-2 flex items-center gap-2 text-xs">
        <input type="checkbox" checked={o.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
        Allow HiveMind to work in these folders
      </label>
      <div className="mt-2 flex gap-1">
        <input className="input py-1 text-xs" value={roots} onChange={(e) => setRoots(e.target.value)} placeholder="/projects" title="Folders inside the HiveMind container, comma separated" />
        <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => save({ roots: roots.split(/[,\s]+/).filter(Boolean) })}>
          Save
        </button>
      </div>
      {o.list.map((r) => (
        <div key={r.root} className="mt-2 space-y-1">
          <div className="text-xs font-semibold text-slate-400">{r.root}</div>
          {!r.mounted && <p className="text-xs text-amber-300">Not mounted: add it as a path in HiveMind&apos;s Docker template (Unraid: Edit → Add another Path).</p>}
          {r.mounted && r.folders.length === 0 && <p className="text-xs text-slate-500">No folders in it yet.</p>}
          {r.folders.map((f) => (
            <div key={f.path} className="flex items-center gap-2 text-xs">
              <span className="min-w-0 flex-1 truncate" title={f.path}>
                {f.name}
                {f.git && <span className="ml-1 text-slate-500">git</span>}
              </span>
              {opened.has(f.path) ? (
                <button className="btn-ghost px-2 py-0.5" onClick={() => onOpened(opened.get(f.path)!)}>
                  Show
                </button>
              ) : (
                <button
                  className="btn-ghost px-2 py-0.5"
                  disabled={!o.enabled}
                  onClick={async () => {
                    try {
                      const p = await api<Project>('/api/projects/outside', { body: { path: f.path } });
                      toast(`${p.name} is now a project`, 'ok');
                      onOpened(p.id);
                    } catch {}
                  }}
                >
                  Open as project
                </button>
              )}
            </div>
          ))}
        </div>
      ))}
    </details>
  );
}
