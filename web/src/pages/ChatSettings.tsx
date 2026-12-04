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
        </div>
      ))}
    </div>
  );
}
