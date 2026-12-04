import type { ModelInfo, ProviderInfo } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { ModelList, tagStyle, useModelEntries } from '../components/ModelPicker';
import { withTag, withoutTag, type PickerEntry } from '../components/modelPickerLogic';
import { saveModelTags } from '../components/modelTags';

/** Quick picks for the add-tag box. */
const SUGGESTED = ['uncensored', 'censored', 'fast', 'small', 'HiveMind', 'HiveBot', 'coding', 'vision'];

/**
 * Settings → Models → Tags: every model in the same grouped, filtered, searchable list as the pickers, with its
 * automatic tags (grey, can't be removed) and the user's own tags (× removes, + adds). They show in every picker.
 */
export function ModelTagsPanel({ active, canEdit }: { active: boolean; canEdit: boolean }) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [editing, setEditing] = useState('');
  useEffect(() => {
    if (!active) return;
    api<{ models: ModelInfo[] }>('/api/models', { quiet: true }).then((r) => setModels(r.models), () => {});
    api<ProviderInfo[]>('/api/providers', { quiet: true }).then(setProviders, () => {});
  }, [active]);
  const entries = useModelEntries(models, providers);

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="font-semibold">All models and their tags</h2>
        <span className="text-xs text-slate-400">
          Tags show in every model picker and can be searched. Grey ones HiveMind sets by itself; click a model to add your own.
        </span>
      </div>
      <ModelList
        entries={entries}
        kind="any"
        storeKey="settings.modeltags"
        maxHeight="max-h-[32rem]"
        onPick={canEdit ? (e) => setEditing((id) => (id === e.id ? '' : e.id)) : undefined}
        selectedId={editing}
        renderExtra={(e) => (editing === e.id ? <TagEditor e={e} /> : null)}
      />
    </div>
  );
}

function TagEditor({ e }: { e: PickerEntry }) {
  const [text, setText] = useState('');
  const save = async (tags: string[]) => {
    try {
      await saveModelTags(e.providerId, e.model, tags);
    } catch {}
  };
  return (
    <div className="mx-1.5 mb-2 space-y-2 rounded-md border border-[#30363d] bg-[#161b22] p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-slate-500">Automatic:</span>
        {e.autoTags.length === 0 && <span className="text-slate-600">none</span>}
        {e.autoTags.map((t) => (
          <span key={t} className="rounded bg-[#21262d] px-1.5 text-slate-400">
            {t}
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-slate-500">Yours:</span>
        {e.userTags.length === 0 && <span className="text-slate-600">none yet</span>}
        {e.userTags.map((t) => (
          <span key={t} className={`flex items-center gap-1 rounded px-1.5 ${tagStyle(t)}`}>
            {t}
            <button type="button" aria-label={`Remove tag ${t}`} className="opacity-70 hover:opacity-100" onClick={() => void save(withoutTag(e.userTags, t))}>
              ×
            </button>
          </span>
        ))}
      </div>
      <form
        className="flex flex-wrap items-center gap-1"
        onSubmit={(ev) => {
          ev.preventDefault();
          const next = withTag(e.userTags, text);
          setText('');
          if (next !== e.userTags) void save(next);
        }}
      >
        <input className="input w-40 py-0.5 text-xs" placeholder="New tag" maxLength={24} value={text} onChange={(ev) => setText(ev.target.value)} />
        <button className="btn-ghost px-2 py-0.5 text-xs" disabled={!text.trim()}>
          + Add
        </button>
        {SUGGESTED.filter((t) => ![...e.userTags, ...e.autoTags].some((x) => x.toLowerCase() === t.toLowerCase())).map((t) => (
          <button key={t} type="button" className="rounded border border-dashed border-[#30363d] px-1.5 text-slate-400 hover:text-slate-200" onClick={() => void save(withTag(e.userTags, t))}>
            + {t}
          </button>
        ))}
      </form>
    </div>
  );
}
