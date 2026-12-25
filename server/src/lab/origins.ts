// R185: where each dataset's examples come from, in plain words, and what is needed to train with it.
// Only counts and names of the owner's own things; hidden workflows are never named.
import type { Dataset, DatasetOrigin, DatasetSource } from '@hivemind/shared';
import { db } from '../db/index.js';
import { DM_DATASET, listDatasets } from './datasets.js';
import { datasetSources } from './hfImport.js';

/** Fewer ready examples than this: training is refused unless it is a test run. */
export const MIN_TRAIN = 20;
/** Fewer than this: training works, but the model learns little. */
export const GOOD_TRAIN = 200;

export interface SizeAdvice {
  level: 'refuse' | 'warn' | 'ok';
  text: string;
}

/** The honest word on a number of text examples. Under 20 only a test run may start. */
export function sizeAdvice(n: number, testRun = false): SizeAdvice {
  if (n < 1) return { level: 'refuse', text: 'Nothing to learn from yet.' };
  if (n < MIN_TRAIN)
    return testRun
      ? { level: 'warn', text: `Test run with ${n} example${n === 1 ? '' : 's'}: it checks that training works, the model learns next to nothing.` }
      : { level: 'refuse', text: `Only ${n} example${n === 1 ? '' : 's'}: at least ${MIN_TRAIN} are needed (tick "Test run" to try anyway).` };
  if (n < GOOD_TRAIN) return { level: 'warn', text: `${n} examples: it will learn a little. ${GOOD_TRAIN} or more makes a real difference.` };
  return { level: 'ok', text: `${n} examples: enough to learn from.` };
}

/** What an item source means, in words. */
const SOURCE_TEXT: Record<DatasetSource, string> = {
  thumbs: '👍 on answers in chats and workflows',
  upload: 'Uploaded files',
  manual: 'Typed in by hand',
  huggingface: 'Imported from Hugging Face',
  generated: 'Written by a teacher model in a workflow',
  block: "A workflow's Add-to-dataset block",
  lab: 'Build an AI (chats, memory, bots, apps)',
};

/** Apps that asked HiveMind over the API ("API: <token name>"), with their answers and the last time. */
export function appSources(ownerId: string): { source: string; label: string; runs: number; lastAt: string }[] {
  const rows = db
    .prepare(
      "SELECT source, COUNT(*) AS runs, MAX(started_at) AS lastAt FROM runs WHERE owner_id = ? AND source LIKE '%: %' AND final IS NOT NULL AND status = 'done' GROUP BY source ORDER BY runs DESC",
    )
    .all(ownerId) as { source: string; runs: number; lastAt: string }[];
  return rows.map((r) => ({ ...r, label: appLabel(r.source) }));
}

/** "API: dm" → 'App with API token "dm"'; other sources (Schedule…) stay as they are. */
export function appLabel(source: string): string {
  const m = /^(API|\/v1): (.+)$/.exec(source);
  if (!m) return source;
  return `App with API token "${m[2]}"${m[1] === '/v1' ? ' (OpenAI-style /v1)' : ''}`;
}

/** Names of the owner's workflows (not hidden) whose blocks write into this dataset. */
function workflowsFor(ownerId: string, name: string): string[] {
  const quoted = JSON.stringify(name);
  const needle = `%${quoted.slice(1, -1).replace(/[%_]/g, '')}%`;
  const rows = db.prepare('SELECT name, graph FROM canvases WHERE owner_id = ? AND hidden = 0 AND graph LIKE ? LIMIT 20').all(ownerId, needle) as { name: string; graph: string }[];
  return rows
    .filter((r) => r.graph.includes(quoted))
    .map((r) => r.name)
    .slice(0, 5);
}

const GROUP: Record<Dataset['kind'], DatasetOrigin['group']> = { text: 'text', image: 'pictures', voice: 'voices', decision: 'decisions' };

