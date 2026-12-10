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
  const [types, setTypes] = useState<TypeTags>({ models: {}, checking: null });
  const [checkingOne, setCheckingOne] = useState('');
  const loadTypes = () => api<TypeTags>('/api/model-tags/types', { quiet: true }).then(setTypes, () => {});
  useEffect(() => {
    if (active) void loadTypes();
  }, [active]);
  // Check all online runs in the background on the server: follow its progress.
  useEffect(() => {
    if (!active || !types.checking) return;
    const t = setTimeout(() => void loadTypes(), 3000);
    return () => clearTimeout(t);
  }, [active, types]);
  const checkOne = async (e: PickerEntry) => {
    setCheckingOne(e.id);
    try {
      await api('/api/model-tags/check', { method: 'POST', body: { providerId: e.providerId, model: e.model } });
      await loadTypes();
    } catch {
      /* toast shown */
    } finally {
      setCheckingOne('');
    }
  };
  const checkAll = async () => {
    try {
      await api('/api/model-tags/check', { method: 'POST', body: {} });
      await loadTypes();
    } catch {
      /* toast shown */
    }
  };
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
          Tags show in every model picker and can be searched. Grey ones HiveMind sets by itself; click a model to add your own. The
          type tags (code, chat, vision, tools…) come from the model itself, the Model test and the online check — the chat agent picks
          its coding model and picture checker by them.
        </span>
        {canEdit && (
          <button className="btn-ghost ml-auto px-2 py-0.5 text-xs" disabled={!!types.checking} onClick={() => void checkAll()} title="Look every model up on ollama.com / Hugging Face">
            {types.checking ? `Checking online… ${types.checking.done}/${types.checking.total}` : 'Check all online'}
          </button>
        )}
      </div>
      <ModelList
        entries={entries}
        kind="any"
        storeKey="settings.modeltags"
        maxHeight="max-h-[32rem]"
        onPick={canEdit ? (e) => setEditing((id) => (id === e.id ? '' : e.id)) : undefined}
        selectedId={editing}
        renderExtra={(e) => (
          <>
            <TypeRow e={e} t={types.models[e.id]} busy={checkingOne === e.id} onCheck={canEdit ? () => void checkOne(e) : undefined} />
            {editing === e.id ? <TagEditor e={e} /> : null}
          </>
        )}
      />
    </div>
  );
}

interface OnlineInfo {
  checkedAt: string;
  source: 'ollama' | 'huggingface';
  url: string;
  description: string;
  updatedAt?: string;
  renew?: boolean;
  error?: string;
}
interface TypeTags {
  models: Record<string, { tags: string[]; online?: OnlineInfo }>;
  checking: { done: number; total: number } | null;
}

/** The model's type tags, what the online check found ("renew" when a newer version is out) and its Check online button. */
function TypeRow({ e, t, busy, onCheck }: { e: PickerEntry; t?: TypeTags['models'][string]; busy: boolean; onCheck?: () => void }) {
  if (!t) return null;
  const o = t.online;
  return (
    <div className="mx-1.5 mb-1 flex flex-wrap items-center gap-1 text-[11px]">
      {t.tags.map((x) => (
        <span key={x} className="rounded bg-sky-500/10 px-1.5 text-sky-300">
          {x}
        </span>
      ))}
      {o?.renew && (
        <a href={o.url} target="_blank" rel="noreferrer" className="rounded bg-amber-500/15 px-1.5 text-amber-300" title={`A newer version is online (updated ${o.updatedAt?.slice(0, 10)})`}>
          renew
        </a>
      )}
      {o?.description && (
        <span className="max-w-[28rem] truncate text-slate-500" title={o.description}>
          {o.description}
        </span>
      )}
      {o?.error && <span className="text-slate-600" title={o.error}>not found online</span>}
      {onCheck && (
        <button
          type="button"
          className="ml-auto text-slate-500 hover:text-slate-200"
          disabled={busy}
          title={o ? `Checked ${new Date(o.checkedAt).toLocaleString()}` : 'Look this model up on ollama.com / Hugging Face'}
          onClick={(ev) => {
            ev.stopPropagation();
            onCheck();
          }}
        >
          {busy ? 'checking…' : 'Check online'}
        </button>
      )}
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
