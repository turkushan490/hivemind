import type { DatasetOrigin, ProviderInfo } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useStored } from '../stored';
import { DatasetsPanel } from './DatasetsPanel';
import { NewModel } from './NewModel';
import { PicturesPanel } from './PicturesPanel';
import { VoicesPanel } from './VoicesPanel';

/**
 * The Training Lab: datasets and new models made from them. Simulating, reviewing and scoring D&D games is done by
 * DungeonMind itself; it fills its datasets and starts training here over the API.
 * R185: a Start page that says what each kind of training needs and gives; Pictures has its own guided tab.
 */

const TABS = { start: 'Start', train: 'Build an AI', pictures: 'Pictures', data: 'Datasets', voices: 'Voices' } as const;
type LabTab = keyof typeof TABS;

/** A dataset handed from Datasets ("Train with this") to the tab that trains it; n makes a second click count. */
export interface LabFocus {
  datasetId: string;
  n: number;
}

const CARDS: { tab: LabTab; icon: string; title: string; what: string; need: string; time: string; result: string }[] = [
  {
    tab: 'train',
    icon: '💬',
    title: 'A text AI',
    what: 'A chat model that talks, knows and works the way you like.',
    need: 'Your chats, memory, HiveBot talks, app answers or a dataset: at least 20 examples, 200+ is better.',
    time: 'Minutes for a small model, hours for a big one. It runs on this server’s GPU.',
    result: 'A new model name in your model list. Your current models don’t change.',
  },
  {
    tab: 'pictures',
    icon: '🖼️',
    title: 'A picture style or person',
    what: 'A LoRA: an add-on that teaches your picture model one face, thing or style.',
    need: '10 to 30 sharp pictures, and ComfyUI connected (Settings → Providers).',
    time: 'About 1 to 3 hours on a 16 GB GPU, in ComfyUI’s own queue.',
    result: 'A LoRA in ComfyUI you can pick in Image blocks and in chats.',
  },
  {
    tab: 'voices',
    icon: '🎙️',
    title: 'A voice',
    what: 'Recognise who is talking, or make a speaking voice.',
    need: 'Recordings of the voice (the Voices tab says how many).',
    time: 'Recognising: seconds. A copied voice: minutes. A fast voice (Piper): hours.',
    result: 'A voice for read-aloud, or names on who is talking.',
  },
  {
    tab: 'data',
    icon: '📚',
    title: 'Just collect examples',
    what: 'Gather examples now and train later.',
    need: 'Nothing: 👍 good answers, upload a file, import from Hugging Face, or let a workflow or app fill it.',
    time: 'No waiting: examples are added as they come.',
    result: 'A dataset you can train with any time (“Train with this”).',
  },
];

function StartPage({ go }: { go: (t: LabTab) => void }) {
  return (
    <div className="space-y-3">
      <div className="card space-y-1">
        <h3 className="font-semibold">What do you want to make?</h3>
        <p className="text-xs text-slate-400">
          Training teaches a model from examples. It never changes the models you already have: the result is a new one next to them. Pick what you want to make; each card says what you need and how long it takes.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {CARDS.map((c) => (
          <button key={c.tab} onClick={() => go(c.tab)} className="card space-y-1.5 text-left transition hover:border-indigo-500/70">
            <div className="flex items-center gap-2">
              <span className="text-xl" aria-hidden>
                {c.icon}
              </span>
              <span className="font-semibold">{c.title}</span>
            </div>
            <p className="text-xs text-slate-300">{c.what}</p>
            <dl className="space-y-0.5 text-[11px]">
              <div>
                <dt className="inline text-slate-500">You need: </dt>
                <dd className="inline text-slate-300">{c.need}</dd>
              </div>
              <div>
                <dt className="inline text-slate-500">How long: </dt>
                <dd className="inline text-slate-300">{c.time}</dd>
              </div>
              <div>
                <dt className="inline text-slate-500">You get: </dt>
                <dd className="inline text-slate-300">{c.result}</dd>
              </div>
            </dl>
            <span className="text-xs text-indigo-300">Go to {TABS[c.tab]} →</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function LabPage({ active }: { active: boolean }) {
  const [stored, setTab] = useStored<LabTab>('lab.tab', 'start');
  // An older browser may still remember a tab that is gone (the D&D simulator or scoreboard).
  const tab: LabTab = stored in TABS ? stored : 'start';
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [focus, setFocus] = useState<LabFocus | undefined>();
  useEffect(() => {
    if (!active) return;
    api<ProviderInfo[]>('/api/providers', { quiet: true }).then(setProviders).catch(() => {});
  }, [active]);
  const train = (where: DatasetOrigin['trainIn'], datasetId: string) => {
    setFocus((f) => ({ datasetId, n: (f?.n ?? 0) + 1 }));
    setTab(where === 'pictures' ? 'pictures' : where === 'voices' ? 'voices' : 'train');
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">
          Training Lab <span className="text-sm font-normal text-slate-400">· make your own AI models</span>
        </h2>
        <nav className="flex flex-wrap gap-1 rounded-lg bg-[#161b22] p-0.5">
          {(Object.keys(TABS) as LabTab[]).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={`rounded-md px-3 py-1 text-sm ${tab === t ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-white'}`}>
              {TABS[t]}
            </button>
          ))}
        </nav>
      </div>
      <div hidden={tab !== 'start'}>{tab === 'start' && <StartPage go={setTab} />}</div>
      <div hidden={tab !== 'data'}>{tab === 'data' && <DatasetsPanel onTrain={train} />}</div>
      <div hidden={tab !== 'voices'}>{tab === 'voices' && <VoicesPanel providers={providers} />}</div>
      <div hidden={tab !== 'pictures'}>{tab === 'pictures' && <PicturesPanel active={active} providers={providers} focus={focus} />}</div>
      <div hidden={tab !== 'train'}>{tab === 'train' && <NewModel active={active} providers={providers} onDatasets={() => setTab('data')} focus={focus} />}</div>
    </div>
  );
}