/** The origin of one dataset: sources with counts, last added, use and what is missing. */
export function originOf(ownerId: string, d: Dataset): DatasetOrigin {
  const rows = db.prepare('SELECT source, COUNT(*) AS n, MAX(at) AS last FROM dataset_items WHERE dataset_id = ? GROUP BY source ORDER BY n DESC').all(d.id) as {
    source: DatasetSource;
    n: number;
    last: string;
  }[];
  const madeByBuild = !!d.description?.startsWith('Made from:');
  const from: string[] = [];
  for (const r of rows) {
    let text = SOURCE_TEXT[r.source] ?? r.source;
    if (r.source === 'huggingface') {
      const repos = datasetSources(d.id).map((s) => s.repo);
      if (repos.length) text = `Hugging Face: ${repos.slice(0, 3).join(', ')}`;
    } else if (r.source === 'block' || r.source === 'generated') {
      const wf = workflowsFor(ownerId, d.name);
      if (wf.length) text += ` (workflow ${wf.map((w) => `"${w}"`).join(', ')})`;
    } else if (r.source === 'lab' && !madeByBuild) text = 'The Lab simulator (older)';
    else if (r.source === 'upload' && d.kind === 'image') text = 'Pictures from Files';
    from.push(`${text}: ${r.n}`);
  }
  if (madeByBuild) from.push(d.description!.slice(0, 200));
  const lastAt = rows.map((r) => r.last).sort().at(-1);
  const group = GROUP[d.kind];
  let note: string | undefined;
  if (d.name === DM_DATASET) {
    const apps = appSources(ownerId).filter((a) => /^(API|\/v1): /.test(a.source));
    note =
      'The app DungeonMind fills this dataset with its good DM turns, but only in its nightly training job: turn that on in DungeonMind (Trainer page, nightly training).' +
      (apps.length
        ? ` Meanwhile you can train on what apps already asked over the API: Build an AI → Apps (${apps
            .slice(0, 3)
            .map((a) => `${a.label}: ${a.runs} answers, last ${a.lastAt.slice(0, 16)}`)
            .join('; ')}).`
        : ' Meanwhile Build an AI → Apps can use DungeonMind’s API answers directly, once it has asked something.');
    if (!rows.length) from.push('The app DungeonMind over the API: nothing received yet');
  }
  const uses =
    group === 'text'
      ? 'Teach a text AI (Build an AI).'
      : group === 'pictures'
        ? 'Teach a picture style or a person (LoRA, Pictures tab).'
        : group === 'voices'
          ? 'Make a speaking voice or recognise who talks (Voices tab).'
          : 'Teach a small model to make one decision (Build an AI → From one dataset).';
  const need = group === 'pictures' ? 10 : group === 'voices' ? 1 : MIN_TRAIN;
  let missing: string | undefined;
  if (d.items < need) {
    const how =
      d.name === DM_DATASET
        ? 'turn on the nightly training in DungeonMind, or use Build an AI → Apps'
        : group === 'pictures'
          ? 'add pictures in the Pictures tab'
          : group === 'voices'
            ? 'record or upload clips in the Voices tab'
            : rows.some((r) => r.source === 'thumbs')
              ? 'press 👍 under more good answers, or upload a file'
              : 'upload a file (txt, jsonl, csv), import from Hugging Face, or press 👍 under good answers';
    missing =
      group === 'pictures'
        ? `${d.items} picture${d.items === 1 ? '' : 's'}: 10 to 30 good ones work best — ${how}.`
        : `${d.items} ready, ${need} or more needed to train — ${how}.`;
  }
  if (d.pending) missing = `${missing ? `${missing} ` : ''}${d.pending} wait${d.pending === 1 ? 's' : ''} for review: accept them to use them.`;
  return {
    group,
    from,
    ...(lastAt && { lastAt }),
    uses,
    ...(missing && { missing }),
    ...(note && { note }),
    trainIn: group === 'text' ? 'build' : group === 'pictures' ? 'pictures' : group === 'voices' ? 'voices' : 'model',
    ready: d.items >= need,
  };
}

/** Every dataset of the owner, each with its origin. */
export function datasetsOverview(ownerId: string, allow: (name: string) => boolean = () => true): Dataset[] {
  return listDatasets(ownerId)
    .filter((d) => allow(d.name))
    .map((d) => ({ ...d, origin: originOf(ownerId, d) }));
}
