import { useEffect, useState } from 'react';
import { api } from '../api';

interface Fact {
  file: string;
  space: 'locked' | 'unlocked';
  name: string;
  description: string;
  body: string;
  at: string;
}

/**
 * Memory → Chat memory: what the chat remembers about you (one fact per file), apart from the characters' memory.
 * Locked facts are seen by every chat; unlocked facts only by unlocked chats, and only shown here in unlock mode.
 */
export function ChatMemoryPanel({ unlocked, onBack, space: fixed, focus }: { unlocked: boolean; onBack?: () => void; space?: 'locked' | 'unlocked'; focus?: string }) {
  const [own, setSpace] = useState<'locked' | 'unlocked'>('locked');
  const space = fixed ?? own;
  const [facts, setFacts] = useState<Fact[]>([]);
  const [edit, setEdit] = useState<{ file?: string; name: string; description: string; body: string } | undefined>();
  const [error, setError] = useState('');
  const shown = unlocked ? space : 'locked';

  const load = () =>
    api<{ facts: Fact[] }>(`/api/chat-memory?space=${shown}`)
      .then((r) => setFacts(r.facts))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const save = async () => {
    if (!edit) return;
    try {
      await api('/api/chat-memory', { method: 'POST', body: { space: shown, ...edit } });
      setEdit(undefined);
      setError('');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const forget = async (f: Fact) => {
    try {
      await api(`/api/chat-memory/${f.space}/${encodeURIComponent(f.file)}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className={onBack ? 'mx-auto max-w-4xl space-y-3' : 'space-y-3'}>
      <div className="flex flex-wrap items-center gap-2">
        {onBack && <button className="btn-ghost text-sm" onClick={onBack}>← Characters’ memory</button>}
        <h2 className="text-lg font-semibold">💬 Chat memory</h2>
        <span className="text-sm text-slate-400">What the chat remembers about you. It saves these itself and reads them at the start of every chat; tidied every night.</span>
        {unlocked && !fixed && (
          <label className={`ml-auto flex items-center gap-1.5 rounded px-2 py-0.5 text-sm ${space === 'unlocked' ? 'bg-rose-500/20 text-rose-200' : 'text-slate-300'}`}>
            <input type="checkbox" checked={space === 'unlocked'} onChange={(e) => setSpace(e.target.checked ? 'unlocked' : 'locked')} /> 🔓 Unlocked chats’ memory
          </label>
        )}
        <button className="btn-ghost text-sm" onClick={() => setEdit({ name: '', description: '', body: '' })}>New fact</button>
      </div>
      <p className="text-xs text-slate-500">
        {shown === 'unlocked' ? 'Only unlocked chats see these (they also see the locked ones).' : 'Every chat sees these. Unlocked chats also see their own unlocked memories.'}
      </p>
      {error && <div className="rounded bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</div>}
      {edit && (
        <div className="space-y-2 rounded border border-[#30363d] p-3">
          <input className="input w-full" placeholder="Name, e.g. User name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <input className="input w-full" placeholder="One line: what it is for" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
          <textarea className="input h-28 w-full font-mono text-sm" placeholder="The fact" value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} />
          <div className="flex gap-2">
            <button className="btn" disabled={!edit.name.trim() || !edit.body.trim()} onClick={() => void save()}>Save</button>
            <button className="btn-ghost" onClick={() => setEdit(undefined)}>Cancel</button>
          </div>
        </div>
      )}
      {!facts.length && !edit && <div className="text-sm text-slate-500">Nothing saved yet.</div>}
      <ul className="space-y-2">
        {facts.map((f) => (
          <li key={f.file} ref={f.file === focus ? (el) => el?.scrollIntoView({ block: 'center' }) : undefined} className={`rounded border p-3 ${f.file === focus ? 'border-sky-500/70 bg-sky-950/20' : 'border-[#30363d]'}`}>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{f.name}</div>
                {f.description && <div className="text-xs text-slate-400">{f.description}</div>}
                <div className="mt-1 whitespace-pre-wrap text-sm text-slate-300">{f.body}</div>
                <div className="mt-1 text-xs text-slate-500">{f.file} · {new Date(f.at).toLocaleString()}</div>
              </div>
              <button className="btn-ghost text-xs" onClick={() => setEdit({ file: f.file, name: f.name, description: f.description, body: f.body })}>Edit</button>
              <button className="btn-ghost text-xs text-red-300" onClick={() => void forget(f)}>Forget</button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
