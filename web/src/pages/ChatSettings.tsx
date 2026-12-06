import type { ChatLevel, ChatModelSettings, ModelInfo, ProviderInfo } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { ModelPicker } from '../components/ModelPicker';
import { toast } from '../notify';
import { useUnlock } from '../unlock';

const LEVELS: { id: ChatLevel; label: string; hint: string }[] = [
  { id: 'easy', label: 'Easy', hint: 'small talk, short questions: a small fast model' },
  { id: 'normal', label: 'Normal', hint: 'most questions' },
  { id: 'hard', label: 'Hard', hint: 'code, long reasoning: the strongest model' },
];

/** Settings → Chat: which model the chat uses per level (and for reading pictures), with the shared model picker. */
export function ChatSettingsPanel({ active }: { active: boolean }) {
  const [settings, setSettings] = useState<ChatModelSettings>();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const unlock = useUnlock();

  useEffect(() => {
    if (!active) return;
    api<ChatModelSettings>('/api/chat/settings', { quiet: true }).then(setSettings, () => {});
    api<{ models: ModelInfo[] }>('/api/models', { quiet: true }).then((r) => setModels(r.models), () => {});
    api<ProviderInfo[]>('/api/providers', { quiet: true }).then(setProviders, () => {});
  }, [active]);

  if (!settings) return <div className="card text-sm text-slate-400">Loading…</div>;

  const save = async (patch: Partial<ChatModelSettings>) => {
    try {
      setSettings(await api<ChatModelSettings>('/api/chat/settings', { method: 'PUT', body: patch }));
      toast('Chat models saved', 'ok');
    } catch {}
  };
  // Unlocked chats only show while unlocked, like everything else behind the lock.
  const locks: ('locked' | 'unlocked')[] = unlock.unlocked ? ['locked', 'unlocked'] : ['locked'];

  return (
    <div className="card max-w-3xl space-y-4">
      <div>
        <h2 className="font-semibold">Chat</h2>
        <p className="text-sm text-slate-400">The chat picks a level for each question and answers with that level&apos;s model. Empty: HiveMind picks a sensible model.</p>
      </div>
      {locks.map((lock) => (
        <div key={lock} className="space-y-3">
          {locks.length > 1 && <h3 className="text-sm font-semibold text-slate-300">{lock === 'locked' ? 'Normal chats' : 'Unlocked chats'}</h3>}
          {LEVELS.map((l) => (
            <div key={l.id} className="space-y-1">
              <div className="text-sm">
                <span className="font-medium">{l.label}</span> <span className="text-xs text-slate-500">{l.hint}</span>
              </div>
              <ModelPicker
                key={`${lock}-${l.id}`}
                models={models}
                providers={providers}
                value={settings[lock][l.id] || undefined}
                defaultOpen={false}
                optional
                storeKey="chatsettings.picker"
                placeholder="Automatic (pick a model)"
                onChangeId={(id) => void save({ [lock]: { ...settings[lock], [l.id]: id } } as Partial<ChatModelSettings>)}
              />
            </div>
          ))}
          <div className="space-y-1">
            <div className="text-sm">
              <span className="font-medium">Picture reader</span> <span className="text-xs text-slate-500">describes pictures for a model that can&apos;t see them</span>
            </div>
            <ModelPicker
              key={`${lock}-pictures`}
              models={models}
              providers={providers}
              value={settings.pictureReader[lock] || undefined}
              defaultOpen={false}
              optional
              storeKey="chatsettings.picker"
              placeholder="Automatic (pick a model)"
              onChangeId={(id) => void save({ pictureReader: { ...settings.pictureReader, [lock]: id } })}
            />
          </div>
          <div className="space-y-1">
            <div className="text-sm">
              <span className="font-medium">Picture checker</span>{' '}
              <span className="text-xs text-slate-500">looks at every picture the agent makes (right character, compared with a reference, safe for work) — a vision model</span>
            </div>
            <ModelPicker
              key={`${lock}-checker`}
              models={models}
              providers={providers}
              value={settings.pictureChecker[lock] || undefined}
              defaultOpen={false}
              optional
              storeKey="chatsettings.picker"
              placeholder="Automatic (pick a model)"
              onChangeId={(id) => void save({ pictureChecker: { ...settings.pictureChecker, [lock]: id } })}
            />
          </div>
          <div className="space-y-1">
            <div className="text-sm">
              <span className="font-medium">Fast step model</span>{' '}
              <span className="text-xs text-slate-500">runs the small agent steps (look around, copy, test) and hands every code file to the coding model — empty: one model does everything. Must be able to call tools.</span>
            </div>
            <ModelPicker
              key={`${lock}-fast`}
              models={models}
              providers={providers}
              value={settings.fastStep?.[lock] || undefined}
              defaultOpen={false}
              optional
              storeKey="chatsettings.picker"
              placeholder="Off (one model does everything)"
              onChangeId={(id) => void save({ fastStep: { locked: settings.fastStep?.locked ?? '', unlocked: settings.fastStep?.unlocked ?? '', [lock]: id ?? '' } })}
            />
          </div>
          <div className="space-y-1">
            <div className="text-sm">
              <span className="font-medium">Planner</span> <span className="text-xs text-slate-500">reads each message and picks the level and whether to make pictures (keep it a small, always-loaded CPU model)</span>
            </div>
            <ModelPicker
              key={`${lock}-planner`}
              models={models}
              providers={providers}
              value={settings.planner[lock] || undefined}
              defaultOpen={false}
              optional
              storeKey="chatsettings.picker"
              placeholder="Automatic (pick a model)"
              onChangeId={(id) => void save({ planner: { ...settings.planner, [lock]: id } })}
            />
          </div>
        </div>
      ))}
      <ImageSettings settings={settings} providers={providers} save={save} />
      <div className="flex justify-end border-t border-[#30363d] pt-3">
        <button
          className="btn-ghost text-xs"
          onClick={async () => {
            if (!window.confirm('Put every chat model and picture setting back to the defaults?')) return;
            try {
              setSettings(await api<ChatModelSettings>('/api/chat/settings/reset', { method: 'POST' }));
              toast('Chat settings back to the defaults', 'ok');
            } catch {}
          }}
        >
          ↺ Back to defaults
        </button>
      </div>
    </div>
  );
}

