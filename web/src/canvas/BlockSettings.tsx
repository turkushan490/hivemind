import { Select } from '../components/Select';
import { DECISION_TYPES, HTTP_METHODS, SEARCH_SOURCES, type DecideQuestion, type ModelInfo, type ModelRef, type NodeConfig, type NodeType, type ProviderInfo } from '@hivemind/shared';
import { SkillBlockSettings } from './SkillBlockSettings';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { ModelPicker } from '../components/ModelPicker';
import { ForeachSettings, PauseSettings, ProjectBlockSettings, ProjectPicker, SkillsOption } from './ProjectSettings';

interface Props {
  nodeId: string;
  kind: NodeType;
  config: NodeConfig;
  models: ModelInfo[];
  providers: ProviderInfo[];
  onChange: (patch: Partial<NodeConfig>) => void;
}

const Label = ({ children }: { children: React.ReactNode }) => <div className="text-xs font-semibold text-slate-300">{children}</div>;

/** The settings each kind of block has, beyond its name and single model. */
export function BlockSettings(p: Props) {
  return (
    <>
      {p.kind === 'llm' && <AutoSettings {...p} />}
      <ModelOptions {...p} />
      {(p.kind === 'llm' || p.kind === 'decide') && <KeepLoaded {...p} />}
      {p.kind === 'llm' && <QuickFallback {...p} />}
      {(p.kind === 'llm' || p.kind === 'agent') && (
        <label className="flex items-center gap-2 rounded-lg border border-[#30363d] p-2.5 text-xs text-slate-300">
          <input type="checkbox" checked={!!p.config.preferNight} onChange={(e) => p.onChange({ preferNight: e.target.checked || undefined })} />
          Wait for the night (Settings → Night work) before this block runs — for big slow models
        </label>
      )}
      {(p.kind === 'llm' || p.kind === 'review' || p.kind === 'judge') && <SkillsOption {...p} />}
      <TimeLimit {...p} />
      <KindSettings {...p} />
    </>
  );
}

const KEEP_OPTIONS: [string, string][] = [
  ['', 'Default (Ollama 5 min, colibri 30 min)'],
  ['5m', '5 minutes'],
  ['30m', '30 minutes'],
  ['1h', '1 hour'],
  ['4h', '4 hours'],
];

/** Local models (Ollama): keep the model loaded after a call, so the next answer starts warm (no load time). */
function KeepLoaded(p: Props) {
  const c = p.config;
  return (
    <label className="block space-y-1 rounded-lg border border-[#30363d] p-2.5">
      <span className="text-xs font-semibold text-slate-300">Keep model loaded</span>
      <Select className="input text-xs" value={c.keepAlive ?? ''} onChange={(e) => p.onChange({ keepAlive: e.target.value || undefined })}>
        {KEEP_OPTIONS.map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
        {c.keepAlive && !KEEP_OPTIONS.some(([v]) => v === c.keepAlive) && <option value={c.keepAlive}>{c.keepAlive}</option>}
      </Select>
      <span className="text-xs text-slate-500">
        Local models (Ollama and colibri), also the Auto model's decider. Longer keeps the next answer fast but holds memory that ComfyUI or training may want.
        Colibri models marked “always loaded” (Settings → Colibri) stay loaded whatever this says.
      </span>
    </label>
  );
}

/** LLM: answer with a quick model when this block's local model would wait for a busy GPU. */
function QuickFallback(p: Props) {
  const fb = p.config.fallback;
  return (
    <div className="space-y-1 rounded-lg border border-[#30363d] p-2.5">
      <label className="flex items-center gap-2 text-xs font-semibold text-slate-300">
        <input
          type="checkbox"
          checked={!!fb}
          onChange={(e) => p.onChange({ fallback: e.target.checked ? { model: fb?.model ?? { providerId: '', model: '' }, afterSeconds: fb?.afterSeconds ?? 8 } : undefined })}
        />
        Quick answer when the GPU is busy
      </label>
      {fb && (
        <>
          <ModelPicker models={p.models} providers={p.providers} value={fb.model.model ? fb.model : undefined} onChange={(model) => p.onChange({ fallback: { ...fb, model } })} />
          <label className="flex items-center gap-2 text-xs text-slate-400">
            after
            <input
              className="input w-20 py-0.5 text-xs"
              type="number"
              min={1}
              max={600}
              value={fb.afterSeconds}
              onChange={(e) => p.onChange({ fallback: { ...fb, afterSeconds: Math.max(1, Math.min(600, Number(e.target.value) || 8)) } })}
            />
            seconds of waiting
          </label>
          <span className="block text-xs text-slate-500">
            Pick a model that doesn't need the busy GPU: the CPU-only Ollama or a cloud model. The block's own model stays loaded;
            the answer is marked as a fallback (/v1 stats: fallback: true).
          </span>
        </>
      )}
    </div>
  );
}

/** Blocks that call a chat or decision model (not Image or Train): how long one call may take. */
const TIMED: NodeType[] = ['llm', 'review', 'judge', 'router', 'debate', 'vote', 'decide', 'generate', 'evaluate', 'updateNotes'];

function TimeLimit(p: Props) {
  const [text, setText] = useState(p.config.maxSeconds ? String(p.config.maxSeconds) : '');
  useEffect(() => setText(p.config.maxSeconds ? String(p.config.maxSeconds) : ''), [p.nodeId]);
  if (!TIMED.includes(p.kind)) return null;
  const n = Number(text);
  const bad = text !== '' && (!Number.isFinite(n) || n < 10 || n > 86400);
  return (
    <label className="block space-y-1 rounded-lg border border-[#30363d] p-2.5">
      <span className="text-xs font-semibold text-slate-300">Time limit (seconds)</span>
      <input
        className="input text-xs"
        type="number"
        min={10}
        max={86400}
        placeholder="Run limit (Settings → Run limits)"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const v = Number(e.target.value);
          if (e.target.value === '') p.onChange({ maxSeconds: undefined });
          else if (Number.isFinite(v) && v >= 10 && v <= 86400) p.onChange({ maxSeconds: Math.round(v) });
        }}
      />
      <span className={`text-xs ${bad ? 'text-amber-300' : 'text-slate-500'}`}>
        {bad ? '10 to 86400 seconds.' : 'Each model call of this block, counted once it has the GPU. Empty: the run limit.'}
      </span>
    </label>
  );
}

const CONTEXT_SIZES: [string, number | undefined][] = [
  ['Model default', undefined],
  ['8K', 8192],
  ['16K', 16384],
  ['32K', 32768],
  ['64K', 65536],
  ['128K', 131072],
];

/** Output and context options for blocks that call a model: JSON output, context size, chat messages. */
function ModelOptions(p: Props) {
  const c = p.config;
  const json = p.kind === 'llm' || p.kind === 'judge';
  const ctx = ['llm', 'judge', 'review', 'router'].includes(p.kind);
  if (!json && !ctx) return null;
  return (
    <div className="space-y-2 rounded-lg border border-[#30363d] p-2.5">
      {json && (
        <>
          <label className="flex items-center gap-2 text-xs font-semibold text-slate-300">
            <input type="checkbox" checked={!!c.json} onChange={(e) => p.onChange({ json: e.target.checked || undefined })} />
            JSON output
            <span className="font-normal text-slate-500">checked, fixed once if broken</span>
          </label>
          {c.json && (
            <label className="hm-pop block space-y-1">
              <span className="text-xs text-slate-400">Shape (optional) — shown to the model; a JSON Schema works too</span>
              <textarea
                className="input min-h-20 font-mono text-xs"
                placeholder={'{"deltas": [{"pc": "name", "hp": -3}], "sceneEnd": false}'}
                value={c.jsonSchema ?? ''}
                onChange={(e) => p.onChange({ jsonSchema: e.target.value || undefined })}
              />
            </label>
          )}
        </>
      )}
      {ctx && (
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-slate-300">Context size</span>
          <Select className="input text-xs" value={c.numCtx ?? ''} onChange={(e) => p.onChange({ numCtx: e.target.value ? Number(e.target.value) : undefined })}>
            {CONTEXT_SIZES.map(([name, n]) => (
              <option key={name} value={n ?? ''}>
                {name}
              </option>
            ))}
          </Select>
          <span className={`text-xs ${c.numCtx && c.numCtx > 32768 ? 'text-amber-300' : 'text-slate-500'}`}>
            Ollama models only (colibri sets its context in Settings → Colibri). More context fits longer prompts but needs more GPU memory (VRAM); too little cuts
            the prompt off silently.
          </span>
        </label>
      )}
      {p.kind === 'llm' && (
        <label className="flex flex-col gap-1 text-xs text-slate-300">
          <span className="font-semibold">Thinking</span>
          <Select
            className="input text-xs"
            value={c.think === undefined ? '' : c.think === 'high' ? 'high' : c.think ? 'on' : 'off'}
            onChange={(e) => {
              const v = e.target.value;
              p.onChange({ think: v === '' ? undefined : v === 'high' ? 'high' : v === 'on' });
            }}
          >
            <option value="">Model default</option>
            <option value="off">Off: answer straight away</option>
            <option value="on">On: think first</option>
            <option value="high">Think more: longer and harder</option>
          </Select>
          <span className="text-slate-500">
            For thinking models (Qwen3, Qwen3.6, DeepSeek, GLM, gpt-oss). Thinking gives better answers to hard questions but takes longer; Think more also gives local
            models twice the token room. You see the thinking in the block while it runs.
          </span>
        </label>
      )}
      {p.kind === 'llm' && (
        <label className="flex items-start gap-2 text-xs text-slate-300">
          <input type="checkbox" className="mt-0.5" checked={c.pictures === 'direct'} onChange={(e) => p.onChange({ pictures: e.target.checked ? 'direct' : undefined })} />
          <span>
            <span className="font-semibold">Send pictures straight to this model</span>
            <span className="block text-slate-500">
              Off: a model that can&apos;t see gets the picture reader&apos;s description instead (Settings → Pictures). On: the picture always goes to this model itself.
            </span>
          </span>
        </label>
      )}
      {p.kind === 'llm' && (
        <label className="flex items-start gap-2 text-xs text-slate-300">
          <input type="checkbox" className="mt-0.5" checked={!!c.useMessages} onChange={(e) => p.onChange({ useMessages: e.target.checked || undefined })} />
          <span>
            <span className="font-semibold">Use chat messages</span>
            <span className="block text-slate-500">Over the /v1 API: send the whole conversation as real messages, not one prompt.</span>
          </span>
        </label>
      )}
    </div>
  );
}

