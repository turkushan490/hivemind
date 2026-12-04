import { useMemo, useState } from 'react';
import { useStored } from '../stored';

/**
 * Chat F: a reusable model picker for the Use/Chat area. It takes the entries GET /v1/models returns — canvases
 * (agents) and single models alike — and shows them grouped by provider, with filter chips (Local / Online free /
 * Online paid / Uncensored / Colibri / per-provider), small labels, and the REAL RAM each model takes (the loaded
 * in-memory footprint from the server, or its on-disk size when it isn't loaded). Drop-in: pass items, value, onChange.
 */

/** One /v1/models entry. A canvas (agent) has no `hivemind.kind`; a single model has `hivemind.kind === 'model'`. */
export interface ModelPickerItem {
  id: string;
  name?: string;
  slug?: string;
  description?: string;
  owned_by?: string;
  hivemind?: {
    kind?: string;
    provider?: string;
    providerKind?: string;
    local?: boolean;
    free?: boolean;
    paid?: boolean;
    uncensored?: boolean;
    colibri?: boolean;
    /** Real RAM: the loaded footprint when in memory, else the on-disk file size (bytes). */
    ramBytes?: number;
    vramBytes?: number;
    sizeBytes?: number;
    loaded?: boolean;
  };
}

type Filter = 'all' | 'local' | 'free' | 'paid' | 'uncensored' | 'colibri' | `p:${string}`;

