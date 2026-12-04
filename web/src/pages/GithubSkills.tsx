import type { GithubSettings, Skill } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { useOnUnlockFlip, useUnlock } from '../unlock';

/** Settings → GitHub: your token (never shown again) and who commits. */
export function GithubPanel({ active }: { active: boolean }) {
  const [s, setS] = useState<GithubSettings>();
  const [token, setToken] = useState('');
  const [author, setAuthor] = useState({ name: '', email: '' });
  const load = () =>
    api<GithubSettings>('/api/settings/github', { quiet: true })
      .then((x) => {
        setS(x);
        setAuthor({ name: x.authorName ?? '', email: x.authorEmail ?? '' });
      })
      .catch(() => {});
  useEffect(() => {
    if (active) load();
  }, [active]);
  const save = async (body: Record<string, string>) => {
    try {
      setS(await api<GithubSettings>('/api/settings/github', { method: 'PUT', body }));
      setToken('');
      toast('Saved', 'ok');
    } catch {}
  };
  return (
    <div className="max-w-2xl space-y-4">
      <div className="card space-y-2">
        <h2 className="font-semibold">GitHub</h2>
        <p className="text-sm text-slate-300">
          Your own token lets projects push to your repos (Projects → GitHub, and the Git block). It is stored encrypted and never shown again; workflows can't read it.
        </p>
        <p className="text-xs text-slate-400">
          Make a <b>fine-grained token</b> on GitHub (Settings → Developer settings → Fine-grained tokens) for the repos you want, with <b>Contents: read and write</b> (and Pull requests: read and
          write for pull requests). Add <b>Administration: read and write</b> only if HiveMind should make new repos.
        </p>
        {s?.hasToken ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>
              Token <span className="font-mono">…{s.last4}</span>
              {s.login && (
                <>
                  {' '}
                  of <b>{s.login}</b>
                </>
              )}
            </span>
            <button className="btn-ghost text-xs" onClick={() => api<{ login?: string }>('/api/settings/github/test', { method: 'POST' }).then((r) => toast(`Works: ${r.login ?? 'ok'}`, 'ok'), () => {})}>
              Test
            </button>
            <button className="btn-ghost text-xs text-red-300" onClick={() => confirm('Remove your GitHub token?') && api('/api/settings/github', { method: 'DELETE' }).then(load, () => {})}>
              Remove
            </button>
          </div>
        ) : (
          <p className="text-sm text-slate-400">No token yet.</p>
        )}
        <div className="flex gap-2">
          <input className="input font-mono text-sm" type="password" autoComplete="off" placeholder={s?.hasToken ? 'Replace the token…' : 'github_pat_…'} value={token} onChange={(e) => setToken(e.target.value)} />
          <button className="btn shrink-0" disabled={!token.trim()} onClick={() => save({ token })}>
            Save
          </button>
        </div>
      </div>
      {s?.hasToken && (
        <div className="card space-y-2">
          <h3 className="font-semibold">Commits are made by</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            <input className="input text-sm" placeholder={s.login ?? 'Name'} value={author.name} onChange={(e) => setAuthor({ ...author, name: e.target.value })} />
            <input className="input text-sm" placeholder={s.login ? `${s.login}@users.noreply.github.com` : 'E-mail'} value={author.email} onChange={(e) => setAuthor({ ...author, email: e.target.value })} />
          </div>
          <button className="btn" onClick={() => save({ authorName: author.name, authorEmail: author.email })}>
            Save
          </button>
          <p className="text-xs text-slate-500">Empty: your GitHub login and its noreply address.</p>
        </div>
      )}
    </div>
  );
}

const NEW_SKILL = `---
name: my-skill
description: When to use this skill, in one or two lines (the model reads this to decide).
---
# My skill

Instructions for the model…
`;

