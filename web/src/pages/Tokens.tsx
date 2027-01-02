import { Select } from '../components/Select';
import type { AccessOverview } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { ApiConfig, type ApiModel } from '../components/ApiConfig';

interface Token {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt?: string;
  scope?: { canvases: string[]; memory: string[]; training?: boolean; datasets?: string[]; skills?: boolean; models?: boolean; hivebotChats?: boolean };
  /** Settings → Access: a profile of its own (it gets only what both it and its user allow). */
  profileId?: string;
  /** What a program does with it is kept as a chat (Chat → External). */
  keepChats: boolean;
  /** What a program may have made with it (POST /v1/jobs). */
  may: string[];
}

const MAKES = [
  ['picture', 'pictures'],
  ['music', 'music'],
  ['model3d', '3D models'],
  ['comfyui', 'its own ComfyUI work, through HiveMind'],
] as const;

const list = (s: string) =>
  s
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export function Tokens({ isAdmin = false }: { isAdmin?: boolean }) {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [profiles, setProfiles] = useState<AccessOverview['profiles']>([]);
  const [profileId, setProfileId] = useState('');
  const [name, setName] = useState('');
  const [config, setConfig] = useState('');
  const [limit, setLimit] = useState(false);
  const [canvases, setCanvases] = useState('');
  const [memory, setMemory] = useState('');
  const [training, setTraining] = useState(false);
  const [datasets, setDatasets] = useState('');
  const [skills, setSkills] = useState(false);
  const [keepChats, setKeepChats] = useState(true);

  const load = async () => setTokens(await api('/api/tokens'));
  useEffect(() => {
    load();
    if (isAdmin) api<AccessOverview>('/api/access', { quiet: true }).then((a) => setProfiles(a.profiles)).catch(() => {});
  }, [isAdmin]);
  const profileSelect = (value: string, onChange: (v: string) => void, cls = '') =>
    profiles.length > 0 && (
      <Select className={`input w-auto py-1 text-xs ${cls}`} value={value} title="Access profile: which models and LoRAs this token may use" onChange={(e) => onChange(e.target.value)}>
        <option value="">Access: same as its user</option>
        {profiles.map((p) => (
          <option key={p.id} value={p.id}>
            Access: {p.name}
          </option>
        ))}
      </Select>
    );

  return (
    <div className="max-w-2xl space-y-4">
    <ApiModels />
    <div className="card space-y-3">
      <h2 className="font-semibold">API tokens</h2>
      <p className="text-sm text-slate-400">
        For the phone app, Home Assistant, coding agents or scripts. <b>Copy config</b> gives a program everything it needs.
      </p>
      <div className="flex gap-2">
        <input className="input" placeholder="Name, e.g. Home Assistant" value={name} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn"
          onClick={async () => {
            const t = await api<{ id: string }>('/api/tokens', {
              body: {
                name,
                keepChats,
                ...(profileId && { profileId }),
                ...(limit && { canvases: list(canvases), memory: list(memory), training, skills, ...(list(datasets).length && { datasets: list(datasets) }) }),
              },
            });
            setConfig(t.id);
            setName('');
            setProfileId('');
            setLimit(false);
            setKeepChats(true);
            load();
          }}
        >
          Create
        </button>
        {profileSelect(profileId, setProfileId)}
      </div>
      <label className="flex items-center gap-2 text-sm text-slate-300" title="You find them on the Chat page under External">
        <input type="checkbox" checked={keepChats} onChange={(e) => setKeepChats(e.target.checked)} />
        Keep what it does as a chat
      </label>
      <label className="flex items-center gap-2 text-sm text-slate-300">
        <input type="checkbox" checked={limit} onChange={(e) => setLimit(e.target.checked)} />
        Limit to some workflows and memory (e.g. for DungeonMind)
      </label>
      {limit && (
        <div className="hm-pop grid gap-2 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="text-xs text-slate-400">Workflow ids</span>
            <input className="input text-xs" placeholder="dnd-*" value={canvases} onChange={(e) => setCanvases(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-slate-400">Memory keys</span>
            <input className="input text-xs" placeholder="dnd:* rules:*" value={memory} onChange={(e) => setMemory(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-slate-400">Datasets (by name)</span>
            <input className="input text-xs" placeholder="DungeonMind*" value={datasets} onChange={(e) => setDatasets(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 self-end pb-1.5 text-xs text-slate-300">
            <input type="checkbox" checked={training} onChange={(e) => setTraining(e.target.checked)} />
            May train models on those datasets
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 sm:col-span-2">
            <input type="checkbox" checked={skills} onChange={(e) => setSkills(e.target.checked)} />
            May write skills (an app that keeps its own guides, like HiveBot&apos;s Ultron)
          </label>
          <p className="text-xs text-slate-500 sm:col-span-2">
            Comma or space separated; a <code>*</code> at the end matches the start. The token can then only install, run and read those workflows, use those memory keys,
            fill those datasets and (when allowed) train on them and follow its own training jobs — nothing else in HiveMind.
          </p>
        </div>
      )}
      {config && <ApiConfig key={config} keyId={config} onClose={() => setConfig('')} />}
      {tokens.map((t) => (
        <div key={t.id} className="flex flex-wrap items-center gap-2 border-t border-[#30363d] pt-2 text-sm">
          <span className="font-medium">{t.name}</span>
          <code className="text-slate-500">{t.prefix}…</code>
          <button type="button" className="btn px-3 py-1 text-xs" title="The settings for a program, with this key filled in" onClick={() => setConfig(t.id)}>
            Copy config
          </button>
          {t.scope && (
            <span
              className="truncate rounded bg-indigo-950/60 px-1.5 py-0.5 text-xs text-indigo-200"
              title={`Workflows: ${t.scope.canvases.join(', ') || 'none'} · Memory: ${t.scope.memory.join(', ') || 'none'} · Datasets: ${t.scope.datasets?.join(', ') || 'none'}${t.scope.training ? ' · may train' : ''}`}
            >
              limited: {t.scope.canvases.join(' ') || 'no canvases'} · {t.scope.memory.join(' ') || 'no memory'}
              {t.scope.datasets?.length ? ` · ${t.scope.datasets.join(' ')}` : ''}
              {t.scope.training ? ' · trains' : ''}
            </span>
          )}
          {t.scope && (
            <label className="flex shrink-0 items-center gap-1 text-xs text-slate-400" title="/v1 also offers it single models (for coding agents)">
              <input
                type="checkbox"
                checked={!!t.scope.models}
                onChange={async (e) => {
                  await api(`/api/tokens/${t.id}`, { method: 'PATCH', body: { models: e.target.checked } });
                  load();
                }}
              />
              models
            </label>
          )}
          {t.scope && (
            <label className="flex shrink-0 items-center gap-1 text-xs text-slate-400" title="It may use your HiveBot chats (the HiveBot app); never your own chats">
              <input
                type="checkbox"
                checked={!!t.scope.hivebotChats}
                onChange={async (e) => {
                  await api(`/api/tokens/${t.id}`, { method: 'PATCH', body: { hivebotChats: e.target.checked } });
                  load();
                }}
              />
              HiveBot chats
            </label>
          )}
          {t.scope && (
            <label className="flex shrink-0 items-center gap-1 text-xs text-slate-400" title="May make, change and delete skills">
              <input
                type="checkbox"
                checked={!!t.scope.skills}
                onChange={async (e) => {
                  await api(`/api/tokens/${t.id}`, { method: 'PATCH', body: { skills: e.target.checked } });
                  load();
                }}
              />
              skills
            </label>
          )}
          <label className="flex shrink-0 items-center gap-1 text-xs text-slate-400" title="Keep what it does as a chat: you find it on the Chat page under External">
            <input
              type="checkbox"
              checked={t.keepChats}
              onChange={async (e) => {
                await api(`/api/tokens/${t.id}/keep-chats`, { method: 'PUT', body: { on: e.target.checked } });
                load();
              }}
            />
            keep as chat
          </label>
          <fieldset className="flex flex-wrap items-center gap-2 text-xs text-slate-400" title="A program with this key may ask HiveMind to make these, one after another on the graphics card">
            <legend className="float-left pr-1">may make:</legend>
            {MAKES.map(([kind, label]) => (
              <label key={kind} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={t.may.includes(kind)}
                  onChange={async (e) => {
                    await api(`/api/tokens/${t.id}/may`, { method: 'PUT', body: { may: e.target.checked ? [...t.may, kind] : t.may.filter((k) => k !== kind) } });
                    load();
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <span className="text-xs text-slate-500">last used: {t.lastUsedAt ?? 'never'}</span>
          {profileSelect(t.profileId ?? '', async (v) => {
            await api(`/api/access/tokens/${t.id}`, { method: 'PUT', body: { profileId: v || null } });
            load();
          }, 'ml-auto')}
          <button
            className={`btn-ghost text-red-400 ${profiles.length ? '' : 'ml-auto'}`}
            onClick={async () => {
              await api(`/api/tokens/${t.id}`, { method: 'DELETE' });
              load();
            }}
          >
            Revoke
          </button>
        </div>
      ))}
    </div>
    </div>
  );
}

/**
 * Coding agents (T3 Code / OpenCode, Continue…) through /v1: besides the workflows, single models
 * ("colibri/qwen36-35b") that can call tools, so the agent can read and change files with HiveMind's models.
 */
function ApiModels() {
  const [on, setOn] = useState<boolean | null>(null);
  const [models, setModels] = useState<ApiModel[]>([]);
  const load = async () => {
    const prefs = await api<{ apiModels?: boolean }>('/api/me/prefs', { quiet: true }).catch(() => ({}) as { apiModels?: boolean });
    const me = await api<{ role: string }>('/api/auth/me', { quiet: true }).catch(() => ({ role: 'user' }));
    setOn(prefs.apiModels ?? me.role === 'admin');
    const list = await api<{ data: typeof models }>('/v1/models', { quiet: true }).catch(() => ({ data: [] }));
    setModels(list.data.filter((m) => m.hivemind?.kind === 'model'));
  };
  useEffect(() => {
    void load();
  }, []);
  if (on === null) return null;
  const toolModels = models.filter((m) => m.hivemind?.tools);
  return (
    <div className="card space-y-2">
      <h2 className="font-semibold">Coding agents (T3 Code, OpenCode)</h2>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          onChange={async (e) => {
            await api('/api/me/prefs', { method: 'PUT', body: { apiModels: e.target.checked } });
            await load();
          }}
        />
        <span>
          <span className="font-medium">Single models in the API</span>
          <span className="block text-xs text-slate-400">
            <code>/v1/models</code> also lists your models (<code>colibri/qwen36-35b</code>, <code>ollama/…</code>, cloud models), and a coding agent can call them with tools, so it can read and change files. A
            limited token needs its <b>models</b> box ticked below.
          </span>
        </span>
      </label>
      {on && (
        <>
          <p className="text-xs text-slate-400">
            {models.length} models, {toolModels.length} with tools{toolModels.length ? `: ${toolModels.slice(0, 6).map((m) => m.id).join(', ')}${toolModels.length > 6 ? ', …' : ''}` : ''}.
          </p>
        </>
      )}
    </div>
  );
}
