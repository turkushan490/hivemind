// R60: the right panel's "Chat files": every file in the chat's own folder (pictures it made, files added to it) with
// open / download / delete, and tick boxes to copy or move files into a project. Files left only here go when the
// chat is deleted for good; files in a project stay.
import { Select } from '../components/Select';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';
import { toast } from '../notify';
import { isSkillFile, saveFileAsSkill, SKILLS_LINK } from './skillSave';
import { open3d, useChatCards, view3dFormat } from './model3dView';
import { chatFilesToProject,deleteChatFolderFile, loadChatFolder, sizeLabel, toProjectToast, type ChatFolder } from './chatFolder';
import { Loading } from '../components/Motion';

export function ChatFilesPanel({ chatId, refresh = 0, onPicture, initial, unlocked = false }: { chatId: string; refresh?: number; onPicture?: (path: string) => void; initial?: ChatFolder; unlocked?: boolean }) {
  // R89: skill-like files saved into HiveMind's skills (path → the new skill's name).
  const [savedSkills, setSavedSkills] = useState<Record<string, string>>({});
  const [savingSkill, setSavingSkill] = useState('');
  const saveSkill = async (path: string, name: string) => {
    setSavingSkill(path);
    try {
      const skill = await saveFileAsSkill(path, name, unlocked);
      setSavedSkills((m) => ({ ...m, [path]: skill }));
      toast(`Saved in Skills → ${skill}`, 'ok');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingSkill('');
    }
  };
  const { cards } = useChatCards();
  // R159: a model file the agent made opens with its card (true size, axes, part boxes, versions).
  const cardOf = (path: string) => {
    const card = cards.find((c) => (Array.isArray(c.files) ? c.files : []).some((x) => x.path === path));
    return card ? { card } : {};
  };
  const [folder, setFolder] = useState<ChatFolder | null>(initial ?? null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(null);
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    loadChatFolder(chatId)
      .then((f) => {
        setFolder(f);
        setPicked((p) => new Set([...p].filter((x) => f.files.some((y) => y.path === x))));
      })
      .catch(() => setFolder({ files: [], count: 0, bytes: 0 }));
  }, [chatId]);
  useEffect(() => {
    setPicked(new Set());
    load();
  }, [load, refresh]);
  // The project list only once something is ticked.
  useEffect(() => {
    if (!picked.size || projects) return;
    api<{ id: string; name: string }[]>('/api/projects', { quiet: true })
      .then((l) => {
        setProjects(l.map((p) => ({ id: p.id, name: p.name })));
        if (l.length && !project) setProject(l[0].id);
      })
      .catch(() => setProjects([]));
  }, [picked.size, projects, project]);

  if (!folder) return <Loading className="text-xs text-slate-500" />;
  if (!folder.files.length) return <p className="text-xs text-slate-500">Files added to this chat and pictures it makes are kept here until the chat is deleted for good.</p>;

  const toggle = (path: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
  const all = picked.size === folder.files.length;
  const remove = async (path: string, name: string) => {
    if (!confirm(`Delete "${name}" from this chat? Copies in projects stay.`)) return;
    await deleteChatFolderFile(chatId, path).catch(() => undefined);
    load();
  };
  const send = async (move: boolean) => {
    if (!project) return toast('Pick a project first');
    setBusy(true);
    try {
      const r = await chatFilesToProject(chatId, { paths: [...picked], project, move });
      toast(toProjectToast(r, move), r.failed.length ? undefined : 'ok');
      setPicked(new Set());
      load();
    } catch {
      /* the api shows the error */
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1.5" data-testid="chat-files">
      <div className="flex items-center gap-2 text-xs text-slate-500">
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(folder.files.map((f) => f.path)))} aria-label="Select all chat files" />
          All
        </label>
        <span className="ml-auto">
          {folder.count} file{folder.count === 1 ? '' : 's'} · {sizeLabel(folder.bytes)}
        </span>
      </div>
      <div className="max-h-72 space-y-1 overflow-auto">
        {folder.files.map((f) => (
          <div key={f.path} className="flex items-center gap-1.5 rounded-md bg-[#161b22] px-2 py-1 text-sm">
            <input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} aria-label={`Select ${f.name}`} className="h-4 w-4 shrink-0" />
            {f.picture ? (
              <button className="shrink-0" title="Open" onClick={() => onPicture?.(f.path)}>
                <img src={fileUrl(f.path)} alt="" className="h-7 w-7 rounded object-cover" loading="lazy" />
              </button>
            ) : (
              <span className="shrink-0">📄</span>
            )}
            {view3dFormat(f.path) ? (
              // R159: a 3D file opens in the chat's 3D view (turn it, paint marks); ⬇ still downloads it.
              <button className="min-w-0 flex-1 truncate text-left text-indigo-200 hover:underline" title={`${f.name} — open in the 3D view`} aria-label={`Open ${f.name} in the 3D view`} onClick={() => open3d({ chatId, path: f.path, name: f.name, bytes: f.size, ...cardOf(f.path) })}>
                🧊 {f.name}
              </button>
            ) : (
              <a href={fileUrl(f.path)} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-slate-200 hover:underline" title={`${f.name} — open`}>
                {f.name}
              </a>
            )}
            <span className="shrink-0 text-[11px] text-slate-500">{sizeLabel(f.size)}</span>
            <a href={fileUrl(f.path, false)} download={f.name} className="shrink-0 px-1 text-xs text-slate-400 hover:text-slate-200" title="Download">
              ⬇
            </a>
            {isSkillFile(f.name) &&
              (savedSkills[f.path] ? (
                <a href={SKILLS_LINK} className="shrink-0 whitespace-nowrap px-1 text-xs text-emerald-300 hover:underline" title="Open it in Skills">
                  Skills → {savedSkills[f.path]}
                </a>
              ) : (
                <button
                  className="shrink-0 whitespace-nowrap rounded border border-indigo-500/40 px-1.5 py-0.5 text-xs text-indigo-300 hover:bg-indigo-500/10 disabled:opacity-50"
                  title="Save to HiveMind skills"
                  aria-label={`Save ${f.name} to HiveMind skills`}
                  disabled={savingSkill === f.path}
                  onClick={() => void saveSkill(f.path, f.name)}
                >
                  {savingSkill === f.path ? 'Saving…' : '＋ Skills'}
                </button>
              ))}
            <button className="shrink-0 px-1 text-xs text-slate-500 hover:text-red-300" title="Delete from this chat" onClick={() => void remove(f.path, f.name)}>
              🗑
            </button>
          </div>
        ))}
      </div>
      {picked.size > 0 && (
        <div className="space-y-1.5 rounded-md border border-[#30363d] p-2">
          <div className="text-xs text-slate-400">
            {picked.size} picked → project
          </div>
          <Select className="input w-full text-sm" value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
            {projects === null && <option value="">Loading projects…</option>}
            {projects?.length === 0 && <option value="">No projects yet</option>}
            {projects?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <div className="flex flex-wrap gap-1.5">
            <button className="btn flex-1 px-2 py-1 text-xs" disabled={busy || !project} onClick={() => void send(false)}>
              Copy to project
            </button>
            <button className="btn-ghost flex-1 border border-[#30363d] px-2 py-1 text-xs" disabled={busy || !project} onClick={() => void send(true)} title="The chat keeps no copy (pictures shown in a message stay)">
              Move to project
            </button>
          </div>
        </div>
      )}
      <p className="text-[11px] text-slate-500">Deleted with the chat (for good). Files in a project stay.</p>
    </div>
  );
}
