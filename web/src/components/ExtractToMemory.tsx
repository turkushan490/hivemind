import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

interface Candidate {
  id: string;
  kind: 'preference' | 'correction' | 'worked' | 'note';
  line: string;
  chat: string;
  by: 'code' | 'model';
}
interface Job {
  status: 'running' | 'done' | 'error';
  done: number;
  total: number;
  candidates: Candidate[];
  note?: string;
  error?: string;
}

const KIND_LABEL: Record<Candidate['kind'], string> = { preference: '⭐ Preference', correction: '✏️ Correction', worked: '✅ Worked', note: '📌 Note' };

/**
 * R49: Memory → Archived chats → "Extract to memory". Reads the archived chats in the background (code + a free model),
 * shows what it found with ticks (all ticked; untick what is wrong), and saves only the ticked lines to the chat memory
 * of the same space. `ids` = only these chats (the per-chat Extract); `run` changes to start a new run.
 */
export function ExtractToMemory({ space, ids, run, onClose }: { space: 'locked' | 'unlocked'; ids?: string[]; run: number; onClose: () => void }) {
  const [job, setJob] = useState<Job | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let stop = false;
    setJob(null);
    setOff(new Set());
    const poll = async () => {
      const r = await api<{ job: Job | null }>(`/api/chat-memory/extract?space=${space}`, { quiet: true }).catch(() => null);
      if (stop) return;
      if (r?.job) setJob(r.job);
      if (r?.job?.status === 'running') timer.current = window.setTimeout(() => void poll(), 1500);
    };
    void api<{ job: Job }>('/api/chat-memory/extract', { body: { space, ...(ids?.length && { ids }) } })
      .then((r) => {
        if (stop) return;
        setJob(r.job);
        if (r.job.status === 'running') timer.current = window.setTimeout(() => void poll(), 1000);
      })
      .catch(() => onClose());
    return () => {
      stop = true;
      window.clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, space]);

  const toggle = (id: string) =>
    setOff((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const picked = job?.candidates.filter((c) => !off.has(c.id)) ?? [];
  const save = async () => {
    setSaving(true);
    const r = await api<{ added: number }>('/api/chat-memory/extract/save', { body: { space, items: picked.map((c) => ({ kind: c.kind, line: c.line })) } }).catch(() => null);
    setSaving(false);
    if (!r) return;
    toast(`${r.added} fact${r.added === 1 ? '' : 's'} added to the chat memory`, 'ok');
    onClose();
  };

  return (
    <div className="space-y-2 rounded border border-sky-800/60 bg-[#0d1726] p-3" data-testid="extract-to-memory">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">🧠 Extract to memory{ids?.length ? ' — this chat' : ''}</h4>
        <span className="text-xs text-slate-400">{space === 'unlocked' ? 'into the unlocked chat memory' : 'into the chat memory'}</span>
        <button className="btn-ghost ml-auto text-xs" onClick={onClose}>Close</button>
      </div>
      {!job ? (
        <p className="text-sm text-slate-400">Starting…</p>
      ) : job.status === 'running' ? (
        <div className="space-y-1">
          <p className="text-sm text-slate-300">
            Reading archived chats… {job.done} / {job.total}
          </p>
          <div className="h-1.5 w-full overflow-hidden rounded bg-[#21262d]">
            <div className="h-full bg-sky-500 transition-all" style={{ width: `${job.total ? Math.round((job.done / job.total) * 100) : 0}%` }} />
          </div>
          <p className="text-xs text-slate-500">This runs in the background; chats are never held up. You can leave this page.</p>
        </div>
      ) : job.status === 'error' ? (
        <p className="text-sm text-red-300">It stopped: {job.error}</p>
      ) : job.candidates.length === 0 ? (
        <p className="text-sm text-slate-400">Nothing new found in {job.total} chat{job.total === 1 ? '' : 's'}: what is worth keeping is in the chat memory already.</p>
      ) : (
        <>
          <p className="text-xs text-slate-400">
            Found {job.candidates.length} new fact{job.candidates.length === 1 ? '' : 's'} in {job.total} chat{job.total === 1 ? '' : 's'}. Untick what is wrong, then save.
            {job.note ? ` ${job.note}` : ''}
          </p>
          <ul className="max-h-[50vh] space-y-1 overflow-y-auto">
            {job.candidates.map((c) => (
              <li key={c.id}>
                <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 text-sm hover:bg-[#161b22]">
                  <input type="checkbox" className="mt-1 shrink-0" checked={!off.has(c.id)} onChange={() => toggle(c.id)} />
                  <span className="min-w-0 flex-1 break-words">
                    <span className="mr-1 text-xs text-slate-400">{KIND_LABEL[c.kind]}</span>
                    {c.line}
                    <span className="block truncate text-xs text-slate-500">
                      from “{c.chat}”{c.by === 'model' ? ' · found by the model' : ''}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button className="btn text-sm" disabled={saving || !picked.length} onClick={() => void save()}>
              {saving ? 'Saving…' : `Save ${picked.length} to memory`}
            </button>
            <button className="btn-ghost text-xs" onClick={() => setOff(new Set())}>Tick all</button>
            <button className="btn-ghost text-xs" onClick={() => setOff(new Set(job.candidates.map((c) => c.id)))}>Untick all</button>
          </div>
        </>
      )}
    </div>
  );
}
