import type { ModelInfo, ModelRef, ProviderInfo } from '@hivemind/shared';
import { useMemo, useState, type ReactNode } from 'react';
import { useStored } from '../stored';
import {
  FILTERS,
  filterAndGroup,
  filterCounts,
  fromModelInfo,
  fromV1Items,
  tagKey,
  tagsOf,
  type ModelPickerItem,
  type PickerEntry,
  type PickerFilter,
  type PickerGroup,
  type PickerQuery,
} from './modelPickerLogic';
import { useModelTags } from './modelTags';

/**
 * The one model picker of HiveMind: canvas blocks, Settings (Builder, Chat levels, Pictures...) and the Chat page.
 * Models grouped by provider (local Ollama CPU / GPU, Colibri, OpenCode, Claude, other cloud) in collapsible groups
 * with counts, filter chips (Local, Uncensored, Colibri only, Online paid, Online free), tags per model (automatic
 * ones plus the user's own from Settings → Models) and a fuzzy search over name, provider, tags and parameter size.
 *
 * Feed it either `models` + `providers` (GET /api/models, GET /api/providers) or `items` (GET /v1/models, which
 * also lists agents). Get the choice as a ModelRef (`onChange`) or as an id string (`onChangeId`: "providerId/model",
 * or the canvas id for an agent).
 */
export interface ModelPickerProps {
  models?: ModelInfo[];
  providers?: ProviderInfo[];
  items?: ModelPickerItem[];
  /** Image blocks list only image models, decision blocks only decision models; default text models ("any": all). */
  kind?: PickerQuery['kind'];
  /** The chosen model: a ModelRef, or an id string ("providerId/model" or an agent id). */
  value?: ModelRef | string;
  onChange?: (m: ModelRef) => void;
  onChangeId?: (id: string) => void;
  /** localStorage key prefix for the chips and folded groups, so a picker can keep its own. */
  storeKey?: string;
  placeholder?: string;
  /** Start with the list open (default: open when nothing is chosen yet). */
  defaultOpen?: boolean;
  /** Nothing chosen is fine (e.g. "automatic"): no red "pick a model" warning. */
  optional?: boolean;
}

export type { ModelPickerItem, PickerEntry, PickerFilter } from './modelPickerLogic';

/** Picker entries from either data source, with the user's tags. */
export function useModelEntries(models?: ModelInfo[], providers?: ProviderInfo[], items?: ModelPickerItem[]): PickerEntry[] {
  const tags = useModelTags();
  return useMemo(
    () => [...(models ? fromModelInfo(models, providers ?? [], tags) : []), ...(items ? fromV1Items(items, tags) : [])],
    [models, providers, items, tags],
  );
}

