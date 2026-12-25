// R185: a before/after test for Build an AI. Three examples are put aside when the dataset is made (left out of the
// training when there are enough); after training the base model and the new model get the same three questions,
// and the answers are shown side by side next to the expected one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../db/index.js';
import type { NewItem } from './datasets.js';
import { LAB_DIR } from './train.js';

const DIR = join(LAB_DIR, 'compare');
/** Held out only when this many examples remain for training; with fewer, the test questions were also trained on. */
const HOLD_OUT_FROM = 40;
const QUESTIONS = 3;

export interface CompareSet {
  /** The model picked in Build an AI (as Ollama names it) and its server. */
  baseModel: string;
  baseProviderId: string;
  /** True when these examples were not trained on. */
  heldOut: boolean;
  examples: { input: string; output: string; system?: string }[];
}

/** Splits off the test questions: evenly spread, removed from training only when enough examples are left. */
export function holdOut(items: NewItem[]): { train: NewItem[]; test: CompareSet['examples']; heldOut: boolean } {
  if (!items.length) return { train: items, test: [], heldOut: false };
  const n = Math.min(QUESTIONS, items.length);
  const step = items.length / n;
  const at = new Set(Array.from({ length: n }, (_, i) => Math.floor(i * step + step / 2)));
  const test = [...at].map((i) => ({ input: String(items[i].input ?? ''), output: String(items[i].output ?? ''), ...(items[i].system && { system: items[i].system }) }));
  const heldOut = items.length - n >= HOLD_OUT_FROM;
  return { train: heldOut ? items.filter((_, i) => !at.has(i)) : items, test, heldOut };
}

const fileOf = (datasetId: string) => join(DIR, `${datasetId.replace(/[^A-Za-z0-9_-]/g, '')}.json`);

export function saveCompareSet(datasetId: string, set: CompareSet) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(fileOf(datasetId), JSON.stringify(set));
}

export function compareSetOf(datasetId: string): CompareSet | undefined {
  const f = fileOf(datasetId);
  if (!existsSync(f)) return undefined;
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as CompareSet;
  } catch {
    return undefined;
  }
}

/** Asks one model one question; resolves to its answer text. */
export type Ask = (providerId: string, model: string, prompt: string, system?: string) => Promise<string>;

export interface CompareResult {
  base: string;
  trained: string;
  heldOut: boolean;
  rows: { question: string; expected: string; base: string; trained: string }[];
}

const bad = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/** The three questions to the base and to the new model (one after another, so the GPU is not asked twice at once). */
export async function compareJob(ownerId: string, jobId: string, ask: Ask, mayUse: (providerId: string, model: string) => boolean = () => true): Promise<CompareResult> {
  const job = db.prepare('SELECT name, provider_id, dataset_id, state, kind FROM lab_trains WHERE id = ? AND owner_id = ?').get(jobId, ownerId) as
    | { name: string; provider_id: string; dataset_id: string | null; state: string; kind: string | null }
    | undefined;
  if (!job) throw bad('Job not found', 404);
  if (job.state !== 'done') throw bad('The model is not ready yet', 409);
  const set = job.dataset_id ? compareSetOf(job.dataset_id) : undefined;
  if (!set?.examples.length) throw bad('This job has no saved test questions (only Build an AI saves them)', 404);
  if (!mayUse(set.baseProviderId, set.baseModel)) throw bad(`You may not use ${set.baseModel}`, 403);
  const answer = (provider: string, model: string, e: CompareSet['examples'][number]) =>
    ask(provider, model, e.input, e.system).then(
      (t) => t.trim().slice(0, 4000),
      (err: Error) => `(no answer: ${err.message.slice(0, 200)})`,
    );
  const rows: CompareResult['rows'] = [];
  for (const e of set.examples) {
    const base = await answer(set.baseProviderId, set.baseModel, e);
    const trained = await answer(job.provider_id, job.name, e);
    rows.push({ question: e.input.slice(-2000), expected: e.output.slice(0, 4000), base, trained });
  }
  return { base: set.baseModel, trained: job.name, heldOut: set.heldOut, rows };
}

/** The real Ask: one non-streamed chat on an Ollama server (the URL comes from the user's own provider settings). */
export function ollamaAsk(urlOf: (providerId: string) => string | undefined, timeoutMs = 180_000): Ask {
  return async (providerId, model, prompt, system) => {
    const url = urlOf(providerId);
    if (!url) throw new Error('That Ollama server is gone');
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as { message?: { content?: string }; error?: string };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data.message?.content ?? '';
  };
}
