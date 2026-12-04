import type { ChatAttachment } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

/** One option the user can attach, plus how to load the options for a kind (none = free text). */
type Option = { id: string; name: string };
interface KindDef {
  kind: ChatAttachment['kind'];
  label: string;
  glyph: string;
  load?: () => Promise<Option[]>;
}

const KINDS: KindDef[] = [
  { kind: 'model', label: 'Model', glyph: '◆', load: () => api<{ data: { id: string; name?: string; hivemind?: { kind?: string } }[] }>('/v1/models', { quiet: true }).then((r) => (r.data ?? []).filter((m) => m.hivemind?.kind === 'model').map((m) => ({ id: m.id, name: m.name || m.id }))) },
  { kind: 'workflow', label: 'Workflow', glyph: '⚙️', load: () => api<{ data: { id: string; name?: string; hivemind?: { kind?: string } }[] }>('/v1/models', { quiet: true }).then((r) => (r.data ?? []).filter((m) => m.hivemind?.kind !== 'model' && m.id !== 'auto').map((m) => ({ id: m.id, name: m.name || m.id }))) },
  { kind: 'project', label: 'Project', glyph: '📁', load: () => api<{ id: string; name: string }[]>('/api/projects', { quiet: true }).then((l) => l.map((p) => ({ id: p.id, name: p.name }))) },
  { kind: 'skill', label: 'Skill', glyph: '🧩', load: () => api<{ id: string; name: string }[]>('/api/skills', { quiet: true }).then((l) => l.map((s) => ({ id: s.id, name: s.name }))) },
  { kind: 'file', label: 'File', glyph: '📄', load: () => api<{ path: string }[]>('/api/files', { quiet: true }).then((l) => l.map((f) => ({ id: f.path, name: f.path }))) },
  { kind: 'memory', label: 'Memory key', glyph: '🧠' }, // free text: memory keys have no simple list endpoint yet
];

/** A "/"-style picker: choose a kind, then an item (loaded from its API, or typed for memory), and attach it. */
export function AttachMenu({ onPick, onClose }: { onPick: (a: ChatAttachment) => void; onClose: () => void }) {
  const [kind, setKind] = useState<KindDef | null>(null);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [search, setSearch] = useState('');
  const [free, setFree] = useState('');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [onClose]);

  const openKind = (k: KindDef) => {
    setKind(k);
    setOptions(null);
    setSearch('');
    setFree('');
    if (k.load) k.load().then(setOptions).catch(() => setOptions([]));
  };

  const shown = (options ?? []).filter((o) => o.name.toLowerCase().includes(search.toLowerCase()) || o.id.toLowerCase().includes(search.toLowerCase()));

  return (
    <div ref={box} className="absolute bottom-full z-40 mb-2 w-72 rounded-lg border border-[#30363d] bg-[#161b22] p-2 shadow-xl">
      {!kind ? (
        <div className="grid grid-cols-2 gap-1">
          {KINDS.map((k) => (
            <button key={k.kind} onClick={() => openKind(k)} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-slate-200 hover:bg-[#21262d]">
              <span>{k.glyph}</span> {k.label}
            </button>
          ))}
        </div>
      ) : (
        <div className="space-y-2">
          <button onClick={() => setKind(null)} className="text-xs text-slate-400 hover:text-slate-200">
            ‹ {kind.glyph} {kind.label}
          </button>
          {kind.load ? (
            <>
              <input autoFocus className="input w-full text-sm" placeholder={`Search ${kind.label.toLowerCase()}s…`} value={search} onChange={(e) => setSearch(e.target.value)} />
              <div className="max-h-52 space-y-0.5 overflow-auto">
                {options === null ? (
                  <div className="px-2 py-1 text-xs text-slate-500">Loading…</div>
                ) : shown.length === 0 ? (
                  <div className="px-2 py-1 text-xs text-slate-500">Nothing to attach.</div>
                ) : (
                  shown.map((o) => (
                    <button key={o.id} onClick={() => onPick({ kind: kind.kind, id: o.id, name: o.name })} className="block w-full truncate rounded px-2 py-1 text-left text-sm text-slate-200 hover:bg-[#21262d]" title={o.id}>
                      {o.name}
                    </button>
                  ))
                )}
              </div>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const v = free.trim();
                if (v) onPick({ kind: kind.kind, id: v, name: v });
              }}
              className="flex gap-1"
            >
              <input autoFocus className="input w-full text-sm" placeholder="Memory key…" value={free} onChange={(e) => setFree(e.target.value)} />
              <button className="btn px-3 text-sm" disabled={!free.trim()}>
                Add
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