const isModel = (m: ModelPickerItem) => m.hivemind?.kind === 'model';
const ram = (b?: number) => (b && b > 0 ? (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`) : '');
const providerName = (m: ModelPickerItem) => m.owned_by ?? m.hivemind?.provider ?? 'Models';

/** Does a model match the chosen filter chip? */
function matchesFilter(m: ModelPickerItem, filter: Filter): boolean {
  const h = m.hivemind ?? {};
  switch (filter) {
    case 'all':
      return true;
    case 'local':
      return !!h.local;
    case 'free':
      return !h.local && !!h.free; // online & free
    case 'paid':
      return !!h.paid;
    case 'uncensored':
      return !!h.uncensored;
    case 'colibri':
      return !!h.colibri;
    default:
      return h.provider === filter.slice(2); // per-provider chip "p:<id>"
  }
}

/** Small coloured labels for a model row. */
function Labels({ m }: { m: ModelPickerItem }) {
  const h = m.hivemind ?? {};
  return (
    <span className="flex shrink-0 items-center gap-1">
      {h.colibri ? (
        <span className="rounded bg-fuchsia-900/50 px-1 text-[10px] text-fuchsia-200">Colibri</span>
      ) : h.local ? (
        <span className="rounded bg-sky-900/50 px-1 text-[10px] text-sky-200">local</span>
      ) : null}
      {h.uncensored && <span className="rounded bg-rose-900/50 px-1 text-[10px] text-rose-200">uncensored</span>}
      {h.free ? (
        <span className="rounded bg-emerald-900/50 px-1 text-[10px] text-emerald-300">free</span>
      ) : h.paid ? (
        <span className="rounded bg-amber-900/50 px-1 text-[10px] text-amber-200">paid</span>
      ) : null}
      {ram(h.ramBytes) && (
        <span className="rounded bg-[#30363d] px-1 text-[10px] text-slate-300" title={h.loaded ? 'Loaded in memory now' : 'On disk (not loaded)'}>
          {ram(h.ramBytes)}
          {h.loaded ? '' : ' disk'}
        </span>
      )}
    </span>
  );
}

export function ModelPicker({
  items,
  value,
  onChange,
  storeKey = 'modelpicker.filter',
}: {
  items: ModelPickerItem[];
  value: string;
  onChange: (id: string) => void;
  /** localStorage key for the chosen filter chip, so different pickers can keep their own. */
  storeKey?: string;
}) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useStored<Filter>(storeKey, 'all');
  const [open, setOpen] = useState(false);

  const agents = useMemo(() => items.filter((m) => !isModel(m)), [items]);
  const models = useMemo(() => items.filter(isModel), [items]);

  // The provider chips, in first-seen order, each with its model count.
  const providers = useMemo(() => {
    const seen = new Map<string, string>();
    for (const m of models) {
      const id = m.hivemind?.provider;
      if (id && !seen.has(id)) seen.set(id, providerName(m));
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name, n: models.filter((m) => m.hivemind?.provider === id).length }));
  }, [models]);

  // Attribute chips (only the non-empty ones show).
  const chips = useMemo(() => {
    const defs: { id: Filter; label: string }[] = [
      { id: 'all', label: 'All' },
      { id: 'local', label: 'Local' },
      { id: 'free', label: 'Online free' },
      { id: 'paid', label: 'Online paid' },
      { id: 'uncensored', label: 'Uncensored' },
      { id: 'colibri', label: 'Colibri' },
    ];
    return defs
      .map((c) => ({ ...c, n: c.id === 'all' ? items.length : models.filter((m) => matchesFilter(m, c.id)).length }))
      .filter((c) => c.id === 'all' || c.n > 0);
  }, [items, models]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matchText = (m: ModelPickerItem) => words.every((w) => `${m.name ?? ''} ${m.id}`.toLowerCase().includes(w));

  // Agents only show under "All"; otherwise the chip is a model filter.
  const showAgents = filter === 'all';
  const shownAgents = useMemo(() => (showAgents ? agents.filter(matchText) : []), [agents, showAgents, q]);
  const grouped = useMemo(() => {
    const list = models.filter((m) => matchesFilter(m, filter) && matchText(m));
    const byProv = new Map<string, ModelPickerItem[]>();
    for (const m of list) {
      const id = m.hivemind?.provider ?? '?';
      byProv.set(id, [...(byProv.get(id) ?? []), m]);
    }
    return [...byProv.entries()].map(([id, ms]) => ({ id, name: providerName(ms[0]), models: ms }));
  }, [models, filter, q]);

  const current = items.find((m) => m.id === value);
  const empty = shownAgents.length === 0 && grouped.length === 0;

  const choose = (id: string) => {
    onChange(id);
    setOpen(false);
  };

  const Row = ({ m }: { m: ModelPickerItem }) => {
    const selected = m.id === value;
    return (
      <button
        key={m.id}
        className={`flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-sm ${selected ? 'bg-indigo-500/20 text-indigo-100' : 'hover:bg-[#21262d]'}`}
        onClick={() => choose(m.id)}
      >
        <span className="min-w-0 flex-1 truncate" title={m.id}>
          {m.name || m.id}
        </span>
        <Labels m={m} />
      </button>
    );
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        className={`w-full rounded-md border px-3 py-2 text-left text-sm ${current ? 'border-[#30363d] bg-[#0d1117]' : 'border-red-700 bg-red-950/30'}`}
        onClick={() => setOpen((o) => !o)}
      >
        {current ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{current.name || current.id}</div>
              <div className="text-xs text-slate-500">{isModel(current) ? providerName(current) : 'Agent (workflow)'}</div>
            </div>
            <Labels m={current} />
          </div>
        ) : (
          <span className="text-red-300">Pick an agent or model</span>
        )}
      </button>

      {open && (
        <div className="space-y-2 rounded-md border border-[#30363d] bg-[#0d1117] p-2">
          <input className="input py-1" autoFocus placeholder="Search agents and models…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="flex flex-wrap gap-1">
            {chips.map((c) => (
              <button
                key={c.id}
                onClick={() => setFilter(c.id)}
                className={`rounded-full border px-2 py-0.5 text-xs ${filter === c.id ? 'border-indigo-500 bg-indigo-500/20 text-indigo-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'}`}
              >
                {c.label} <span className="text-slate-500">{c.n}</span>
              </button>
            ))}
            {providers.length > 1 &&
              providers.map((p) => (
                <button
                  key={p.id}
                  onClick={() => setFilter(`p:${p.id}`)}
                  className={`rounded-full border px-2 py-0.5 text-xs ${filter === `p:${p.id}` ? 'border-indigo-500 bg-indigo-500/20 text-indigo-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'}`}
                >
                  {p.name} <span className="text-slate-500">{p.n}</span>
                </button>
              ))}
          </div>

          <div className="max-h-72 space-y-2 overflow-y-auto">
            {empty && <p className="text-xs text-slate-500">Nothing matches. Clear the filter or connect more providers in Settings.</p>}
            {shownAgents.length > 0 && (
              <div>
                <div className="px-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">Agents (workflows)</div>
                {shownAgents.map((m) => (
                  <Row key={m.id} m={m} />
                ))}
              </div>
            )}
            {grouped.map((g) => (
              <div key={g.id}>
                <div className="px-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">{g.name}</div>
                {g.models.map((m) => (
                  <Row key={m.id} m={m} />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