function KindSettings(p: Props) {
  switch (p.kind) {
    case 'router':
      return (
        <div className="space-y-2">
          <Segmented
            value={p.config.decideWith === 'jev' ? 'jev' : 'llm'}
            options={[
              ['llm', 'Decide with an LLM'],
              ['jev', 'Decide with Jev ⚡'],
            ]}
            onChange={(v) => p.onChange({ decideWith: v as 'llm' | 'jev' })}
          />
          {p.config.decideWith === 'jev' && (
            <div className="hm-pop space-y-1">
              <Label>Decision model</Label>
              <ModelPicker kind="decision" models={p.models} providers={p.providers} value={p.config.decider} onChange={(decider) => p.onChange({ decider })} />
              <span className="text-xs text-slate-500">One choice question over the branch names: about 0.1 s and a fraction of a cent, instead of a model call.</span>
            </div>
          )}
          <label className="block space-y-1">
            <Label>Or route by a value (no model)</Label>
            <input className="input text-xs" placeholder="{{vars.character}}" value={p.config.routeBy ?? ''} onChange={(e) => p.onChange({ routeBy: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Filled in, then the branch named that value runs (else one named “else”). Instant, no model call.</span>
          </label>
          <p className="rounded-md bg-orange-950/30 p-2 text-xs text-orange-200/90">
            Wire the Router to two or more blocks and give each a clear name — it picks one by its name. The other branches are skipped.
          </p>
        </div>
      );
    case 'condition':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Look for</Label>
            <input className="input text-xs" placeholder="a word, {{vars.x}}, or /pattern/" value={p.config.conditionText ?? ''} onChange={(e) => p.onChange({ conditionText: e.target.value || undefined })} />
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.conditionNot} onChange={(e) => p.onChange({ conditionNot: e.target.checked || undefined })} />
            Turn it around (yes when it is <em>not</em> there)
          </label>
          <p className="rounded-md bg-orange-950/30 p-2 text-xs text-orange-200/90">
            Name the block after it “yes” and the other “no” (without names: the first wire is yes). No model, no cost; the text goes on unchanged.
          </p>
        </div>
      );
    case 'decide':
      return <DecideSettings {...p} />;
    case 'panel':
      return (
        <div className="space-y-3">
          <ModelList {...p} title="Pool of reviewers" min={2} />
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">
              Reviewers each time: {Math.min(p.config.count ?? 2, Math.max(2, p.config.models?.length ?? 2))}, picked at random
            </span>
            <input type="range" className="w-full" min={1} max={Math.max(2, p.config.models?.length ?? 2)} value={p.config.count ?? 2} onChange={(e) => p.onChange({ count: Number(e.target.value) })} />
          </label>
          <label className="block space-y-1">
            <Label>What to look for</Label>
            <textarea className="input min-h-16 text-xs" placeholder="Question: {{question}}\n\n{{inputs}}" value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
        </div>
      );
    case 'deepSearch':
      return <DeepSearchSettings {...p} />;
    case 'debate':
      return (
        <div className="space-y-3">
          <ModelList {...p} title="Debaters" min={2} />
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Rounds: {p.config.rounds ?? 2}</span>
            <input type="range" className="w-full" min={1} max={4} value={p.config.rounds ?? 2} onChange={(e) => p.onChange({ rounds: Number(e.target.value) })} />
          </label>
        </div>
      );
    case 'vote':
      return (
        <div className="space-y-3">
          <JevScoreOption {...p} />
          <ModelList {...p} title={p.config.jevScore ? 'Voters (optional with Jev)' : 'Voters'} min={p.config.jevScore ? 0 : 1} />
        </div>
      );
    case 'judge':
      return <JevScoreOption {...p} />;
    case 'input':
      return (
        <label className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
          As a background job: at most
          <input
            type="number"
            min={0}
            max={20160}
            className="input w-20 py-0.5 text-xs"
            placeholder="60"
            value={p.config.jobTimeLimitMin ?? ''}
            onChange={(e) => p.onChange({ jobTimeLimitMin: e.target.value ? Math.min(20160, Math.max(0, Math.round(Number(e.target.value)))) : undefined })}
          />
          minutes (0 = no limit)
        </label>
      );
    case 'template':
      return (
        <label className="block space-y-1">
          <Label>Text</Label>
          <textarea
            className="input min-h-28 text-xs"
            placeholder={'e.g. Answer as a friendly chef. Question: {{question}}'}
            value={p.config.prompt ?? ''}
            onChange={(e) => p.onChange({ prompt: e.target.value || undefined })}
          />
          <span className="text-xs text-slate-500">
            <code>{'{{question}}'}</code> = the question, <code>{'{{inputs}}'}</code> = what is wired into this block, <code>{'{{vars.name}}'}</code> = a value sent with the run.
          </span>
          <span className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.raw} onChange={(e) => p.onChange({ raw: e.target.checked || undefined })} />
            Raw: the inputs exactly as they are (no “### name” lines), for a path or JSON
          </span>
        </label>
      );
    case 'file':
      return <FileLoader {...p} />;
    case 'search':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Look for</Label>
            <Select className="input" value={p.config.searchFor ?? ''} onChange={(e) => p.onChange({ searchFor: (e.target.value || undefined) as NodeConfig['searchFor'] })}>
              <option value="">Pages (text)</option>
              <option value="pictures">Pictures (for a model that sees)</option>
            </Select>
          </label>
          {p.config.searchFor === 'pictures' ? (
            <>
              <label className="block space-y-1">
                <Label>Search words</Label>
                <input className="input" value={p.config.query ?? ''} placeholder="{{question}}" onChange={(e) => p.onChange({ query: e.target.value || undefined })} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Pictures: {p.config.count ?? 3}</span>
                <input type="range" className="w-full" min={1} max={10} value={p.config.count ?? 3} onChange={(e) => p.onChange({ count: Number(e.target.value) })} />
              </label>
              <p className="text-xs text-slate-500">
                Finds pictures on the web, or takes the ones sent with the question. Wire it into an AI model that sees pictures. One model sees at most 4 at a time: use For each for more.
              </p>
            </>
          ) : (
            <>
          <label className="block space-y-1">
            <Label>Search with</Label>
            <Select className="input" value={p.config.source ?? ''} onChange={(e) => p.onChange({ source: (e.target.value || undefined) as NodeConfig['source'] })}>
              <option value="">Default (Settings → Web search)</option>
              {SEARCH_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {s === 'wikipedia' ? 'Wikipedia (free)' : s === 'duckduckgo' ? 'DuckDuckGo (free, whole web)' : s === 'searxng' ? 'SearXNG (self-hosted)' : `${s[0].toUpperCase()}${s.slice(1)} (API key)`}
                </option>
              ))}
            </Select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Results: {p.config.count ?? 5}</span>
            <input type="range" className="w-full" min={1} max={10} value={p.config.count ?? 5} onChange={(e) => p.onChange({ count: Number(e.target.value) })} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Also read the first {p.config.readPages ?? 0} page{(p.config.readPages ?? 0) === 1 ? '' : 's'} found (real docs and examples, not only snippets)</span>
            <input type="range" className="w-full" min={0} max={3} value={p.config.readPages ?? 0} onChange={(e) => p.onChange({ readPages: Number(e.target.value) || undefined })} />
          </label>
          <label className="flex items-start gap-2 text-xs text-slate-300">
            <input type="checkbox" className="mt-0.5" checked={!!p.config.searchList} onChange={(e) => p.onChange({ searchList: e.target.checked || undefined })} />
            <span>
              <span className="font-semibold">Look up a list</span>
              <span className="block text-slate-500">The text wired in lists what to look up (a plan's {'"research": [...]'}, or one per line): each is searched, at most 5.</span>
            </span>
          </label>
          <p className="text-xs text-slate-500">Searches for the question, or for the text of the block wired before it (e.g. a model that turns the question into search words).</p>
            </>
          )}
        </div>
      );
    case 'memory':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Memory name</Label>
            <input className="input" placeholder="default" value={p.config.key ?? ''} onChange={(e) => p.onChange({ key: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">
              May use run variables, e.g. <code>{'dnd:{{vars.tableId}}'}</code> for one memory per campaign.
            </span>
          </label>
          <div className="flex gap-1">
            {(['recall', 'search', 'save'] as const).map((m) => (
              <button
                key={m}
                className={`flex-1 rounded-md border px-2 py-1.5 text-sm ${(p.config.mode ?? 'recall') === m ? 'border-lime-500 bg-lime-500/15 text-lime-200' : 'border-[#30363d] text-slate-400'}`}
                onClick={() => p.onChange({ mode: m })}
              >
                {m === 'recall' ? 'Recall' : m === 'search' ? 'Search' : 'Save'}
              </button>
            ))}
          </div>
          {(p.config.mode ?? 'recall') === 'save' ? (
            <p className="text-xs text-slate-500">Saves the question and what is wired into this block, then passes it on. A Recall block with the same name brings it back next time.</p>
          ) : (
            <>
              {p.config.mode === 'search' && (
                <label className="hm-pop block space-y-1">
                  <Label>Search for</Label>
                  <input
                    className="input text-xs"
                    placeholder="Empty = the text wired in, else the question. Or e.g. {{vars.actions}}"
                    value={p.config.query ?? ''}
                    onChange={(e) => p.onChange({ query: e.target.value || undefined })}
                  />
                  <span className="text-xs text-slate-500">Finds the best matching entries (full-text, ranked), e.g. the rules an action needs. Import a whole rulebook with POST /api/memory/keys/&lt;name&gt;/import.</span>
                </label>
              )}
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">
                  {p.config.mode === 'search' ? `Bring back the best ${p.config.limit ?? 5}` : `Bring back the last ${p.config.limit ?? 5}`}
                </span>
                <input type="range" className="w-full" min={1} max={20} value={p.config.limit ?? 5} onChange={(e) => p.onChange({ limit: Number(e.target.value) })} />
              </label>
            </>
          )}
        </div>
      );
    case 'skill':
      return <SkillBlockSettings config={p.config} onChange={p.onChange} />;
    case 'readMemory':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Files to read</Label>
            <textarea
              className="input text-xs"
              rows={3}
              placeholder={'One .md path per line, e.g.\ntopics/food/potatoes.md\nOr {{inputs}} to take them from a picker block before this one.'}
              value={p.config.memoryPaths ?? ''}
              onChange={(e) => p.onChange({ memoryPaths: e.target.value || undefined })}
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={!!p.config.memoryIndex} onChange={(e) => p.onChange({ memoryIndex: e.target.checked || undefined })} /> Also include the index + list of all memory files
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={!!p.config.memoryGuest} onChange={(e) => p.onChange({ memoryGuest: e.target.checked || undefined })} /> Guest memory (when the robot is locked)
          </label>
          <label className="block space-y-1">
            <Label>Or only list a folder</Label>
            <input className="input text-xs" placeholder="conversations/" value={p.config.memoryList ?? ''} onChange={(e) => p.onChange({ memoryList: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Filled in, then the block only gives the paths of the files in that folder, one per line (for a For each). No model copies paths.</span>
          </label>
        </div>
      );
    case 'writeMemory':
      return (
        <div className="space-y-2">
          <div className="flex gap-1">
            {(['replace', 'append', 'move', 'delete'] as const).map((m) => (
              <button
                key={m}
                className={`flex-1 rounded-md border px-2 py-1.5 text-sm ${(p.config.memoryMode ?? 'replace') === m ? 'border-lime-500 bg-lime-500/15 text-lime-200' : 'border-[#30363d] text-slate-400'}`}
                onClick={() => p.onChange({ memoryMode: m })}
              >
                {m[0].toUpperCase() + m.slice(1)}
              </button>
            ))}
          </div>
          <label className="block space-y-1">
            <Label>{(p.config.memoryMode ?? 'replace') === 'move' ? 'Move from' : 'File path'}</Label>
            <input
              className="input text-xs"
              placeholder="topics/food/potatoes.md or {{inputs}} (empty = JSON {path,text} / {from,to} / {path,delete} from the block before it)"
              value={p.config.memoryPath ?? ''}
              onChange={(e) => p.onChange({ memoryPath: e.target.value || undefined })}
            />
          </label>
          {(p.config.memoryMode ?? 'replace') === 'move' && (
            <label className="block space-y-1">
              <Label>Move to</Label>
              <input className="input text-xs" placeholder="topics/garden/potatoes.md" value={p.config.memoryTo ?? ''} onChange={(e) => p.onChange({ memoryTo: e.target.value || undefined })} />
            </label>
          )}
          <label className="block space-y-1">
            <Label>Changed by</Label>
            <input className="input text-xs" placeholder="owner, or a character / job (e.g. {{vars.character}})" value={p.config.memoryBy ?? ''} onChange={(e) => p.onChange({ memoryBy: e.target.value || undefined })} />
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={!!p.config.memoryGuest} onChange={(e) => p.onChange({ memoryGuest: e.target.checked || undefined })} /> Guest memory (when the robot is locked)
          </label>
        </div>
      );
    case 'sayNow':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Say</Label>
            <input
              className="input text-xs"
              placeholder="e.g. I remember the potatoes… (empty = the text wired in). {{inputs}} / {{vars.x}} work."
              value={p.config.prompt ?? ''}
              onChange={(e) => p.onChange({ prompt: e.target.value || undefined })}
            />
            <span className="text-xs text-slate-500">Sent to the robot/app at once (while the workflow keeps running), then the input passes through.</span>
          </label>
        </div>
      );
    case 'runWorkflow':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Canvas to run</Label>
            <input className="input text-xs" placeholder="canvas id or name" value={p.config.canvas ?? ''} onChange={(e) => p.onChange({ canvas: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Starts it as a background job (shows in the robot&apos;s jobs). The question is the text wired in, or the prompt below.</span>
          </label>
          <label className="block space-y-1">
            <Label>Question (optional)</Label>
            <input className="input text-xs" placeholder="empty = the text wired in" value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
          <label className="block space-y-1">
            <Label>Job title</Label>
            <input className="input text-xs" placeholder="e.g. Build the bakery site" value={p.config.jobTitle ?? ''} onChange={(e) => p.onChange({ jobTitle: e.target.value || undefined })} />
          </label>
          <div className="flex gap-2">
            <label className="block flex-1 space-y-1">
              <Label>Character</Label>
              <input className="input text-xs" placeholder="e.g. ultron" value={p.config.jobCharacter ?? ''} onChange={(e) => p.onChange({ jobCharacter: e.target.value || undefined })} />
            </label>
            <label className="block w-24 space-y-1">
              <Label>Priority</Label>
              <input
                type="number"
                min={1}
                max={200}
                className="input text-xs"
                placeholder="100"
                value={p.config.jobPriority ?? ''}
                onChange={(e) => p.onChange({ jobPriority: e.target.value ? Math.min(200, Math.max(1, Math.round(Number(e.target.value)))) : undefined })}
              />
            </label>
            <label className="block w-24 space-y-1" title="How long the job may take, in minutes. 0 = no limit. Time it is paused doesn't count.">
              <Label>Minutes</Label>
              <input
                type="number"
                min={0}
                max={20160}
                className="input text-xs"
                placeholder="60"
                value={p.config.jobTimeLimitMin ?? ''}
                onChange={(e) => p.onChange({ jobTimeLimitMin: e.target.value ? Math.min(20160, Math.max(0, Math.round(Number(e.target.value)))) : undefined })}
              />
            </label>
          </div>
        </div>
      );
    case 'callWorkflow':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Workflow to call</Label>
            <input className="input text-xs" placeholder="workflow id or name" value={p.config.canvas ?? ''} onChange={(e) => p.onChange({ canvas: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Runs it here and waits for its answer, then passes it on. The question is the text wired in, or the prompt below. The run&apos;s vars pass along.</span>
          </label>
          <label className="block space-y-1">
            <Label>Question (optional)</Label>
            <input className="input text-xs" placeholder="empty = the text wired in. {{inputs}} / {{vars.x}} work." value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
        </div>
      );
    case 'save':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>File name</Label>
            <input
              className="input"
              placeholder="answer-{{date}}"
              value={p.config.fileName ?? ''}
              onChange={(e) => p.onChange({ fileName: e.target.value || undefined })}
            />
            <span className="text-xs text-slate-500">
              <code>{'{{date}}'}</code>, <code>{'{{question}}'}</code> and <code>{'{{vars.name}}'}</code> are filled in. Saved in the files folder under <code>outputs/</code>, never overwriting.
            </span>
          </label>
          <label className="block space-y-1">
            <Label>Format</Label>
            <Select className="input" value={p.config.format ?? 'auto'} onChange={(e) => p.onChange({ format: e.target.value as NodeConfig['format'] })}>
              <option value="auto">Auto — a website when the answer has HTML, otherwise Markdown</option>
              <option value="md">Markdown (.md)</option>
              <option value="txt">Text (.txt)</option>
              <option value="html">Website (.html) — previewable</option>
              <option value="json">JSON (.json)</option>
              <option value="csv">Spreadsheet (.csv)</option>
              <option value="code">Code — the code from the answer, right file type</option>
            </Select>
          </label>
        </div>
      );
    case 'image':
      return <ImageSettings {...p} />;
    case 'audioPrep':
      return (
        <div className="space-y-2">
          <p className="text-xs text-slate-400">Attach the recordings to the question (📎) and type the character, e.g. &quot;Jarvis&quot; — or send it as <code>{'{{vars.character}}'}</code>.</p>
          <label className="block space-y-1">
            <Label>Also every recording in this Files folder (optional)</Label>
            <input className="input" placeholder="uploads/jarvis" value={p.config.folder ?? ''} onChange={(e) => p.onChange({ folder: e.target.value || undefined })} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <Label>Shortest clip (s)</Label>
              <input className="input" type="number" min={1} max={30} value={p.config.minSec ?? 3} onChange={(e) => p.onChange({ minSec: Number(e.target.value) || undefined })} />
            </label>
            <label className="block space-y-1">
              <Label>Longest clip (s)</Label>
              <input className="input" type="number" min={3} max={60} value={p.config.maxSec ?? 15} onChange={(e) => p.onChange({ maxSec: Number(e.target.value) || undefined })} />
            </label>
          </div>
        </div>
      );
    case 'voiceDataset':
      return (
        <label className="block space-y-1">
          <Label>Voice dataset</Label>
          <input className="input" placeholder="hivebot-voice-{{vars.character}}" value={p.config.dataset ?? ''} onChange={(e) => p.onChange({ dataset: e.target.value || undefined })} />
          <span className="text-xs text-slate-500">Uses speech to text from Settings → Voice. A clip already in the dataset is skipped.</span>
        </label>
      );
    case 'voiceClone':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Voice</Label>
            <input className="input" placeholder="clone:{{vars.character}}" value={p.config.voice ?? ''} onChange={(e) => p.onChange({ voice: e.target.value || undefined })} />
          </label>
          <label className="block space-y-1">
            <Label>Clips it learns from</Label>
            <input className="input" type="number" min={1} max={6} value={p.config.count ?? 3} onChange={(e) => p.onChange({ count: Number(e.target.value) || undefined })} />
            <span className="text-xs text-slate-500">The cleanest clips of 6–12 seconds with the most words. The previous version of the voice is kept 7 days.</span>
          </label>
        </div>
      );
    case 'voiceTrain':
      return (
        <div className="space-y-2">
          <p className="text-xs text-amber-300">Not tested yet: it works only when Lab → Voices → &quot;Piper training (not tested yet)&quot; is on. Only use recordings you have permission for.</p>
          <label className="block space-y-1">
            <Label>Voice name</Label>
            <input className="input" placeholder="{{vars.character}}" value={p.config.voice ?? ''} onChange={(e) => p.onChange({ voice: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Becomes piper:&lt;name&gt;. Lowercase letters, digits, - and _.</span>
          </label>
          <label className="block space-y-1">
            <Label>Also every recording in this Files folder (optional)</Label>
            <input className="input" placeholder="uploads/jarvis" value={p.config.folder ?? ''} onChange={(e) => p.onChange({ folder: e.target.value || undefined })} />
          </label>
          <span className="text-xs text-slate-500">The block starts the training and goes on; Lab → Voices shows how far it is.</span>
        </div>
      );
    case 'checkPicture':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>What the pictures must show (optional)</Label>
            <input className="input" placeholder="Mew, a small pink cat-like pokemon" value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
          <label className="block space-y-1">
            <Label>Reference pictures (optional, one file path per line)</Label>
            <textarea className="input min-h-16" value={p.config.folder ?? ''} onChange={(e) => p.onChange({ folder: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">With references or a text each picture gets a score (CLIP similarity + tags). Runs on the GPU in its turn with ComfyUI.</span>
          </label>
        </div>
      );
    case 'speak':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Voice</Label>
            <input className="input" placeholder="clone:jarvis, bm_george, af_heart…" value={p.config.voice ?? ''} onChange={(e) => p.onChange({ voice: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Empty: the voice the block before it built. Names from Settings → Voice → Voices for apps (jarvis) work too.</span>
          </label>
          <label className="block space-y-1">
            <Label>Text (one sentence per line; empty = what is wired in)</Label>
            <textarea className="input min-h-20" value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
        </div>
      );
    case 'generate':
    case 'dataset':
    case 'train':
    case 'evaluate':
    case 'deploy':
      return <TrainSettings {...p} />;
    case 'homeassistant':
      return <HomeAssistantSettings {...p} />;
    case 'haDirect':
      return <HaDirectSettings {...p} />;
    case 'readProject':
    case 'writeFiles':
    case 'updateNotes':
    case 'git':
    case 'build':
      return <ProjectBlockSettings {...p} />;
    case 'shell':
      return (
        <div className="space-y-2">
          <Segmented
            value={p.config.shellKind ?? 'bash'}
            options={[
              ['bash', 'bash'],
              ['pwsh', 'PowerShell'],
            ]}
            onChange={(v) => p.onChange({ shellKind: v as 'bash' | 'pwsh' })}
          />
          <label className="block space-y-1">
            <Label>Commands</Label>
            <textarea
              className="input min-h-28 font-mono text-xs"
              placeholder={'go version\nGOOS=windows GOARCH=amd64 go build -o dist/hello.exe .\nxvfb-run -a wine dist/hello.exe'}
              value={p.config.commands ?? ''}
              onChange={(e) => p.onChange({ commands: e.target.value || undefined })}
            />
            <span className="text-xs text-slate-500">Empty: the commands the block before wrote (a ```bash block is fine). <code>{'{{inputs}}'}</code> and <code>{'{{vars.x}}'}</code> are filled in.</span>
          </label>
          <div className="space-y-1">
            <Label>Project (optional)</Label>
            <ProjectPicker value={p.config.project} onChange={(project) => p.onChange({ project })} />
            <span className="text-xs text-slate-500">Its files are copied into the sandbox; dist/, out/ or build/ come back into the project (an .exe too).</span>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            Time limit
            <input className="input w-24 py-0.5 text-xs" type="number" min={5} max={3600} placeholder="120" value={p.config.timeoutSec ?? ''} onChange={(e) => p.onChange({ timeoutSec: e.target.value ? Number(e.target.value) : undefined })} />
            seconds
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={p.config.network !== false} onChange={(e) => p.onChange({ network: e.target.checked ? undefined : false })} />
            Network (off blocks downloads through a proxy; best effort)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.keepFiles} onChange={(e) => p.onChange({ keepFiles: e.target.checked || undefined })} />
            Keep the sandbox's files for the next run
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.failOnError} onChange={(e) => p.onChange({ failOnError: e.target.checked || undefined })} />
            Fail the block when a command fails (else the output goes on with its exit code)
          </label>
          <p className="rounded-md bg-lime-950/30 p-2 text-xs text-lime-200/90">
            Runs as a separate user in /data/sandbox, without HiveMind&apos;s data or secrets. Has bash, PowerShell, git, node/npm, python3, Go, .NET 8, gcc, zip/7z, Wine and xvfb-run.
            Disk wipes, mounts, Docker and ssh to the LAN are refused.
          </p>
        </div>
      );
    case 'agent': {
      const ALL = ['readMemory', 'writeMemory', 'search', 'listProjects', 'createProject', 'readProject', 'writeFiles', 'shell', 'browser', 'workflow', 'runWorkflow', 'jobs', 'askCharacter', 'askTeam', 'models', 'sayNow', 'pause'];
      const tools = p.config.agentTools ?? ['readMemory', 'search', 'sayNow'];
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Task</Label>
            <textarea className="input min-h-20 text-xs" placeholder="Empty: the text wired in. {{inputs}}, {{question}}, {{vars.x}} are filled in." value={p.config.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
          </label>
          <label className="block space-y-1">
            <Label>Tool set</Label>
            <Select className="input text-xs" value={p.config.agentToolSet ?? ''} onChange={(e) => p.onChange({ agentToolSet: (e.target.value || undefined) as NodeConfig['agentToolSet'] })}>
              <option value="">Default (everything in HiveBot&apos;s own workflows, else the tools below)</option>
              <option value="chat">Everything the chat has (files, sites, pictures, 3D, workflows…)</option>
              <option value="own">Only the tools below</option>
            </Select>
            <p className="text-xs text-slate-500">
              Everything: the chat agent does the task in a HiveBot chat, where you can follow it. Locked or guest talks, hidden workflows and limited tokens keep the tools below.
            </p>
          </label>
          <div className="space-y-1">
            <Label>Tools it may use</Label>
            <div className="flex flex-wrap gap-1">
              {ALL.map((t) => (
                <button
                  key={t}
                  className={`rounded-md border px-2 py-0.5 text-xs ${tools.includes(t) ? 'border-pink-400 bg-pink-400/15 text-pink-100' : 'border-[#30363d] text-slate-500'}`}
                  onClick={() => p.onChange({ agentTools: tools.includes(t) ? tools.filter((x) => x !== t) : [...tools, t] })}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          {tools.includes('writeMemory') && (
            <label className="block space-y-1">
              <Label>Memory files it may write (optional)</Label>
              <textarea
                className="input font-mono text-xs"
                rows={2}
                placeholder={'empty: any file. One per line, e.g.\nprompts/lessons.md\nnotes/ (a whole folder)'}
                value={p.config.agentWritePaths ?? ''}
                onChange={(e) => p.onChange({ agentWritePaths: e.target.value || undefined })}
              />
            </label>
          )}
          <div className="flex flex-wrap gap-3 text-xs text-slate-300">
            <label className="flex items-center gap-1">
              At most
              <input className="input w-16 py-0.5 text-xs" type="number" min={0} max={10000} placeholder="12" value={p.config.maxSteps ?? ''} onChange={(e) => p.onChange({ maxSteps: e.target.value ? Number(e.target.value) : undefined })} />
              steps
            </label>
            <label className="flex items-center gap-1">
              and
              <input className="input w-16 py-0.5 text-xs" type="number" min={0} max={20160} placeholder="20" value={p.config.maxMinutes ?? ''} onChange={(e) => p.onChange({ maxMinutes: e.target.value ? Number(e.target.value) : undefined })} />
              minutes
            </label>
            <span className="self-center text-slate-500">0 = no limit</span>
          </div>
          {(tools.includes('askCharacter') || tools.includes('askTeam')) && (
            <label className="block space-y-1">
              <Label>Teammates answer through</Label>
              <input className="input text-xs" placeholder="hivebot (the canvas, with vars.character = the teammate)" value={p.config.agentAskCanvas ?? ''} onChange={(e) => p.onChange({ agentAskCanvas: e.target.value || undefined })} />
            </label>
          )}
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.agentLog} onChange={(e) => p.onChange({ agentLog: e.target.checked || undefined })} />
            Put the list of steps under the answer
          </label>
          {tools.includes('browser') && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={!!p.config.agentInternet} onChange={(e) => p.onChange({ agentInternet: e.target.checked || undefined })} />
              Let the browser tool open the internet (still pauses before pay/order/buy)
            </label>
          )}
          <p className="rounded-md bg-pink-950/30 p-2 text-xs text-pink-200/90">
            Every step shows on the block and in the run. It asks you (pause) before paying, ordering, sending or pushing to GitHub. Pick a model that follows JSON well (a 7B+ model or a cloud model).
          </p>
        </div>
      );
    }
    case 'workflow':
      return (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1">
            {(['list', 'models', 'create', 'update', 'run', 'delete'] as const).map((m) => (
              <button
                key={m}
                className={`rounded-md border px-2 py-1 text-xs ${(p.config.wfOp ?? 'list') === m ? 'border-sky-400 bg-sky-400/15 text-sky-100' : 'border-[#30363d] text-slate-400'}`}
                onClick={() => p.onChange({ wfOp: m })}
              >
                {m}
              </button>
            ))}
          </div>
          <label className="block space-y-1">
            <Label>Workspace (character)</Label>
            <input className="input text-xs" placeholder="{{vars.character}}" value={p.config.workspace ?? ''} onChange={(e) => p.onChange({ workspace: e.target.value || undefined })} />
          </label>
          {!['list', 'models'].includes(p.config.wfOp ?? 'list') && (
            <label className="block space-y-1">
              <Label>Workflow id</Label>
              <input className="input text-xs" placeholder={'hivebot-ws-ultron-1 (empty: {"id": …} from the block before)'} value={p.config.canvas ?? ''} onChange={(e) => p.onChange({ canvas: e.target.value || undefined })} />
            </label>
          )}
          {p.config.wfOp === 'run' && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={!!p.config.background} onChange={(e) => p.onChange({ background: e.target.checked || undefined })} />
              Start it as a background job (don&apos;t wait for its answer)
            </label>
          )}
          {(p.config.wfOp === 'create' || p.config.wfOp === 'update') && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              Delete after
              <input className="input w-20 py-0.5 text-xs" type="number" min={1} max={365} placeholder="7" value={p.config.ttlDays ?? ''} onChange={(e) => p.onChange({ ttlDays: e.target.value ? Number(e.target.value) : undefined })} />
              days without a run
            </label>
          )}
          <p className="rounded-md bg-sky-950/30 p-2 text-xs text-sky-200/90">
            Only in the character&apos;s own folder “HiveBot · Name workspace”, with ids hivebot-ws-name-…. Create/update take the graph JSON from the block before; problems come back as text so the model can fix it.
          </p>
        </div>
      );
    case 'browser':
      return (
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.browserTest} onChange={(e) => p.onChange({ browserTest: e.target.checked || undefined })} />
            Test the whole project: every page, every button, console errors, broken links, a screenshot per page
          </label>
          {!p.config.browserTest && (
            <label className="block space-y-1">
              <Label>Steps (one per line)</Label>
              <textarea
                className="input min-h-28 font-mono text-xs"
                placeholder={'goto /index.html\nclick Shop\nscreenshot shop\nconsole\nlinks'}
                value={p.config.commands ?? ''}
                onChange={(e) => p.onChange({ commands: e.target.value || undefined })}
              />
              <span className="text-xs text-slate-500">
                goto, click (text or #selector), type #field text, press Enter, wait 500, screenshot name, text, console, links. Empty: the list the block before wrote.
              </span>
            </label>
          )}
          <div className="space-y-1">
            <Label>Project {p.config.browserTest ? '' : '(optional: /page.html opens its preview)'}</Label>
            <ProjectPicker value={p.config.project} onChange={(project) => p.onChange({ project })} />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!p.config.internet} onChange={(e) => p.onChange({ internet: e.target.checked || undefined })} />
            May open sites on the internet (else only HiveMind, the project preview and localhost)
          </label>
          <label className="block space-y-1">
            <Label>Engine</Label>
            <select className="input text-xs" value={p.config.browserEngine ?? 'chromium'} onChange={(e) => p.onChange({ browserEngine: e.target.value === 'obscura' ? 'obscura' : undefined })}>
              <option value="chromium">Chromium (renders like a real browser)</option>
              <option value="obscura">Obscura (light and fast; sites on the internet only)</option>
            </select>
            <span className="text-xs text-slate-500">Pages on this machine, a project and the test mode always use Chromium.</span>
          </label>
          <p className="rounded-md bg-lime-950/30 p-2 text-xs text-lime-200/90">
            Never clicks pay / order / buy / confirm unless a Pause right before this block was approved. Screenshots go to Files and can be read by a model that sees pictures.
          </p>
        </div>
      );
    case 'pause':
      return <PauseSettings {...p} />;
    case 'foreach':
      return <ForeachSettings {...p} />;
    case 'webhook':
      return <WebhookSettings {...p} />;
    case 'discord':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>Webhook URL</Label>
            <input className="input text-xs" placeholder="https://discord.com/api/webhooks/…" value={p.config.url ?? ''} onChange={(e) => p.onChange({ url: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Discord channel → Edit channel → Integrations → Webhooks → Copy URL. Anyone with this URL can post, so keep the workflow private.</span>
          </label>
          <label className="block space-y-1">
            <Label>Message</Label>
            <textarea className="input min-h-20 text-xs" placeholder="{{input}}" value={p.config.body ?? ''} onChange={(e) => p.onChange({ body: e.target.value || undefined })} />
            <TemplateHelp />
          </label>
        </div>
      );
    default:
      return null;
  }
}

const SIZES: [string, number, number][] = [
  ['Square', 1024, 1024],
  ['Portrait', 832, 1216],
  ['Landscape', 1216, 832],
  ['Small (fast)', 768, 768],
];

/** Image models need sizes in multiples of 8; very small or huge sizes give bad pictures or run out of memory. */
const fitSize = (v: number) => Math.min(2048, Math.max(256, Math.round((Number.isFinite(v) ? v : 1024) / 8) * 8));

/** Any width × height, applied when you leave the field or press Enter; ⇄ swaps them. */
function CustomSize({ width, height, onChange }: { width: number; height: number; onChange: (w: number, h: number) => void }) {
  const [w, setW] = useState(String(width));
  const [h, setH] = useState(String(height));
  useEffect(() => {
    setW(String(width));
    setH(String(height));
  }, [width, height]);
  const apply = () => {
    const nw = fitSize(Number(w));
    const nh = fitSize(Number(h));
    setW(String(nw));
    setH(String(nh));
    if (nw !== width || nh !== height) onChange(nw, nh);
  };
  const preset = SIZES.some(([, a, b]) => a === width && b === height);
  const mp = ((width * height) / 1e6).toFixed(2);
  return (
    <div className={`mt-1 flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs ${preset ? 'border-[#30363d]' : 'border-fuchsia-500 bg-fuchsia-500/10'}`}>
      <span className="text-slate-400">Custom</span>
      <input
        className="input w-20 px-2 py-0.5 text-xs"
        inputMode="numeric"
        aria-label="Width"
        value={w}
        onChange={(e) => setW(e.target.value.replace(/\D/g, ''))}
        onBlur={apply}
        onKeyDown={(e) => e.key === 'Enter' && apply()}
      />
      <span className="text-slate-500">×</span>
      <input
        className="input w-20 px-2 py-0.5 text-xs"
        inputMode="numeric"
        aria-label="Height"
        value={h}
        onChange={(e) => setH(e.target.value.replace(/\D/g, ''))}
        onBlur={apply}
        onKeyDown={(e) => e.key === 'Enter' && apply()}
      />
      <button className="rounded px-1.5 text-slate-400 hover:bg-[#21262d] hover:text-slate-200" title="Swap width and height" aria-label="Swap width and height" onClick={() => onChange(height, width)}>
        ⇄
      </button>
      <span className={`ml-auto ${width * height > 1.6e6 ? 'text-amber-300' : 'text-slate-500'}`} title="Bigger pictures take longer and need more GPU memory">
        {mp} MP
      </span>
    </div>
  );
}

/** Image block: size, quality, LoRA (ComfyUI), what not to draw, and an optional fixed prompt. */
function ImageSettings(p: Props) {
  const c = p.config;
  const [loras, setLoras] = useState<string[] | null>(null);
  const [loraQ, setLoraQ] = useState('');
  const providerId = c.model?.providerId;
  const isComfy = p.providers.find((x) => x.id === providerId)?.preset === 'comfyui';
  useEffect(() => {
    if (!providerId || !isComfy) return setLoras(null);
    api<string[]>(`/api/providers/${providerId}/loras`, { quiet: true }).then(setLoras).catch(() => setLoras([]));
  }, [providerId, isComfy]);
  const shownLoras = (loras ?? []).filter((l) => l.toLowerCase().includes(loraQ.toLowerCase())).slice(0, 60);

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label>Size</Label>
        <div className="grid grid-cols-2 gap-1">
          {SIZES.map(([name, w, h]) => (
            <button
              key={name}
              className={`rounded-md border px-2 py-1 text-xs ${(c.width ?? 1024) === w && (c.height ?? 1024) === h ? 'border-fuchsia-500 bg-fuchsia-500/15 text-fuchsia-100' : 'border-[#30363d] text-slate-400'}`}
              onClick={() => p.onChange({ width: w, height: h })}
            >
              {name} · {w}×{h}
            </button>
          ))}
        </div>
        <CustomSize width={c.width ?? 1024} height={c.height ?? 1024} onChange={(width, height) => p.onChange({ width, height })} />
      </div>
      <div className="space-y-1">
        <Label>Pictures per run</Label>
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <button
              key={n}
              className={`flex-1 rounded-md border py-1 text-xs transition-colors ${(c.batch ?? 1) === n ? 'border-fuchsia-500 bg-fuchsia-500/15 text-fuchsia-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'}`}
              onClick={() => p.onChange({ batch: n === 1 ? undefined : n })}
            >
              {n}
            </button>
          ))}
        </div>
        {(c.batch ?? 1) > 1 && <span className="text-xs text-slate-500">One job makes all {c.batch} at once (more GPU memory and time); you get every picture.</span>}
      </div>
      {isComfy && (
        <label className="block space-y-1">
          <Label>Folder in ComfyUI</Label>
          <input
            className="w-full rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1 text-sm text-slate-200"
            placeholder="the workflow's name"
            value={c.saveFolder ?? ''}
            onChange={(e) => p.onChange({ saveFolder: e.target.value || undefined })}
          />
          <span className="text-xs text-slate-500">
            A kept copy goes to output/HiveMind/{c.saveFolder?.trim() || '<workflow name>'}/ (only with "Keep a copy in ComfyUI's output folder" on). Sub-folders with /, e.g. DM/characters.
          </span>
        </label>
      )}
      {isComfy && (
        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Steps: {c.steps ?? 'auto'}</span>
            <input type="range" className="w-full" min={4} max={50} value={c.steps ?? 25} onChange={(e) => p.onChange({ steps: Number(e.target.value) })} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Guidance: {c.cfg ?? 'auto'}</span>
            <input type="range" className="w-full" min={1} max={12} step={0.5} value={c.cfg ?? 6} onChange={(e) => p.onChange({ cfg: Number(e.target.value) })} />
          </label>
          {(c.steps !== undefined || c.cfg !== undefined) && (
            <button className="col-span-2 text-left text-xs text-indigo-400 hover:underline" onClick={() => p.onChange({ steps: undefined, cfg: undefined })}>
              Back to automatic (fast models get few steps automatically)
            </button>
          )}
        </div>
      )}
      {isComfy && loras && (
        <div className="space-y-1">
          <Label>
            LoRAs {c.lora && <span className="font-normal text-fuchsia-300">· {[c.lora, ...(c.loras ?? []).map((l) => l.name)].map((n) => n.split('/').pop()).join(' + ')}</span>}
          </Label>
          <input className="input py-1 text-xs" placeholder={`Search ${loras.length} LoRAs…`} value={loraQ} onChange={(e) => setLoraQ(e.target.value)} />
          {loraQ && (
            <div className="max-h-40 overflow-y-auto rounded-md border border-[#30363d]">
              {shownLoras.map((l) => (
                <button key={l} className="block w-full truncate px-2 py-1 text-left text-xs hover:bg-[#21262d]" onClick={() => (p.onChange(!c.lora ? { lora: l } : l === c.lora || c.loras?.some((x) => x.name === l) ? {} : { loras: [...(c.loras ?? []), { name: l, strength: 1 }] }), setLoraQ(''))}>
                  {l}
                </button>
              ))}
            </div>
          )}
          {c.lora && (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-slate-400">Strength {c.loraStrength ?? 1}</span>
              <input type="range" className="flex-1" min={0} max={1.5} step={0.05} value={c.loraStrength ?? 1} onChange={(e) => p.onChange({ loraStrength: Number(e.target.value) })} />
              <button
                className="text-red-400"
                onClick={() => {
                  const [next, ...rest] = c.loras ?? [];
                  p.onChange(next ? { lora: next.name, loraStrength: next.strength, loras: rest.length ? rest : undefined } : { lora: undefined, loraStrength: undefined });
                }}
              >
                remove
              </button>
            </div>
          )}
          {(c.loras ?? []).map((l, i) => (
            <div key={l.name} className="space-y-0.5 text-xs">
              <div className="truncate text-fuchsia-300">+ {l.name.split('/').pop()}</div>
              <div className="flex items-center gap-2">
                <span className="text-slate-400">Strength {l.strength ?? 1}</span>
                <input
                  type="range"
                  className="flex-1"
                  min={-2}
                  max={2}
                  step={0.05}
                  value={l.strength ?? 1}
                  onChange={(e) => p.onChange({ loras: (c.loras ?? []).map((x, j) => (j === i ? { ...x, strength: Number(e.target.value) } : x)) })}
                />
                <button className="text-red-400" onClick={() => p.onChange({ loras: (c.loras ?? []).filter((_, j) => j !== i).length ? (c.loras ?? []).filter((_, j) => j !== i) : undefined })}>
                  remove
                </button>
              </div>
            </div>
          ))}
          {c.lora && <p className="text-[11px] text-slate-500">Search again to add more LoRAs (style, lighting, detail); they are used in this order.</p>}
        </div>
      )}
      <label className="block space-y-1">
        <Label>Prompt (optional)</Label>
        <textarea
          className="input min-h-16 text-xs"
          placeholder="Empty = draw what the block before wrote. Or e.g. watercolor of {{question}}"
          value={c.prompt ?? ''}
          onChange={(e) => p.onChange({ prompt: e.target.value || undefined })}
        />
      </label>
      <label className="block space-y-1">
        <Label>Don’t draw</Label>
        <input className="input text-xs" placeholder="lowres, blurry, watermark, text" value={c.negative ?? ''} onChange={(e) => p.onChange({ negative: e.target.value || undefined })} />
      </label>
    </div>
  );
}

/** A list of models for Debate / Vote: remove any, add more. */
function ModelList(p: Props & { title: string; min: number }) {
  const list = p.config.models ?? [];
  const [adding, setAdding] = useState(list.length < p.min);
  const set = (models: ModelRef[]) => p.onChange({ models });
  return (
    <div className="space-y-1.5">
      <Label>
        {p.title} {p.min > 0 && <span className="font-normal text-slate-500">(at least {p.min})</span>}
      </Label>
      {list.map((m, i) => (
        <div key={`${m.providerId}|${m.model}|${i}`} className="flex items-center gap-2 rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1.5 text-sm">
          <span className="min-w-0 flex-1 truncate" title={m.model}>
            {m.model}
          </span>
          <button className="text-slate-500 hover:text-red-400" aria-label="Remove model" onClick={() => set(list.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      {adding ? (
        <ModelPicker
          key={`${p.nodeId}-${list.length}`}
          models={p.models}
          providers={p.providers}
          onChange={(m) => {
            set([...list, m]);
            setAdding(list.length + 1 < p.min);
          }}
        />
      ) : (
        <button className="btn-ghost w-full" onClick={() => setAdding(true)}>
          + Add a model
        </button>
      )}
    </div>
  );
}

const MAX_CHARS = 200_000;

/** Reads a text or PDF file in the browser and keeps its text in the block. */
function FileLoader(p: Props) {
  const [busy, setBusy] = useState(false);
  const [folder, setFolder] = useState<{ path: string; kind: string }[]>([]);
  useEffect(() => {
    api<{ path: string; kind: string }[]>('/api/files', { quiet: true })
      .then((l) => setFolder(l.filter((f) => f.kind === 'text' || f.kind === 'pdf' || f.kind === 'html')))
      .catch(() => {});
  }, []);
  const load = async (file: File) => {
    setBusy(true);
    try {
      let text: string;
      if (file.name.toLowerCase().endsWith('.pdf')) {
        // Loaded only when needed: the PDF reader is big.
        const pdfjs = await import('pdfjs-dist');
        const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
        pdfjs.GlobalWorkerOptions.workerSrc = worker;
        const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
        const pages: string[] = [];
        for (let i = 1; i <= doc.numPages; i++) {
          const content = await (await doc.getPage(i)).getTextContent();
          pages.push(content.items.map((it) => ('str' in it ? it.str : '')).join(' '));
        }
        text = pages.join('\n\n');
      } else {
        text = await file.text();
      }
      text = text.replace(/\u0000/g, '').trim();
      if (!text) throw new Error('No text found in this file (a scanned PDF has only images)');
      if (text.length > MAX_CHARS) {
        toast(`Only the first ${MAX_CHARS / 1000}k characters of ${file.name} are used`, 'info');
        text = text.slice(0, MAX_CHARS);
      }
      p.onChange({ text, fileName: file.name });
    } catch (err) {
      toast(`Could not read ${file.name}: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      {folder.length > 0 && (
        <Select
          className="input text-xs"
          value=""
          onChange={async (e) => {
            const path = e.target.value;
            if (!path) return;
            const blob = await (await fetch(`/api/files/raw?path=${encodeURIComponent(path)}`)).blob();
            load(new File([blob], path.split('/').pop()!));
          }}
        >
          <option value="">Take a file from the files folder…</option>
          {folder.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </Select>
      )}
      <label className="flex cursor-pointer items-center justify-center rounded-md border border-dashed border-[#30363d] px-3 py-4 text-sm text-slate-300 hover:border-teal-500">
        <input type="file" className="hidden" accept=".txt,.md,.csv,.json,.log,.xml,.html,.pdf,text/*,application/pdf" onChange={(e) => e.target.files?.[0] && load(e.target.files[0])} />
        {busy ? 'Reading…' : p.config.fileName ? `Replace ${p.config.fileName}` : 'Choose a file (txt, md, csv, json, PDF)'}
      </label>
      {p.config.text && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-400">
            {p.config.fileName} · {p.config.text.length.toLocaleString()} characters
          </summary>
          <pre className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap text-slate-400">{p.config.text.slice(0, 3000)}</pre>
        </details>
      )}
    </div>
  );
}

const TemplateHelp = () => (
  <span className="text-xs text-slate-500">
    <code>{'{{input}}'}</code> = what is wired in (or the question), <code>{'{{question}}'}</code>, <code>{'{{inputs}}'}</code> = all wired-in answers. In JSON
    they are escaped for you.
  </span>
);

/** Shows whether a JSON template is valid (with the placeholders filled by sample text). */
function JsonHint({ text }: { text?: string }) {
  if (!text?.trim() || !/^\s*(\[|\{(?!\{))/.test(text)) return null;
  try {
    JSON.parse(text.replace(/\{\{\s*(input|question|inputs)\s*\}\}/g, 'x'));
    return <span className="text-xs text-emerald-400">Valid JSON</span>;
  } catch (err) {
    return <span className="text-xs text-red-400">Not valid JSON: {(err as Error).message}</span>;
  }
}

/** Home Assistant block: read entity states or call a service. Entities come from your Home Assistant. */
function HomeAssistantSettings(p: Props) {
  const c = p.config;
  const op = c.haOp ?? 'state';
  const [entities, setEntities] = useState<{ id: string; name: string; state: string }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ id: string; name: string; state: string }[]>('/api/homeassistant/entities', { quiet: true })
      .then(setEntities)
      .catch((err) => setError((err as Error).message));
  }, []);
  const services = [...new Set((entities ?? []).map((e) => e.id.split('.')[0]))].sort();
  return (
    <div className="space-y-2">
      {error && <p className="rounded-md bg-red-950/40 p-2 text-xs text-red-300">{error}</p>}
      <div className="flex gap-1">
        {(['state', 'service', 'assist', 'devices'] as const).map((m) => (
          <button
            key={m}
            className={`flex-1 rounded-md border px-2 py-1.5 text-sm ${op === m ? 'border-sky-400 bg-sky-400/15 text-sky-100' : 'border-[#30363d] text-slate-400'}`}
            onClick={() => p.onChange({ haOp: m })}
          >
            {m === 'state' ? 'Read states' : m === 'service' ? 'Call a service' : m === 'assist' ? 'Ask (Assist)' : 'My devices'}
          </button>
        ))}
      </div>
      <datalist id={`ha-entities-${p.nodeId}`}>
        {(entities ?? []).map((e) => (
          <option key={e.id} value={e.id}>
            {e.name} ({e.state})
          </option>
        ))}
      </datalist>
      {op === 'devices' ? (
        <>
          <label className="block space-y-1">
            <Label>Only these kinds (empty: all that can be switched)</Label>
            <input className="input text-xs" placeholder="light switch lock cover climate" value={c.entities ?? ''} onChange={(e) => p.onChange({ entities: e.target.value || undefined })} />
          </label>
          <p className="text-xs text-slate-500">
            Lists this house&apos;s devices with their names and states (lights, switches, locks, covers, climate …), read live from Home Assistant on every run.
            Wire it into the model that turns a spoken request into a service call, so it knows the real entity ids.
          </p>
        </>
      ) : op === 'assist' ? (
        <>
          <label className="block space-y-1">
            <Label>Language</Label>
            <input className="input text-xs" placeholder="en" value={c.haLanguage ?? ''} onChange={(e) => p.onChange({ haLanguage: e.target.value || undefined })} />
          </label>
          <p className="text-xs text-slate-500">
            The text wired in (or the question) goes to Home Assistant&apos;s Assist, like you would say it to HA: &quot;turn on the kitchen lights&quot;. HA does it and its answer
            (&quot;Turned on the lights&quot;) is this block&apos;s output; when HA doesn&apos;t understand, the block fails with HA&apos;s words.
          </p>
        </>
      ) : op === 'state' ? (
        <>
          <label className="block space-y-1">
            <Label>Entities</Label>
            <textarea
              className="input min-h-16 text-xs"
              placeholder={'sensor.living_room_temperature\nweather.home'}
              value={c.entities ?? ''}
              onChange={(e) => p.onChange({ entities: e.target.value || undefined })}
            />
          </label>
          <input
            className="input py-1 text-xs"
            list={`ha-entities-${p.nodeId}`}
            placeholder={entities ? `Add one of ${entities.length} entities…` : 'Add an entity…'}
            onChange={(e) => {
              if (!entities?.some((x) => x.id === e.target.value)) return;
              p.onChange({ entities: [c.entities?.trim(), e.target.value].filter(Boolean).join('\n') });
              e.target.value = '';
            }}
          />
          <p className="text-xs text-slate-500">Passes the states on as text, e.g. to a model that answers “Is it warm inside?”.</p>
        </>
      ) : (
        <>
          <label className="block space-y-1">
            <Label>Service</Label>
            <input className="input text-xs" list={`ha-services-${p.nodeId}`} placeholder="light.turn_on" value={c.service ?? ''} onChange={(e) => p.onChange({ service: e.target.value || undefined })} />
            <datalist id={`ha-services-${p.nodeId}`}>
              {services.flatMap((d) => ['turn_on', 'turn_off', 'toggle'].map((a) => <option key={`${d}.${a}`} value={`${d}.${a}`} />))}
            </datalist>
          </label>
          <label className="block space-y-1">
            <Label>Data (JSON)</Label>
            <textarea
              className="input min-h-24 font-mono text-xs"
              placeholder={'{"entity_id": "light.kitchen", "brightness_pct": 60}\nor for a message: {"message": "{{input}}"}'}
              value={c.body ?? ''}
              onChange={(e) => p.onChange({ body: e.target.value || undefined })}
            />
            <JsonHint text={c.body} />
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.haShort} onChange={(e) => p.onChange({ haShort: e.target.checked || undefined })} />
            Answer with one short sentence of the new state (“Kitchen lamp is off now.”), for voice
          </label>
          <TemplateHelp />
        </>
      )}
    </div>
  );
}

/** Home Assistant (direct): read entity states or call a service, straight from the block's own settings — no model. */
function HaDirectSettings(p: Props) {
  const c = p.config;
  const op = c.haOp === 'service' ? 'service' : 'state';
  const [entities, setEntities] = useState<{ id: string; name: string; state: string }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ id: string; name: string; state: string }[]>('/api/homeassistant/entities', { quiet: true })
      .then(setEntities)
      .catch((err) => setError((err as Error).message));
  }, []);
  const services = [...new Set((entities ?? []).map((e) => e.id.split('.')[0]))].sort();
  return (
    <div className="space-y-2">
      {error && <p className="rounded-md bg-red-950/40 p-2 text-xs text-red-300">{error}</p>}
      <div className="flex gap-1">
        {(['state', 'service'] as const).map((m) => (
          <button
            key={m}
            className={`flex-1 rounded-md border px-2 py-1.5 text-sm ${op === m ? 'border-sky-400 bg-sky-400/15 text-sky-100' : 'border-[#30363d] text-slate-400'}`}
            onClick={() => p.onChange({ haOp: m })}
          >
            {m === 'state' ? 'Read states' : 'Call a service'}
          </button>
        ))}
      </div>
      <datalist id={`had-entities-${p.nodeId}`}>
        {(entities ?? []).map((e) => (
          <option key={e.id} value={e.id}>
            {e.name} ({e.state})
          </option>
        ))}
      </datalist>
      <label className="block space-y-1">
        <Label>{op === 'state' ? 'Entities to read' : 'Entities (entity_id for the service)'}</Label>
        <textarea
          className="input min-h-16 text-xs"
          placeholder={op === 'state' ? 'sensor.living_room_temperature\nweather.home' : 'light.kitchen'}
          value={c.entities ?? ''}
          onChange={(e) => p.onChange({ entities: e.target.value || undefined })}
        />
      </label>
      <input
        className="input py-1 text-xs"
        list={`had-entities-${p.nodeId}`}
        placeholder={entities ? `Add one of ${entities.length} entities…` : 'Add an entity…'}
        onChange={(e) => {
          if (!entities?.some((x) => x.id === e.target.value)) return;
          p.onChange({ entities: [c.entities?.trim(), e.target.value].filter(Boolean).join('\n') });
          e.target.value = '';
        }}
      />
      {op === 'state' ? (
        <p className="text-xs text-slate-500">Passes the states on as text, e.g. to a model that answers “Is it warm inside?”.</p>
      ) : (
        <>
          <label className="block space-y-1">
            <Label>Service</Label>
            <input className="input text-xs" list={`had-services-${p.nodeId}`} placeholder="light.turn_on" value={c.service ?? ''} onChange={(e) => p.onChange({ service: e.target.value || undefined })} />
            <datalist id={`had-services-${p.nodeId}`}>
              {services.flatMap((d) => ['turn_on', 'turn_off', 'toggle'].map((a) => <option key={`${d}.${a}`} value={`${d}.${a}`} />))}
            </datalist>
          </label>
          <label className="block space-y-1">
            <Label>Extra data (JSON, optional)</Label>
            <textarea
              className="input min-h-16 font-mono text-xs"
              placeholder={'{"brightness_pct": 60}'}
              value={c.body ?? ''}
              onChange={(e) => p.onChange({ body: e.target.value || undefined })}
            />
            <JsonHint text={c.body} />
            <span className="text-xs text-slate-500">entity_id comes from the Entities above; extra data (brightness, temperature…) goes here.</span>
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.haShort} onChange={(e) => p.onChange({ haShort: e.target.checked || undefined })} />
            Answer with one short sentence of the new state (“Kitchen lamp is off now.”), for voice
          </label>
          <TemplateHelp />
        </>
      )}
    </div>
  );
}

/** Deep search: the source, sites per round, the total, rounds, and who decides what to do next. */
function DeepSearchSettings(p: Props) {
  const c = p.config;
  const deciders = p.models.filter((m) => m.kind === 'decision');
  const num = (key: 'pageBatch' | 'maxPages' | 'maxRounds', label: string, min: number, max: number, def: number) => (
    <label className="block space-y-1">
      <span className="text-xs text-slate-400">
        {label}: {c[key] ?? def}
      </span>
      <input type="range" className="w-full" min={min} max={max} value={c[key] ?? def} onChange={(e) => p.onChange({ [key]: Number(e.target.value) })} />
    </label>
  );
  return (
    <div className="space-y-2">
      <label className="block space-y-1">
        <Label>Search with</Label>
        <Select className="input text-xs" value={c.source ?? 'duckduckgo'} onChange={(e) => p.onChange({ source: e.target.value as NodeConfig['source'] })}>
          {SEARCH_SOURCES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
        <span className="text-xs text-slate-500">DuckDuckGo can go several pages deep; the others give one page of results.</span>
      </label>
      {num('pageBatch', 'Sites read each round', 1, 10, 5)}
      {num('maxPages', 'Sites in all, at most', 1, 40, 15)}
      {num('maxRounds', 'Rounds per search, at most', 1, 8, 4)}
      <label className="block space-y-1">
        <Label>Who decides after each round</Label>
        <Select
          className="input text-xs"
          value={c.decider ? `${c.decider.providerId}|${c.decider.model}` : ''}
          onChange={(e) => {
            const [providerId, ...rest] = e.target.value.split('|');
            p.onChange({ decider: e.target.value ? { providerId, model: rest.join('|') } : undefined });
          }}
        >
          <option value="">This block's own model</option>
          {deciders.map((m) => (
            <option key={`${m.providerId}|${m.model}`} value={`${m.providerId}|${m.model}`}>
              {m.name} (decision model)
            </option>
          ))}
        </Select>
        <span className="text-xs text-slate-500">After each round: enough, more sites, many more sites, or search with other words (the block's model writes the new words).</span>
      </label>
      <label className="flex items-start gap-2 text-xs text-slate-300">
        <input type="checkbox" className="mt-0.5" checked={!!c.searchList} onChange={(e) => p.onChange({ searchList: e.target.checked || undefined })} />
        <span>
          <span className="font-semibold">Look up a list</span>
          <span className="block text-slate-500">The text wired in lists several things to research (one per line, or {'{"research": [...]}'}); the sites are shared out over them.</span>
        </span>
      </label>
    </div>
  );
}

/** Webhook / HTTP block: method, URL, headers and a body template. */
function WebhookSettings(p: Props) {
  const c = p.config;
  const method = c.method ?? 'POST';
  return (
    <div className="space-y-2">
      <div className="flex gap-1">
        <Select className="input w-28 shrink-0 text-xs" value={method} onChange={(e) => p.onChange({ method: e.target.value as NodeConfig['method'] })}>
          {HTTP_METHODS.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </Select>
        <input className="input text-xs" placeholder="https://example.com/hook?q={{question}}" value={c.url ?? ''} onChange={(e) => p.onChange({ url: e.target.value || undefined })} />
      </div>
      <label className="block space-y-1">
        <Label>Headers</Label>
        <textarea
          className="input min-h-12 font-mono text-xs"
          placeholder={'Authorization: Bearer …\nX-Source: HiveMind'}
          value={c.headers ?? ''}
          onChange={(e) => p.onChange({ headers: e.target.value || undefined })}
        />
        <span className="text-xs text-slate-500">One per line. Headers are saved in the workflow (and its exports).</span>
      </label>
      {method !== 'GET' && (
        <label className="block space-y-1">
          <Label>Body</Label>
          <textarea
            className="input min-h-20 font-mono text-xs"
            placeholder={'{"text": "{{input}}", "question": "{{question}}"}'}
            value={c.body ?? ''}
            onChange={(e) => p.onChange({ body: e.target.value || undefined })}
          />
          <JsonHint text={c.body} />
        </label>
      )}
      <TemplateHelp />
      <p className="text-xs text-slate-500">The response is passed on (JSON pretty-printed). An error status stops the block and shows up in Problems.</p>
    </div>
  );
}

const TYPE_HELP: Record<string, string> = {
  noul: 'yes / no → a probability',
  choice: 'pick one option → probability per option',
  score: 'a level on your scale, low → high',
  box: 'where something is in the picture wired in (TypeSafe Jev 1.14)',
};

/** Decide block: what it reads, how sure it must be, and the questions as cards. */
function DecideSettings(p: Props) {
  const c = p.config;
  const qs = c.questions ?? [];
  const set = (questions: DecideQuestion[]) => p.onChange({ questions });
  const edit = (i: number, patch: Partial<DecideQuestion>) => set(qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const threshold = c.threshold ?? 0.6;
  return (
    <div className="space-y-3">
      <label className="block space-y-1">
        <Label>State (what it reads)</Label>
        <textarea
          className="input min-h-14 text-xs"
          placeholder="Empty = the text wired in, else the question. Or e.g. Comment: {{question}}"
          value={c.state ?? ''}
          onChange={(e) => p.onChange({ state: e.target.value || undefined })}
        />
      </label>
      <label className="block space-y-1">
        <span className="text-xs text-slate-400">
          Sure enough at <span className="font-mono text-indigo-200">{Math.round(threshold * 100)}%</span> — under it a yes/no is “no”, a choice takes “fallback” or its safe option
        </span>
        <input type="range" className="w-full" min={0.3} max={0.95} step={0.05} value={threshold} onChange={(e) => p.onChange({ threshold: Number(e.target.value) })} />
      </label>
      <label className="flex items-start gap-2 text-xs text-slate-300">
        <input type="checkbox" className="mt-0.5" checked={!!c.questionsFromInput} onChange={(e) => p.onChange({ questionsFromInput: e.target.checked || undefined })} />
        <span>
          <span className="font-semibold">Questions written by the block before</span>
          <span className="block text-slate-500">
            An AI model wires in {'{"questions": [{"name", "type": "choice", "instructions", "options": [...]}]}'}; this block answers them. No questions: it passes at once.
          </span>
        </span>
      </label>
      <div className="space-y-2" hidden={!!c.questionsFromInput}>
        <Label>Questions</Label>
        {qs.map((q, i) => (
          <div key={i} className="hm-pop space-y-1.5 rounded-lg border border-indigo-900/60 bg-indigo-950/20 p-2">
            <div className="flex gap-1">
              <input className="input py-1 text-xs font-semibold" placeholder="name, e.g. spam" value={q.name} onChange={(e) => edit(i, { name: e.target.value })} />
              <Select className="input w-24 shrink-0 py-1 text-xs" value={q.type} onChange={(e) => edit(i, { type: e.target.value as DecideQuestion['type'] })}>
                {DECISION_TYPES.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </Select>
              <button className="px-1 text-slate-500 hover:text-red-400" aria-label="Remove question" onClick={() => set(qs.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
            <input className="input py-1 text-xs" placeholder="The question, e.g. Is this comment spam?" value={q.instructions} onChange={(e) => edit(i, { instructions: e.target.value })} />
            <p className="text-[11px] text-slate-500">{TYPE_HELP[q.type]}</p>
            {q.type === 'choice' && (
              <div className="space-y-1">
                {(q.options ?? []).map((o, j) => (
                  <div key={j} className="flex items-center gap-1">
                    <input
                      type="radio"
                      title="Safe option: taken when the model is unsure and there is no fallback branch"
                      checked={q.safe === o.name && !!o.name}
                      onChange={() => edit(i, { safe: o.name })}
                    />
                    <input
                      className="input w-24 shrink-0 py-0.5 text-xs"
                      placeholder="option"
                      value={o.name}
                      onChange={(e) => edit(i, { options: (q.options ?? []).map((x, k) => (k === j ? { ...x, name: e.target.value } : x)) })}
                    />
                    <input
                      className="input py-0.5 text-xs"
                      placeholder="what it means"
                      value={o.description ?? ''}
                      onChange={(e) => edit(i, { options: (q.options ?? []).map((x, k) => (k === j ? { ...x, description: e.target.value || undefined } : x)) })}
                    />
                    <button className="px-1 text-slate-500 hover:text-red-400" aria-label="Remove option" onClick={() => edit(i, { options: (q.options ?? []).filter((_, k) => k !== j) })}>
                      ✕
                    </button>
                  </div>
                ))}
                <button className="text-xs text-indigo-300 hover:underline" onClick={() => edit(i, { options: [...(q.options ?? []), { name: '' }] })}>
                  + option
                </button>
                <p className="text-[11px] text-slate-500">◉ = the safe option when it is unsure.</p>
              </div>
            )}
            {q.type === 'score' && (
              <textarea
                className="input min-h-14 text-xs"
                placeholder={'One level per line, lowest first:\nNegative\nNeutral\nPositive'}
                value={(q.levels ?? []).join('\n')}
                onChange={(e) => edit(i, { levels: e.target.value.split('\n') })}
              />
            )}
          </div>
        ))}
        <button className="btn-ghost w-full" onClick={() => set([...qs, { name: `q${qs.length + 1}`, type: 'noul', instructions: '' }])}>
          + Add a question
        </button>
      </div>
      <p className="rounded-md bg-indigo-950/30 p-2 text-xs text-indigo-200/90">
        Branches: name the blocks wired after it <b>yes</b> / <b>no</b> (first yes/no question), an option of the first choice question, <b>fallback</b>, or{' '}
        <code>question: answer</code>. Only the winning branch runs; blocks with other names always run. The answers go on as JSON.
      </p>
    </div>
  );
}

/** A row of two or three buttons, one selected. */
function Segmented({ value, options, onChange }: { value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <div className="flex gap-1 rounded-lg bg-[#0d1117] p-0.5">
      {options.map(([v, label]) => (
        <button
          key={v}
          className={`flex-1 rounded-md px-2 py-1.5 text-xs transition-colors ${value === v ? 'bg-indigo-500/25 font-semibold text-indigo-100 shadow-[0_0_0_1px_#6366f1]' : 'text-slate-400 hover:text-slate-200'}`}
          onClick={() => onChange(v)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

const TIER_HINT: Record<string, string> = {
  small: 'trivial: sums, short facts, greetings — e.g. a local Ollama model',
  medium: 'everyday: explanations, summaries, simple code — e.g. Groq or Gemini free',
  large: 'hard: proofs, multi-step reasoning, bug hunting — e.g. Claude',
  local: 'optional: private or home questions that stay on this machine',
};

/** LLM block: a fixed model, or "Auto (Jev router)" with a model per size. */
function AutoSettings(p: Props) {
  const auto = p.config.auto;
  const decisions = p.models.filter((m) => m.kind === 'decision');
  return (
    <div className="space-y-2">
      <Segmented
        value={auto ? 'auto' : 'fixed'}
        options={[
          ['fixed', 'One model'],
          ['auto', 'Auto (Jev router) ⚡'],
        ]}
        onChange={(v) => {
          if (v === 'fixed') return p.onChange({ auto: undefined });
          // Sensible sizes to start from: the smallest local model, a free cloud one, a paid one.
          const d = decisions[0];
          const ref = (m?: ModelInfo) => m && { providerId: m.providerId, model: m.model };
          const text = p.models.filter((m) => !m.kind);
          const local = text.filter((m) => (m.sizeBytes ?? 0) > 50e6).sort((a, b) => a.sizeBytes! - b.sizeBytes!);
          const freeCloud = text.find((m) => m.free && m.sizeBytes === undefined);
          const paid = text.find((m) => !m.free);
          p.onChange({
            auto: {
              ...(d && { decider: ref(d) }),
              small: ref(local[0] ?? freeCloud),
              medium: p.config.model ?? ref(freeCloud ?? local.at(-1)),
              large: ref(paid ?? local.at(-1) ?? freeCloud),
            },
          });
        }}
      />
      {auto && (
        <div className="hm-pop space-y-2 rounded-lg border border-indigo-900/60 bg-indigo-950/20 p-2">
          <p className="text-xs text-slate-400">
            A decision model reads each question and picks the size of model it needs; when it is under {Math.round((p.config.threshold ?? 0.6) * 100)}% sure it goes one size up.
          </p>
          <div className="space-y-1">
            <Label>Decides the size</Label>
            <ModelPicker key={`${p.nodeId}-decider`} kind="decision" models={p.models} providers={p.providers} value={auto.decider} onChange={(decider) => p.onChange({ auto: { ...auto, decider } })} />
            {!decisions.length && <span className="text-xs text-amber-300">No decision models yet: add TypeSafe (Jev) or Ollama decision models in Settings → Providers.</span>}
          </div>
          {(['small', 'medium', 'large', 'local'] as const).map((t) => (
            <div key={t} className="space-y-1">
              <div className="flex items-center gap-2">
                <Label>{t}</Label>
                <span className="truncate text-[11px] text-slate-500">{TIER_HINT[t]}</span>
                {auto[t] && (
                  <button className="ml-auto text-[11px] text-slate-500 hover:text-red-400" onClick={() => p.onChange({ auto: { ...auto, [t]: undefined } })}>
                    clear
                  </button>
                )}
              </div>
              <ModelPicker key={`${p.nodeId}-${t}`} models={p.models} providers={p.providers} value={auto[t]} onChange={(m) => p.onChange({ auto: { ...auto, [t]: m } })} />
            </div>
          ))}
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Sure enough at {Math.round((p.config.threshold ?? 0.6) * 100)}%</span>
            <input type="range" className="w-full" min={0.3} max={0.95} step={0.05} value={p.config.threshold ?? 0.6} onChange={(e) => p.onChange({ threshold: Number(e.target.value) })} />
          </label>
        </div>
      )}
    </div>
  );
}

/** Judge / Vote: score every answer with a decision model first (fast pre-ranking). */
function JevScoreOption(p: Props) {
  const on = !!p.config.jevScore;
  const first = p.models.find((m) => m.kind === 'decision');
  return (
    <div className="space-y-1.5 rounded-lg border border-[#30363d] p-2.5">
      <label className="flex items-start gap-2 text-xs text-slate-300">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={on}
          disabled={!on && !first}
          onChange={(e) => p.onChange({ jevScore: e.target.checked && first ? { providerId: first.providerId, model: first.model } : undefined })}
        />
        <span>
          <span className="font-semibold">Score with Jev first ⚡</span>
          <span className="block text-slate-500">
            {p.kind === 'judge'
              ? 'Every answer gets a quality score (~0.1 s each); the judge reads them best first, with the scores.'
              : 'Every answer gets a quality score; with no voters the best score wins, with voters it breaks ties.'}
            {!first && ' Add a decision provider in Settings first.'}
          </span>
        </span>
      </label>
      {on && <ModelPicker key={`${p.nodeId}-jev`} kind="decision" models={p.models} providers={p.providers} value={p.config.jevScore} onChange={(jevScore) => p.onChange({ jevScore })} />}
    </div>
  );
}

/** Generate examples, Add to dataset, Train, Evaluate, Deploy: which dataset, how many, and what to train. */
function TrainSettings(p: Props) {
  const c = p.config;
  const [datasets, setDatasets] = useState<{ id: string; name: string; items: number; kind: string }[]>([]);
  const [bases, setBases] = useState<{ id: string; name: string; note: string }[]>([]);
  const [hardware, setHardware] = useState<{ name: string; label: string; usdPerHour: number }[]>([]);
  useEffect(() => {
    api<{ id: string; name: string; items: number; kind: string }[]>('/api/datasets', { quiet: true }).then(setDatasets).catch(() => {});
    if (p.kind === 'train') {
      api<{ bases: { id: string; name: string; note: string }[] }>('/api/lab/train', { quiet: true }).then((o) => setBases(o.bases)).catch(() => {});
      api<{ hardware: { name: string; label: string; usdPerHour: number }[] }>('/api/hf', { quiet: true }).then((h) => setHardware(h.hardware)).catch(() => {});
    }
  }, [p.kind]);
  // A picture dataset trains a LoRA in ComfyUI on one of its checkpoints; the others a language model.
  const pictures = datasets.find((d) => d.name.toLowerCase() === (c.dataset ?? '').toLowerCase())?.kind === 'image';
  const comfys = p.providers.filter((x) => x.kind === 'comfyui' && x.enabled);
  const checkpoints = p.models.filter((m) => m.kind === 'image' && comfys.some((x) => x.id === m.providerId));
  const listId = `datasets-${p.nodeId}`;
  const ollamas = p.providers.filter((x) => x.kind === 'ollama' && x.enabled);
  const datasetField = p.kind !== 'deploy' && (
    <label className="block space-y-1">
      <Label>Dataset</Label>
      <input className="input" list={listId} placeholder="e.g. My writing style" value={c.dataset ?? ''} onChange={(e) => p.onChange({ dataset: e.target.value || undefined })} />
      <datalist id={listId}>
        {datasets.map((d) => (
          <option key={d.id} value={d.name}>
            {d.items} examples
          </option>
        ))}
      </datalist>
      <span className="text-xs text-slate-500">
        {p.kind === 'evaluate' ? 'Test examples come from here.' : 'Made when it doesn’t exist yet.'} <code>{'{{vars.name}}'}</code> works. See and review it in Lab → Datasets.
      </span>
    </label>
  );
  switch (p.kind) {
    case 'generate':
      return (
        <div className="space-y-2">
          <label className="block space-y-1">
            <Label>What should the examples be about?</Label>
            <textarea className="input min-h-24 text-xs" value={c.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">Describe the task and the style of the answers. Text wired in is added as {'{{inputs}}'}.</span>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Examples to write: {c.count ?? 10}</span>
            <input type="range" className="w-full" min={1} max={200} value={c.count ?? 10} onChange={(e) => p.onChange({ count: Number(e.target.value) })} />
          </label>
          {datasetField}
          <label className="block space-y-1">
            <Label>Kind of examples</Label>
            <Select className="input text-xs" value={c.datasetKind === 'decision' ? 'decision' : 'text'} onChange={(e) => p.onChange({ datasetKind: e.target.value === 'decision' ? 'decision' : undefined })}>
              <option value="text">Text / chat — question and ideal answer</option>
              <option value="decision">Decision — a text and the right option (to train a decision model)</option>
            </Select>
          </label>
          {c.datasetKind === 'decision' && <TeachQuestion {...p} />}
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.review} onChange={(e) => p.onChange({ review: e.target.checked || undefined })} /> Let me review them first
          </label>
        </div>
      );
    case 'dataset':
      return (
        <div className="space-y-2">
          {datasetField}
          <label className="block space-y-1">
            <Label>Kind of dataset (when it's made)</Label>
            <Select className="input text-xs" value={c.datasetKind ?? 'text'} onChange={(e) => p.onChange({ datasetKind: e.target.value === 'text' ? undefined : (e.target.value as 'decision' | 'image') })}>
              <option value="text">Text / chat — question in, answer out</option>
              <option value="decision">Decision — the answer is an option key (set the question in Lab → Datasets)</option>
              <option value="image">Pictures — wire in an Image block; its prompt is the caption</option>
            </Select>
          </label>
          <label className="block space-y-1">
            <Label>Input of the example</Label>
            <input className="input text-xs" placeholder="{{question}}" value={c.prompt ?? ''} onChange={(e) => p.onChange({ prompt: e.target.value || undefined })} />
            <span className="text-xs text-slate-500">The answer wired in becomes the output.</span>
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.review} onChange={(e) => p.onChange({ review: e.target.checked || undefined })} /> Put new examples in the review queue
          </label>
        </div>
      );
    case 'train':
      return (
        <div className="space-y-2">
          {datasetField}
          {pictures ? (
            <>
              <label className="block space-y-1">
                <Label>Checkpoint to train the LoRA on (ComfyUI)</Label>
                <Select className="input text-xs" value={c.trainBase ?? ''} onChange={(e) => p.onChange({ trainBase: e.target.value })}>
                  <option value="">Pick a checkpoint (SDXL fits a 16 GB GPU)</option>
                  {checkpoints.map((m) => (
                    <option key={m.model} value={m.model}>
                      {m.model}
                    </option>
                  ))}
                </Select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <Label>Trigger word</Label>
                  <input className="input text-xs" placeholder="e.g. grim man" value={c.trainTrigger ?? ''} onChange={(e) => p.onChange({ trainTrigger: e.target.value || undefined })} />
                </label>
                <label className="space-y-1">
                  <Label>Steps (empty = auto)</Label>
                  <input className="input text-xs" type="number" min={10} max={5000} value={c.trainSteps ?? ''} onChange={(e) => p.onChange({ trainSteps: e.target.value ? Number(e.target.value) : undefined })} />
                </label>
              </div>
            </>
          ) : (
            <label className="block space-y-1">
              <Label>Base model</Label>
              <Select className="input text-xs" value={c.trainBase ?? ''} onChange={(e) => p.onChange({ trainBase: e.target.value })}>
                {!bases.some((b) => b.id === c.trainBase) && c.trainBase && <option value={c.trainBase}>{c.trainBase}</option>}
                {bases.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} — {b.note}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <label className="block space-y-1">
            <Label>New model name</Label>
            <input className="input text-xs" placeholder="my-model:v1" value={c.trainName ?? ''} onChange={(e) => p.onChange({ trainName: e.target.value.toLowerCase().replace(/\s+/g, '-') || undefined })} />
          </label>
          <label className="block space-y-1" hidden={pictures}>
            <Label>Put it on</Label>
            <Select className="input text-xs" value={c.trainTarget ?? ''} onChange={(e) => p.onChange({ trainTarget: e.target.value || undefined })}>
              <option value="">{ollamas[0]?.name ?? 'Ollama'} (default)</option>
              {ollamas.slice(1).map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Rounds over the data (epochs): {c.epochs ?? 2}</span>
            <input type="range" className="w-full" min={1} max={5} value={c.epochs ?? 2} onChange={(e) => p.onChange({ epochs: Number(e.target.value) })} />
          </label>
          {!pictures && (
            <div className="space-y-1">
              <Label>Train on</Label>
              <Select className="input text-xs" value={c.trainFlavor ?? ''} onChange={(e) => p.onChange({ trainFlavor: e.target.value || undefined })}>
                <option value="">This server&apos;s GPU (free)</option>
                {hardware.map((h) => (
                  <option key={h.name} value={h.name}>
                    Hugging Face · {h.label} · ${h.usdPerHour.toFixed(2)}/h
                  </option>
                ))}
              </Select>
              {c.trainFlavor && (
                <label className="flex items-center gap-2 text-xs text-slate-300">
                  Start only when it costs at most $
                  <input className="input w-20 py-1 text-xs" type="number" min={0} step={0.5} value={c.trainMaxUsd ?? ''} onChange={(e) => p.onChange({ trainMaxUsd: e.target.value ? Number(e.target.value) : undefined })} />
                </label>
              )}
              {hardware.length === 0 && <span className="text-xs text-slate-500">Connect Hugging Face in Settings to rent a bigger GPU.</span>}
            </div>
          )}
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.trainWait} onChange={(e) => p.onChange({ trainWait: e.target.checked || undefined })} /> Wait until it&apos;s ready (so the next blocks can use the
            new model)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={!!c.nightly} onChange={(e) => p.onChange({ nightly: e.target.checked || undefined })} /> Only in the training window (Settings → Training): it
            waits until then and pauses when the window closes
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            Only train when there are at least
            <input
              className="input w-20 py-1 text-xs"
              type="number"
              min={0}
              placeholder="0"
              value={c.minNewExamples ?? ''}
              onChange={(e) => p.onChange({ minNewExamples: Number(e.target.value) > 0 ? Math.floor(Number(e.target.value)) : undefined })}
            />
            new examples since this model was last trained
          </label>
          <p className="text-xs text-slate-500">
            Training waits for the GPU and runs in the background; follow, pause or cancel it in Lab → New model. The block passes on JSON:{' '}
            <code>{'{status: "started" | "done" | "skipped", model, jobId, examples}'}</code>. A scheduled run trains in the training window anyway.
          </p>
        </div>
      );
    case 'evaluate':
      return (
        <div className="space-y-2">
          <ModelList {...p} title="Models to test" min={1} />
          {datasetField}
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Test examples: {c.count ?? 5}</span>
            <input type="range" className="w-full" min={1} max={50} value={c.count ?? 5} onChange={(e) => p.onChange({ count: Number(e.target.value) })} />
          </label>
        </div>
      );
    case 'deploy':
      return (
        <label className="block space-y-1">
          <Label>Workflows to update</Label>
          <input className="input text-xs" placeholder="dnd-*" value={c.canvasPattern ?? ''} onChange={(e) => p.onChange({ canvasPattern: e.target.value || undefined })} />
          <span className="text-xs text-slate-500">Workflow ids: <code>dnd-*</code> means every workflow whose id starts with dnd-; or ids separated by commas. Their AI model blocks get the model above.</span>
        </label>
      );
    default:
      return null;
  }
}

/** Generate examples for a decision model: the question it learns, its kind and its options. */
function TeachQuestion(p: Props) {
  const q = p.config.questions?.[0] ?? { name: 'answer', type: 'choice' as const, instructions: '' };
  const set = (patch: Partial<typeof q>) => p.onChange({ questions: [{ ...q, ...patch }] });
  const lines = q.type === 'score' ? (q.levels ?? []).join('\n') : (q.options ?? []).map((o) => (o.description ? `${o.name}: ${o.description}` : o.name)).join('\n');
  const parse = (text: string) => {
    const rows = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (q.type === 'score') return set({ levels: rows });
    set({ options: rows.map((l) => (l.includes(':') ? { name: l.slice(0, l.indexOf(':')).trim(), description: l.slice(l.indexOf(':') + 1).trim() } : { name: l })) });
  };
  return (
    <div className="space-y-1.5 rounded-md border border-[#30363d] p-2">
      <input className="input text-xs" placeholder="The question, e.g. How does the customer feel?" value={q.instructions} onChange={(e) => set({ instructions: e.target.value })} />
      <Select className="input text-xs" value={q.type} onChange={(e) => set({ type: e.target.value as typeof q.type })}>
        <option value="choice">Choice — one of the options</option>
        <option value="noul">Yes / no</option>
        <option value="score">Score — levels low → high</option>
      </Select>
      {q.type !== 'noul' && (
        <textarea
          className="input min-h-16 text-xs"
          placeholder={q.type === 'score' ? 'One level per line, lowest first' : 'One option per line: key: description'}
          defaultValue={lines}
          onBlur={(e) => parse(e.target.value)}
        />
      )}
      <span className="text-xs text-slate-500">The dataset gets this question; the teacher writes texts and their right answers.</span>
    </div>
  );
}