const idOf = (v: ModelRef | string | undefined) => (v === undefined ? undefined : typeof v === 'string' ? v : v.model ? tagKey(v.providerId, v.model) : undefined);
export const bytes = (b?: number) => (b && b > 50e6 ? (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`) : '');

const TAG_STYLE: Record<string, string> = {
  uncensored: 'bg-rose-900/50 text-rose-200',
  censored: 'bg-slate-800 text-slate-400',
  fast: 'bg-sky-900/50 text-sky-200',
  small: 'bg-teal-900/50 text-teal-200',
  hivemind: 'bg-amber-900/50 text-amber-200',
  hivebot: 'bg-violet-900/50 text-violet-200',
};
export const tagStyle = (t: string) => TAG_STYLE[t.toLowerCase()] ?? 'bg-indigo-950 text-indigo-200';

/** Small chips: the model's tags (automatic, then the user's), free, its size. */
export function EntryChips({ e, showSize = true }: { e: PickerEntry; showSize?: boolean }) {
  const tags = tagsOf(e);
  const size = bytes(e.ramBytes ?? e.sizeBytes);
  return (
    <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
      {tags.map((t) => (
        <span key={t} className={`rounded px-1 text-[10px] whitespace-nowrap ${tagStyle(t)}`}>
          {t}
        </span>
      ))}
      {!e.agent && e.free && <span className="rounded bg-emerald-900/50 px-1 text-[10px] text-emerald-300">free</span>}
      {e.params && <span className="rounded bg-[#21262d] px-1 text-[10px] text-slate-400">{e.params}</span>}
      {showSize && size && (
        <span className="rounded bg-[#21262d] px-1 text-[10px] text-slate-400" title={e.loaded ? 'Loaded in memory now' : 'On disk'}>
          {size}
        </span>
      )}
    </span>
  );
}

export interface ModelListProps {
  entries: PickerEntry[];
  kind?: PickerQuery['kind'];
  selectedId?: string;
  onPick?: (e: PickerEntry) => void;
  storeKey?: string;
  /** Extra content under a row (Settings → Models puts the tag editor there). */
  renderExtra?: (e: PickerEntry) => ReactNode;
  autoFocus?: boolean;
  /** Tailwind max-height class for the scrolling list. */
  maxHeight?: string;
}

/** Search box, filter chips and the grouped list: the body of the picker, also used by Settings → Models. */
export function ModelList({ entries, kind = 'text', selectedId, onPick, storeKey = 'modelpicker', renderExtra, autoFocus, maxHeight = 'max-h-72' }: ModelListProps) {
  const [q, setQ] = useState('');
  const [filters, setFilters] = useStored<PickerFilter[]>(`${storeKey}.filters`, []);
  const [folded, setFolded] = useStored<PickerGroup[]>(`${storeKey}.folded`, []);
  const groups = useMemo(() => filterAndGroup(entries, { query: q, filters, kind }), [entries, q, filters, kind]);
  const counts = useMemo(() => filterCounts(entries, kind), [entries, kind]);
  const searching = q.trim().length > 0;
  const toggle = (f: PickerFilter) => setFilters((fs) => (fs.includes(f) ? fs.filter((x) => x !== f) : [...fs, f]));
  const fold = (g: PickerGroup) => setFolded((fs) => (fs.includes(g) ? fs.filter((x) => x !== g) : [...fs, g]));
  const total = groups.reduce((n, g) => n + g.entries.length, 0);

  return (
    <div className="space-y-2">
      <input
        className="input py-1"
        autoFocus={autoFocus}
        placeholder='Search: "35b", "qwen coder", "uncensored gemma"…'
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && onPick && groups[0]?.entries[0]) {
            e.preventDefault();
            onPick(groups[0].entries[0]);
          }
        }}
      />
      <div className="flex flex-wrap items-center gap-1">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => toggle(f.id)}
            className={`rounded-full border px-2 py-0.5 text-xs ${filters.includes(f.id) ? 'border-indigo-500 bg-indigo-500/20 text-indigo-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'}`}
          >
            {f.label} <span className="text-slate-500">{counts[f.id]}</span>
          </button>
        ))}
        {filters.length > 0 && (
          <button type="button" className="px-1 text-xs text-slate-500 hover:text-slate-300" onClick={() => setFilters([])}>
            clear
          </button>
        )}
        <span className="ml-auto text-[11px] text-slate-500">{total} shown</span>
      </div>
      <div className={`${maxHeight} space-y-1 overflow-y-auto pr-1`}>
        {groups.length === 0 && <p className="text-xs text-slate-500">Nothing matches. Clear the search or the chips, or connect providers in Settings.</p>}
        {groups.map((g) => {
          const closed = !searching && folded.includes(g.group);
          return (
            <div key={g.group}>
              <button
                type="button"
                className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] font-semibold tracking-wide text-slate-500 uppercase hover:text-slate-300"
                onClick={() => fold(g.group)}
                aria-expanded={!closed}
              >
                <span className="w-3">{closed ? '▸' : '▾'}</span>
                {g.label}
                <span className="font-normal text-slate-600 normal-case">{g.entries.length}</span>
              </button>
              {!closed &&
                g.entries.map((e) => {
                  const selected = e.id === selectedId;
                  const row = (
                    <>
                      <span className="line-clamp-2 min-w-0 flex-1 basis-52 break-all" title={`${e.model} · ${e.providerName}`}>
                        {e.name}
                        {g.group !== 'agents' && <span className="ml-1.5 text-[11px] text-slate-500">{e.providerName}</span>}
                      </span>
                      <EntryChips e={e} />
                    </>
                  );
                  return (
                    <div key={e.id}>
                      {onPick ? (
                        <button
                          type="button"
                          className={`flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded px-1.5 py-1 text-left text-sm ${selected ? 'bg-indigo-500/20 text-indigo-100' : 'hover:bg-[#21262d]'}`}
                          onClick={() => onPick(e)}
                        >
                          {row}
                        </button>
                      ) : (
                        <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded px-1.5 py-1 text-sm">{row}</div>
                      )}
                      {renderExtra?.(e)}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ModelPicker(props: ModelPickerProps) {
  const entries = useModelEntries(props.models, props.providers, props.items);
  const selectedId = idOf(props.value);
  const [open, setOpen] = useState(props.defaultOpen ?? !selectedId);
  const current = selectedId ? entries.find((e) => e.id === selectedId) : undefined;
  const fallbackName = typeof props.value === 'string' ? props.value : props.value?.model;
  const ref = typeof props.value === 'object' ? props.value : undefined;
  const fallbackProvider = ref ? (props.providers?.find((p) => p.id === ref.providerId)?.name ?? ref.providerId) : '';

  const pick = (e: PickerEntry) => {
    if (!e.agent) props.onChange?.({ providerId: e.providerId, model: e.model });
    props.onChangeId?.(e.id);
    setOpen(false);
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        className={`w-full rounded-md border px-3 py-2 text-left text-sm ${selectedId || props.optional ? 'border-[#30363d] bg-[#0d1117]' : 'border-red-700 bg-red-950/30'}`}
        onClick={() => setOpen((o) => !o)}
      >
        {selectedId ? (
          // P17: the whole name on up to 2 lines (similar models only differ at the end), the tags under it.
          <div className="min-w-0">
            <div className="line-clamp-2 break-all font-medium">{current?.name ?? fallbackName}</div>
            <div className="text-xs text-slate-500">
              {current ? (current.agent ? 'Agent (workflow)' : current.providerName) : fallbackProvider}
              {!current && ' · not available right now'}
            </div>
            {current && (
              <div className="mt-1 [&>span]:justify-start">
                <EntryChips e={current} />
              </div>
            )}
          </div>
        ) : (
          <span className={props.optional ? 'text-slate-400' : 'text-red-300'}>{props.placeholder ?? 'Pick a model'}</span>
        )}
      </button>
      {open && (
        <div className="rounded-md border border-[#30363d] bg-[#0d1117] p-2">
          <ModelList entries={entries} kind={props.kind ?? 'text'} selectedId={selectedId} onPick={pick} storeKey={props.storeKey} autoFocus />
        </div>
      )}
    </div>
  );
}
