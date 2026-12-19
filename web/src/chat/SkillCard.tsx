import type { SkillDraftView } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { SKILLS_LINK } from './skillSave';

/**
 * R127: a skill the chat made or changed, as a card with Save. Until Save nothing changed in the Skills tab. `own` is
 * false on a shared chat page: there only the name is shown.
 */
export function SkillCard({ id, name, isNew, own }: { id: string; name: string; isNew: boolean; own?: boolean }) {
  const [d, setD] = useState<SkillDraftView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [clash, setClash] = useState(false);
  const [open, setOpen] = useState(!isNew);
  const url = `/api/chat/skill-drafts/${encodeURIComponent(id)}`;
  useEffect(() => {
    if (own) api<SkillDraftView>(url, { quiet: true }).then(setD, (e: Error) => setError(e.message));
  }, [own, url]);
  const save = (force: boolean) => {
    setBusy(true);
    setError('');
    api<SkillDraftView>(`${url}/save`, { method: 'POST', body: { force }, quiet: true })
      .then(setD)
      .catch((e: Error) => {
        setError(e.message);
        setClash(/was changed after this draft/.test(e.message));
      })
      .finally(() => setBusy(false));
  };
  const added = d?.files.reduce((n, f) => n + f.added, 0) ?? 0;
  const removed = d?.files.reduce((n, f) => n + f.removed, 0) ?? 0;
  return (
    <div className="rounded-lg border border-indigo-500/50 bg-[#0d1117] text-sm" data-testid="skill-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
        <div className="min-w-[10rem] flex-1">
          <div className="break-words text-slate-100">
            🧩 <b>{name}</b> <span className="text-xs text-slate-400">{isNew ? 'new skill' : 'changed skill'}</span>
            {d?.locked && <span className="text-xs text-slate-400"> · 🔒 locked</span>}
          </div>
          {d?.description && <div className="mt-0.5 text-xs text-slate-400">{d.description}</div>}
        </div>
        {d?.status === 'saved' && (
          <a href={SKILLS_LINK} className="shrink-0 text-sm text-emerald-300 hover:underline">
            ✓ Saved — open Skills
          </a>
        )}
        {d?.status === 'replaced' && <span className="shrink-0 text-xs text-slate-500">A newer version is further down</span>}
        {d?.status === 'open' && (
          <button className="btn shrink-0" disabled={busy} onClick={() => save(clash)}>
            {busy ? 'Saving…' : clash ? 'Save anyway' : isNew ? 'Save skill' : 'Save changes'}
          </button>
        )}
      </div>
      {error && <div className="px-3 pb-2 text-xs text-amber-300">{error}</div>}
      {d && (
        <div className="border-t border-[#30363d]">
          <button className="w-full px-3 py-1.5 text-left text-xs text-slate-400 hover:text-slate-200" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? '▾' : '▸'} {isNew ? 'Show the skill' : 'What changes'} {!isNew && <span className="text-emerald-300">+{added}</span>} {!isNew && removed > 0 && <span className="text-red-300">−{removed}</span>}
          </button>
          {open &&
            d.files.map((f) => (
              <div key={f.path} className="px-3 pb-3">
                {(d.files.length > 1 || f.path !== 'SKILL.md') && <div className="mb-1 text-xs text-slate-400">{f.path}</div>}
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[#30363d] bg-[#161b22] p-2 text-xs text-slate-300">
                  {f.isNew || f.diff === undefined
                    ? f.text
                    : f.diff.split('\n').map((l, i) => (
                        <div key={i} className={l.startsWith('+ ') ? 'bg-emerald-950/60 text-emerald-200' : l.startsWith('- ') ? 'bg-red-950/60 text-red-200' : ''}>
                          {l || ' '}
                        </div>
                      ))}
                </pre>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