/** How the chat makes pictures: ComfyUI provider + FLUX.2 Klein files, steps and size. */
function ImageSettings({ settings, providers, save }: { settings: ChatModelSettings; providers: ProviderInfo[]; save: (p: Partial<ChatModelSettings>) => Promise<void> }) {
  const [im, setIm] = useState(settings.images);
  useEffect(() => setIm(settings.images), [settings.images]);
  const comfy = providers.filter((p) => p.kind === 'comfyui');
  const text = (key: 'unet' | 'clip' | 'vae', label: string) => (
    <label className="block space-y-0.5 text-xs text-slate-400">
      {label}
      <input className="input w-full text-sm" value={im[key]} onChange={(e) => setIm({ ...im, [key]: e.target.value })} onBlur={() => im[key] !== settings.images[key] && void save({ images: im })} />
    </label>
  );
  const num = (key: 'steps' | 'width' | 'height', label: string) => (
    <label className="block space-y-0.5 text-xs text-slate-400">
      {label}
      <input type="number" className="input w-full text-sm" value={im[key]} onChange={(e) => setIm({ ...im, [key]: Number(e.target.value) })} onBlur={() => im[key] !== settings.images[key] && void save({ images: im })} />
    </label>
  );
  return (
    <div className="space-y-2 border-t border-[#30363d] pt-3">
      <div className="text-sm">
        <span className="font-medium">Pictures</span> <span className="text-xs text-slate-500">the chat picks the LoRA that fits the subject and a checkpoint of that LoRA's family on ComfyUI; FLUX.2 Klein (below) draws when you attach a picture to keep its look, or when no LoRA family fits</span>
      </div>
      <label className="block space-y-0.5 text-xs text-slate-400">
        ComfyUI
        <select className="input w-full text-sm" value={im.providerId} onChange={(e) => void save({ images: { ...im, providerId: e.target.value } })}>
          {!comfy.some((p) => p.id === im.providerId) && <option value={im.providerId}>{im.providerId} (not found)</option>}
          {comfy.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="grid gap-2 sm:grid-cols-3">
        {text('unet', 'Diffusion model')}
        {text('clip', 'Text encoder')}
        {text('vae', 'VAE')}
      </div>
      <div className="grid grid-cols-3 gap-2">
        {num('steps', 'Steps')}
        {num('width', 'Width')}
        {num('height', 'Height')}
      </div>
      <CivitaiKey />
    </div>
  );
}

/** Optional Civitai API key: the chat downloads a missing character/style LoRA from Civitai or Hugging Face. */
function CivitaiKey() {
  const [has, setHas] = useState<boolean>();
  const [key, setKey] = useState('');
  useEffect(() => {
    api<{ hasKey: boolean }>('/api/chat/civitai', { quiet: true }).then((r) => setHas(r.hasKey), () => setHas(false));
  }, []);
  const store = async (value: string) => {
    try {
      const r = await api<{ hasKey: boolean }>('/api/chat/civitai', { method: 'PUT', body: { key: value } });
      setHas(r.hasKey);
      setKey('');
      toast(r.hasKey ? 'Civitai key saved' : 'Civitai key removed', 'ok');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <label className="block space-y-0.5 text-xs text-slate-400">
      Civitai API key (optional — when no installed LoRA fits a character, the chat downloads one from Civitai or Hugging Face; some Civitai LoRAs need a key)
      <div className="flex gap-2">
        <input type="password" autoComplete="off" className="input w-full text-sm" placeholder={has ? '•••••• (set — type a new one to replace it)' : 'not set'} value={key} onChange={(e) => setKey(e.target.value)} />
        <button className="btn text-xs" disabled={!key.trim()} onClick={() => void store(key)}>
          Save
        </button>
        {has && (
          <button className="btn text-xs" onClick={() => void store('')}>
            Remove
          </button>
        )}
      </div>
    </label>
  );
}