/** The Skills tab: SKILL.md folders (like Claude skills) that AI model blocks can follow. */
export function SkillsPanel({ active, isAdmin }: { active: boolean; isAdmin: boolean }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [open, setOpen] = useState<OpenFile>();
  const [gh, setGh] = useState({ repo: '', path: '', ref: '' });
  const load = () => api<Skill[]>('/api/skills', { quiet: true }).then(setSkills).catch(() => {});
  useEffect(() => {
    if (active) load();
  }, [active]);
  // Unlock mode: locked skills come or go; while unlocked, new skills can be made locked straight away.
  const unlock = useUnlock();
  const [lockNew, setLockNew] = useState(false);
  const lockQ = unlock.unlocked && lockNew ? 'hidden=1' : '';
  // Only on a real flip (the unlock sync fires on every focus and once a minute): a locked skill's file closes when
  // it locks; anything else stays open with its unsaved text.
  useOnUnlockFlip((unlocked) => {
    if (!unlocked) setOpen((cur) => (cur?.skill.hidden ? undefined : cur));
    void load();
  });

  const [paste, setPaste] = useState<{ name: string; text: string }>();
  const report = (r: { skill: Skill; skills?: Skill[]; skipped: string[] }) => {
    const names = (r.skills ?? [r.skill]).map((s) => s.name);
    const left = r.skipped.length ? ` (left out, not text: ${r.skipped.slice(0, 8).join(', ')}${r.skipped.length > 8 ? ` +${r.skipped.length - 8}` : ''})` : '';
    toast(`Added ${names.length > 3 ? `${names.length} skills: ${names.slice(0, 3).join(', ')}…` : names.join(', ')}${left}`, 'ok');
    load();
  };
  const send = async (body: BodyInit, type: string, name = '') => {
    const q = [name && `name=${encodeURIComponent(name)}`, lockQ].filter(Boolean).join('&');
    const res = await fetch(`/api/skills/import${q ? `?${q}` : ''}`, { method: 'POST', headers: { 'content-type': type }, body });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return toast(data.error ?? `HTTP ${res.status}`);
    report(data);
  };
  /** One file goes as it is (an archive or one skill file); several files or a folder go as a list. */
  const importFiles = async (list: FileList | null) => {
    const files = [...(list ?? [])];
    if (!files.length) return;
    if (files.length === 1) return send(files[0], 'application/octet-stream', files[0].name);
    const b64 = async (f: File) => {
      const bytes = new Uint8Array(await f.arrayBuffer());
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const payload = await Promise.all(files.map(async (f) => ({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, data: await b64(f) })));
    return send(JSON.stringify({ files: payload }), 'application/json');
  };
  // ---- The editor: stays open (with its unsaved text) until Save, Cancel/Close, or opening another file ----
  const dirty = !!open && open.text !== open.saved;
  const discardOk = () => !dirty || confirm(`${open!.skill.name}/${open!.path} has unsaved changes. Throw them away?`);
  const openFile = async (skill: Skill, path: string) => {
    if (open?.skill.id === skill.id && open.path === path) return;
    if (!discardOk()) return;
    try {
      const r = await api<{ text: string }>(`/api/skills/${skill.id}/file?path=${encodeURIComponent(path)}`);
      setOpen({ skill, path, text: r.text, saved: r.text });
    } catch {}
  };
  const closeFile = () => discardOk() && setOpen(undefined);
  const [saving, setSaving] = useState(false);
  const saveFile = async () => {
    if (!open || saving || open.text === open.saved) return;
    const sent = open;
    setSaving(true);
    try {
      const skill = await api<Skill>(`/api/skills/${sent.skill.id}/file`, { method: 'PUT', body: { path: sent.path, text: sent.text } });
      // Text typed while saving stays (and stays marked unsaved).
      setOpen((cur) => (cur && cur.skill.id === sent.skill.id && cur.path === sent.path ? { ...cur, skill, saved: sent.text } : cur));
      toast('Saved', 'ok');
      load();
    } catch {
    } finally {
      setSaving(false);
    }
  };
  const addFile = async (s: Skill) => {
    const path = prompt('New file in this skill', 'reference.md')?.trim();
    if (!path) return;
    try {
      await api(`/api/skills/${s.id}/file`, { method: 'PUT', body: { path, text: '' } });
      load();
      await openFile(s, path);
    } catch {}
  };
  const deleteFile = async () => {
    if (!open || !confirm(`Delete ${open.skill.name}/${open.path}?`)) return;
    try {
      await api<Skill>(`/api/skills/${open.skill.id}/file?path=${encodeURIComponent(open.path)}`, { method: 'DELETE' });
      setOpen(undefined);
      load();
    } catch {}
  };
  // Ctrl+S (Cmd+S) saves while this tab shows an open file; leaving the page with unsaved text asks first.
  const saveRef = useRef(saveFile);
  saveRef.current = saveFile;
  const isOpen = !!open;
  useEffect(() => {
    if (!active || !isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, isOpen]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  return (
    <div className="space-y-4">
      <div className="card space-y-2">
        <h2 className="font-semibold">Skills</h2>
        <p className="text-sm text-slate-300">
          A skill is a folder with a <code>SKILL.md</code>: a name, a description of when to use it, then instructions. Upload skills from anywhere: Claude, Codex / ChatGPT, OpenCode / T3 Code,
          Cursor, Copilot, Gemini, a GPT's JSON, AGENTS.md, or plain markdown or text. A .zip, .skill or .tar.gz with many skills adds them all; a missing name or description is filled in. In an
          AI model block, pick skills under <b>Skills</b>, or let the model pick (Auto). Files in a skill are only read as text, never run.
        </p>
        <div className="flex flex-wrap gap-2">
          <label className="btn cursor-pointer">
            Upload files
            <input
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void importFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <label className="btn-ghost cursor-pointer">
            Upload a folder
            <input
              type="file"
              hidden
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              onChange={(e) => {
                void importFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <button className="btn-ghost" onClick={() => setPaste(paste ? undefined : { name: '', text: '' })}>
            Paste
          </button>
          {unlock.unlocked && (
            <label className="flex items-center gap-1.5 text-sm text-amber-300" title="Locked skills only show while unlock mode is on, and only hidden workflows use them">
              <input type="checkbox" checked={lockNew} onChange={(e) => setLockNew(e.target.checked)} /> 🔒 New skills are locked
            </label>
          )}
          <button className="btn-ghost" onClick={() => api(`/api/skills${lockQ ? `?${lockQ}` : ''}`, { body: { skillMd: NEW_SKILL } }).then(report, () => {})}>
            Write a new one
          </button>
        </div>
        {paste && (
          <div className="space-y-2">
            <input className="input max-w-xs py-1 text-sm" placeholder="Name (optional)" value={paste.name} onChange={(e) => setPaste({ ...paste, name: e.target.value })} />
            <textarea
              className="input min-h-40 font-mono text-xs"
              placeholder="Paste a SKILL.md, GPT instructions, a Cursor rule, JSON… anything"
              value={paste.text}
              onChange={(e) => setPaste({ ...paste, text: e.target.value })}
            />
            <button
              className="btn px-3 py-1 text-sm"
              disabled={!paste.text.trim()}
              onClick={() => api(`/api/skills/import${lockQ ? `?${lockQ}` : ''}`, { body: { text: paste.text, name: paste.name || undefined } }).then((r) => (report(r), setPaste(undefined)), () => {})}
            >
              Add skill
            </button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <input className="input max-w-xs py-1 text-sm" placeholder="GitHub owner/repo" value={gh.repo} onChange={(e) => setGh({ ...gh, repo: e.target.value })} />
          <input className="input max-w-xs py-1 text-sm" placeholder="folder (optional)" value={gh.path} onChange={(e) => setGh({ ...gh, path: e.target.value })} />
          <input className="input w-32 py-1 text-sm" placeholder="branch" value={gh.ref} onChange={(e) => setGh({ ...gh, ref: e.target.value })} />
          <button className="btn-ghost" disabled={!gh.repo} onClick={() => api(`/api/skills/import/github${lockQ ? `?${lockQ}` : ''}`, { body: gh }).then(report, () => {})}>
            Import from GitHub
          </button>
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,360px)_1fr]">
        <div className="space-y-2">
          {skills.length === 0 && <p className="text-sm text-slate-400">No skills yet.</p>}
          {skills.map((s) => (
            <div key={s.id} className="card space-y-1">
              <div className="flex items-center gap-2">
                <span className="font-medium">{s.name}</span>
                {s.hidden && <span className="rounded bg-amber-500/20 px-1.5 text-xs text-amber-300" title="Locked: only shown while unlocked, only hidden workflows use it">🔒 locked</span>}
                {s.shared && <span className="rounded bg-indigo-500/20 px-1.5 text-xs text-indigo-300">shared</span>}
                {!s.mine && s.owner && <span className="text-xs text-slate-500">by {s.owner}</span>}
                <span className="ml-auto text-xs text-slate-500">{(s.sizeBytes / 1024).toFixed(1)} KB</span>
              </div>
              <p className="text-xs text-slate-400">{s.description}</p>
              <div className="flex flex-wrap gap-x-2 text-xs">
                {s.files.map((f) => (
                  <button
                    key={f.path}
                    className={`font-mono hover:underline ${open?.skill.id === s.id && open.path === f.path ? 'text-white underline' : 'text-sky-400'}`}
                    onClick={() => void openFile(s, f.path)}
                  >
                    {f.path}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                {(s.mine || isAdmin) && (
                  <button
                    className="btn-ghost px-2 py-0.5 text-xs"
                    onClick={() => void addFile(s)}
                  >
                    Add file
                  </button>
                )}
                <a className="btn-ghost px-2 py-0.5 text-xs" href={`/api/skills/${s.id}/zip`}>
                  Export .zip
                </a>
                {s.mine && unlock.unlocked && (
                  <button className="btn-ghost px-2 py-0.5 text-xs text-amber-300" onClick={() => api(`/api/skills/${s.id}/hidden`, { method: 'PUT', body: { hidden: !s.hidden } }).then(load, () => {})}>
                    {s.hidden ? '🔓 Unlock' : '🔒 Lock'}
                  </button>
                )}
                {isAdmin && !s.hidden && (
                  <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => api(`/api/skills/${s.id}/shared`, { method: 'PUT', body: { shared: !s.shared } }).then(load, () => {})}>
                    {s.shared ? 'Stop sharing' : 'Share with everyone'}
                  </button>
                )}
                {(s.mine || isAdmin) && (
                  <button className="btn-ghost px-2 py-0.5 text-xs text-red-300" onClick={() =>
                      confirm(`Delete the skill ${s.name}${open?.skill.id === s.id && dirty ? ' (and the unsaved changes in it)' : ''}?`) &&
                      api(`/api/skills/${s.id}`, { method: 'DELETE' }).then(() => (setOpen((cur) => (cur?.skill.id === s.id ? undefined : cur)), load()), () => {})
                    }>
                    Delete
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="min-w-0">
          {open ? (
            <SkillEditor
              open={open}
              files={(skills.find((x) => x.id === open.skill.id) ?? open.skill).files}
              canEdit={open.skill.mine || isAdmin}
              saving={saving}
              onText={(text) => setOpen((cur) => cur && { ...cur, text })}
              onPick={(path) => void openFile(open.skill, path)}
              onSave={() => void saveFile()}
              onClose={closeFile}
              onAddFile={() => void addFile(open.skill)}
              onDeleteFile={() => void deleteFile()}
            />
          ) : (
            <p className="text-sm text-slate-400">Pick a file of a skill to read or edit it.</p>
          )}
        </div>
      </div>
    </div>
  );
}

type OpenFile = { skill: Skill; path: string; text: string; saved: string };

/**
 * One open skill file: the skill's files on the left, a big monospace editor, Save and Cancel. Purely controlled by
 * the Skills panel, so a re-render or a refreshed skill list never resets the text.
 */
function SkillEditor(p: {
  open: OpenFile;
  files: { path: string; size: number }[];
  canEdit: boolean;
  saving: boolean;
  onText: (text: string) => void;
  onPick: (path: string) => void;
  onSave: () => void;
  onClose: () => void;
  onAddFile: () => void;
  onDeleteFile: () => void;
}) {
  const { open } = p;
  const dirty = open.text !== open.saved;
  const lines = open.text.split('\n').length;
  return (
    <div className="card flex h-[calc(100vh-7rem)] min-h-[28rem] flex-col gap-2 p-3 lg:sticky lg:top-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate font-mono text-sm" title={`${open.skill.name}/${open.path}`}>
          <span className="text-slate-400">{open.skill.name}/</span>
          {open.path}
        </span>
        {dirty && (
          <span className="flex items-center gap-1 text-xs text-amber-300" title="Unsaved changes">
            <span className="inline-block h-2 w-2 rounded-full bg-amber-400" /> unsaved
          </span>
        )}
        {!p.canEdit && <span className="rounded bg-slate-500/20 px-1.5 text-xs text-slate-300">read only</span>}
        <span className="ml-auto" />
        {p.canEdit && open.path !== 'SKILL.md' && (
          <button className="btn-ghost px-2 py-0.5 text-xs text-red-300" onClick={p.onDeleteFile}>
            Delete file
          </button>
        )}
        <button className="btn-ghost px-3 py-1 text-sm" onClick={p.onClose} title={dirty ? 'Throw the changes away and close' : 'Close'}>
          {dirty ? 'Cancel' : 'Close'}
        </button>
        {p.canEdit && (
          <button className="btn px-3 py-1 text-sm" disabled={!dirty || p.saving} onClick={p.onSave} title="Save (Ctrl+S)">
            {p.saving ? 'Saving…' : 'Save'}
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 gap-2">
        {(p.files.length > 1 || p.canEdit) && (
          <nav className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-[#30363d] pr-2">
            {p.files.map((f) => (
              <button
                key={f.path}
                className={`truncate rounded px-2 py-1 text-left font-mono text-xs ${f.path === open.path ? 'bg-[#21262d] text-white' : 'text-slate-300 hover:bg-[#21262d]'}`}
                title={f.path}
                onClick={() => p.onPick(f.path)}
              >
                {f.path === open.path && dirty ? '● ' : ''}
                {f.path}
              </button>
            ))}
            {p.canEdit && (
              <button className="mt-1 rounded px-2 py-1 text-left text-xs text-sky-400 hover:bg-[#21262d]" onClick={p.onAddFile}>
                ＋ Add file
              </button>
            )}
          </nav>
        )}
        <textarea
          className="input h-full min-h-0 flex-1 resize-none font-mono text-xs leading-5"
          spellCheck={false}
          readOnly={!p.canEdit}
          value={open.text}
          onChange={(e) => p.onText(e.target.value)}
        />
      </div>
      <div className="flex gap-3 text-xs text-slate-500">
        <span>
          {lines} lines · {open.text.length} characters
        </span>
        {p.canEdit && <span className="ml-auto">Ctrl+S saves</span>}
      </div>
    </div>
  );
}
