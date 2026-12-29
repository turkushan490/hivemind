import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId } from '../crypto.js';
import { logError } from '../errors.js';
import { classifyMessage, friendlyMessage, retryLine, withRetries } from '../services/download.js';
import { colibriAvailable, colibriModelsDir, deleteModel, folderBytes, installedModels, isInstalled, loadedModels, ramBudgetBytes, setRamNeedLookup, validModelName, weightFolders } from './engine.js';

/** One entry of colibri's own catalog (c/setup_catalog.py) against this container's RAM and disk. */
export interface CatalogModel {
  id: string;
  name: string;
  family: string;
  repo: string;
  download_gb: number;
  ram_min_gb: number;
  ram_good_gb: number;
  dense_gb: number;
  runs: string;
  summary: string;
  status: 'good' | 'tight' | 'needs-ram' | 'needs-disk' | 'unsupported';
  fits: boolean;
  reason: string;
  recommended: boolean;
  license_note: string;
  size_class: 'small' | 'large';
  installed: boolean;
  downloaded_bytes: number;
}

export interface ColibriJob {
  id: string;
  kind: 'download' | 'gguf';
  model: string;
  label: string;
  state: 'running' | 'done' | 'error' | 'cancelled';
  doneBytes: number;
  totalBytes: number;
  file?: string;
  error?: string;
  startedAt: number;
  /** Not running and not in the list: what is on the disk of it (Delete frees this). */
  diskBytes?: number;
}

/** The bridge script (server/colibri/helper.py), bundled or from source. */
function helperPath(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  return [resolve(here, '../colibri/helper.py'), resolve(here, '../../colibri/helper.py')].find((p) => existsSync(p));
}

const python = () => [process.env.COLIBRI_PYTHON, '/opt/unsloth-venv/bin/python', '/usr/bin/python3'].find((p) => p && existsSync(p)) ?? 'python3';

type Line = { type: 'progress' | 'result' | 'error'; [k: string]: unknown };

/** Runs one helper command; progress lines go to onLine, the result line is returned. */
export type HelperRunner = (args: string[], env: Record<string, string>, onLine: (l: Line) => void, signal?: AbortSignal) => Promise<Line>;

const win = process.platform === 'win32';
const spawnHelper: HelperRunner = (args, env, onLine, signal) =>
  new Promise((resolvePromise, reject) => {
    const helper = helperPath();
    if (!helper || !colibriAvailable()) return reject(new Error('Colibri is not in this HiveMind image'));
    const child = spawn(python(), [helper, ...args], { env: { ...process.env, COLIBRI_DIR: join(process.env.COLIBRI_DIR || '/opt/colibri', 'cpu', 'c'), ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: !win });
    // The whole group (coli import is a child of the helper), and the answer comes only when all of it has ended: files
    // that are deleted after a stop must not be written again.
    const stop = () => {
      try {
        if (!win && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    let buf = '';
    let err = '';
    let result: Line | undefined;
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!raw) continue;
        try {
          const line = JSON.parse(raw) as Line;
          if (line.type === 'progress') onLine(line);
          else result = line;
        } catch {}
      }
    });
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(new Error('Cancelled'));
      if (result?.type === 'error') return reject(new Error(String(result.message)));
      if (code === 0 && result) return resolvePromise(result);
      reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `colibri helper exit code ${code}`));
    });
  });

let runner: HelperRunner = spawnHelper;
/** Errors of the helper that trying again can't fix (on top of gated / not found / disk full). */
const PERMANENT = /coli import failed|is missing part of this model|no \.gguf file matches|unknown model|not in this HiveMind image|^Cancelled$|tools\/\S+ failed|catalog has no model/i;
let retryTries = 8;
/** Tests: fewer tries. */
export const setColibriRetryTries = (n: number) => (retryTries = n);
/** Tests: a fake helper. */
export const setHelperRunner = (r: HelperRunner) => (runner = r);

/** The Hugging Face token (Settings → Hugging Face), for gated or private models. */
let hfToken: () => string | undefined = () => undefined;
export const setHfTokenSource = (fn: () => string | undefined) => (hfToken = fn);
const tokenEnv = (): Record<string, string> => {
  const t = hfToken();
  return t ? { HF_TOKEN: t } : {};
};

let cached: { at: number; ram: number; models: CatalogModel[]; diskFree: number } | undefined;

/** Colibri's catalog against this container (cached a minute). */
export async function catalog(fresh = false): Promise<{ models: CatalogModel[]; diskFree: number }> {
  const ram = ramBudgetBytes();
  if (!fresh && cached && cached.ram === ram && Date.now() - cached.at < 60_000) return cached;
  const r = await runner(['catalog', String(Math.floor(ram)), colibriModelsDir()], tokenEnv(), () => {});
  cached = { at: Date.now(), ram, models: (r.models as CatalogModel[]) ?? [], diskFree: Number(r.disk_free) || 0 };
  return cached;
}

/** Catalog facts by model folder name (the catalog id); imports have none. */
export async function catalogEntry(model: string): Promise<CatalogModel | undefined> {
  return (await catalog().catch(() => undefined))?.models.find((m) => m.id === model);
}

// The engine refuses a model whose minimum RAM is more than it has.
setRamNeedLookup(async (model) => {
  const e = await catalogEntry(model);
  return e ? e.ram_min_gb * 1e9 : undefined;
});

type Job = ColibriJob & { abort: AbortController; args: string[]; title: string; ended: Promise<void> };
const jobs = new Map<string, Job>();
const publicJob = ({ abort, args, title, ended, ...j }: Job): ColibriJob => ({ ...j, ...(j.state !== 'running' && !isInstalled(j.model) && { diskBytes: bytesOf(j.model) }) });
/** What is on the disk of a model that is not in the list: its folder and its weights. */
const bytesOf = (model: string) => [join(colibriModelsDir(), model), join(colibriModelsDir(), '.gguf', model)].reduce((n, d) => n + (existsSync(d) ? folderBytes(d) : 0), 0);
export const listJobs = () => [...jobs.values()].map(publicJob).sort((a, b) => b.startedAt - a.startedAt);

function startJob(kind: ColibriJob['kind'], model: string, label: string, args: string[]): ColibriJob {
  const running = [...jobs.values()].find((j) => j.model === model && j.state === 'running');
  if (running) return publicJob(running);
  // Started again: the line of the try before goes.
  for (const [id, j] of jobs) if (j.model === model) jobs.delete(id);
  const job: Job = { id: newId(), kind, model, label, title: label, args, state: 'running', doneBytes: 0, totalBytes: 0, startedAt: Date.now(), abort: new AbortController(), ended: Promise.resolve() };
  jobs.set(job.id, job);
  const target = join(colibriModelsDir(), model);
  const wasThere = existsSync(target);
  // colibri's downloader resumes what it has: a broken-off download is simply started again, with back-off, and the
  // job's label says so ("retrying (3/8) after …"). Gated models, a full disk and import errors stop at once.
  let best = 0;
  let seen = 0;
  job.ended = withRetries(
    () =>
      runner(
        args,
        tokenEnv(),
        (l) => {
          job.doneBytes = Number(l.done) || job.doneBytes;
          job.totalBytes = Number(l.total) || job.totalBytes;
          if (job.doneBytes > best) best = job.doneBytes;
          if (l.file) job.file = String(l.file);
          if (l.label) job.label = String(l.label);
        },
        job.abort.signal,
      ),
    {
      maxTries: retryTries,
      signal: job.abort.signal,
      classify: (err) => {
        const msg = String((err as Error)?.message ?? err);
        return { retryable: !classifyMessage(msg) && !PERMANENT.test(msg) };
      },
      madeProgress: () => {
        const moved = best > seen;
        seen = best;
        return moved;
      },
      onRetry: (r) => (job.label = `${label}: ${retryLine(r)}`),
    },
  ).then(
    () => {
      job.state = 'done';
      job.label = `${label}: ready`;
      cached = undefined;
    },
    (err: Error) => {
      job.state = job.abort.signal.aborted ? 'cancelled' : 'error';
      job.label = label;
      // A half import has a config.json and would be listed as a model that cannot load. The weights stay, for Retry.
      if (kind === 'gguf' && !wasThere) rmSync(target, { recursive: true, force: true });
      if (job.state === 'error') {
        job.error = friendlyMessage(label, err.message);
        logError({ source: 'server', message: `Colibri: ${job.error}` });
      }
      cached = undefined;
    },
  );
  // Finished jobs are forgotten after a day.
  for (const [id, j] of jobs) if (j.state !== 'running' && Date.now() - j.startedAt > 86_400_000) jobs.delete(id);
  return publicJob(job);
}

/** Downloads a catalog model (resumes a half-finished one). */
export async function startDownload(id: string): Promise<ColibriJob> {
  const entry = (await catalog()).models.find((m) => m.id === id);
  if (!entry) throw new Error(`Colibri's catalog has no model "${id}"`);
  if (entry.status === 'needs-disk') throw new Error(entry.reason);
  return startJob('download', id, `Download ${entry.name}`, ['download', id, colibriModelsDir()]);
}

/** A GGUF from Hugging Face, imported with `coli import` (the weights are read from the GGUF in place). */
export function startGguf(repo: string, file: string, name: string): ColibriJob {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('The repository looks like owner/name');
  if (!/^[\w.*?\-/[\]]+\.gguf$/i.test(file) || file.includes('..')) throw new Error('The file looks like model-Q4_K_M.gguf (or a pattern like *Q4_K_M*.gguf)');
  if (!validModelName(name)) throw new Error('The name may only have letters, digits, dot, dash and underscore');
  if (installedModels().some((m) => m.model === name)) throw new Error(`There is already a colibri model called ${name}`);
  return startJob('gguf', name, `Import ${repo}`, ['gguf', repo, file, colibriModelsDir(), name]);
}

export function cancelJob(id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.state !== 'running') return false;
  j.abort.abort();
  return true;
}

/** Starts a failed or stopped job again: what is on the disk is used. */
export function retryJob(id: string): ColibriJob | undefined {
  const j = jobs.get(id);
  return j && j.state !== 'running' ? startJob(j.kind, j.model, j.title, j.args) : undefined;
}

/** Stops what still downloads into a model, then removes the model and everything that was downloaded for it. */
export async function removeModel(model: string): Promise<void> {
  const mine = [...jobs.values()].filter((j) => j.model === model);
  for (const j of mine) j.abort.abort();
  await Promise.all(mine.map((j) => j.ended));
  await deleteModel(model);
  for (const j of mine) jobs.delete(j.id);
  cached = undefined;
}

/** Deletes a job's line with its files. A model that made it into the list stays: that one has its own Delete. */
export async function deleteJob(id: string): Promise<boolean> {
  const j = jobs.get(id);
  if (!j) return false;
  j.abort.abort();
  await j.ended;
  if (isInstalled(j.model)) jobs.delete(id);
  else await removeModel(j.model);
  return true;
}

// ---- left behind ----

/** Files on the disk that belong to no listed model. */
export interface LeftBehind {
  /** "gguf/<name>" (weights in models/.gguf) or "model/<name>" (a folder in models). */
  id: string;
  name: string;
  sizeBytes: number;
  /** The newest file in it. */
  at: string;
  why: string;
  /** Complete weights: they can be added to the list without a download. */
  canAdd: boolean;
  /** It is known where it came from: the download can go on. */
  canRetry: boolean;
}

interface Manifest {
  repo?: string;
  files?: { path: string; size: number }[];
}
const PART_OF = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

/** Every file under a folder with its size and time, as paths with "/". Links are not followed. */
function filesIn(dir: string, base = ''): { path: string; size: number; at: number }[] {
  return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const path = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) return filesIn(dir, path);
    if (!e.isFile()) return [];
    const s = statSync(join(dir, path));
    return [{ path, size: s.size, at: s.mtimeMs }];
  });
}

/** The weights in a folder: the first GGUF, and whether all of it is there. */
function weightsIn(dir: string, files: { path: string; size: number }[]) {
  let manifest: Manifest = {};
  try {
    manifest = JSON.parse(readFileSync(join(dir, '.colibri-download.json'), 'utf8')) as Manifest;
  } catch {}
  const wanted = Array.isArray(manifest.files) ? manifest.files : [];
  const ggufs = files.filter((f) => /\.gguf$/i.test(f.path)).map((f) => f.path).sort();
  const size = new Map(files.map((f) => [f.path, f.size]));
  const whole = wanted.length
    ? wanted.every((f) => size.get(f.path) === f.size)
    : ggufs.every((p) => {
        const m = PART_OF.exec(p);
        return !m || Array.from({ length: Number(m[3]) }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, '0')}-of-${m[3]}.gguf`).every((x) => size.has(x));
      });
  const first = wanted.length ? wanted.map((f) => f.path).sort()[0] : ggufs[0];
  return { repo: manifest.repo, first, total: wanted.reduce((n, f) => n + f.size, 0), complete: ggufs.length > 0 && whole && !files.some((f) => f.path.endsWith('.part')) };
}

const gbText = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : `${Math.round(b / 1e6)} MB`);

/** What no listed model uses. Not in it: weights a gguf.json points to, a loaded model, and what a download has on its
 *  own line (also a failed one: that line has its own Delete). */
export function leftBehind(): LeftBehind[] {
  const dir = colibriModelsDir();
  const listed = installedModels().map((m) => m.model);
  const busy = new Set([...listed, ...loadedModels().map((m) => m.model), ...[...jobs.values()].filter((j) => j.state !== 'done').map((j) => j.model)]);
  const used = new Set([...busy, ...listed.flatMap(weightFolders)]);
  const out: LeftBehind[] = [];
  for (const [kind, root, taken] of [['gguf', join(dir, '.gguf'), used], ['model', dir, busy]] as const) {
    if (!existsSync(root)) continue;
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isSymbolicLink() || taken.has(e.name) || (kind === 'model' && e.name.startsWith('.'))) continue;
      try {
        const folder = join(root, e.name);
        const s = statSync(folder);
        const files = e.isDirectory() ? filesIn(folder) : [{ path: e.name, size: s.size, at: s.mtimeMs }];
        const sizeBytes = files.reduce((n, f) => n + f.size, 0);
        const w = e.isDirectory() ? weightsIn(folder, files) : { complete: false, total: 0, first: undefined, repo: undefined };
        const canAdd = kind === 'gguf' && w.complete && validModelName(e.name);
        const why = canAdd
          ? 'Downloaded completely, but no model in the list uses it: adding it failed, or its model was removed'
          : w.total
            ? `The download did not finish: ${gbText(Math.min(sizeBytes, w.total))} of ${gbText(w.total)}`
            : 'Not a complete model, and no model in the list uses it';
        const at = files.length ? files.reduce((n, f) => Math.max(n, f.at), 0) : s.mtimeMs;
        out.push({ id: `${kind}/${e.name}`, name: e.name, sizeBytes, at: new Date(at).toISOString(), why, canAdd, canRetry: !canAdd && !!w.repo && !!w.first && validModelName(e.name) });
      } catch {
        // Gone while looking.
      }
    }
  }
  return out.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

const leftOne = (id: string) => {
  const l = leftBehind().find((x) => x.id === id);
  if (!l) throw new Error('This is no longer left behind: it is gone, or a model or a download uses it now');
  return l;
};
const leftPath = (id: string) => join(colibriModelsDir(), ...(id.startsWith('gguf/') ? ['.gguf', id.slice(5)] : [id.slice(6)]));

/** Deletes one entry; looked up again first, so nothing that came into use since the page was read goes. */
export function deleteLeft(id: string): void {
  rmSync(leftPath(leftOne(id).id), { recursive: true, force: true });
  cached = undefined;
}

/** Complete weights: imported as they are. A half download: goes on from where it came from. */
export async function useLeft(id: string): Promise<ColibriJob> {
  const l = leftOne(id);
  if (!l.canAdd && !l.canRetry) throw new Error('This can only be deleted: it is not known where it came from');
  if (id.startsWith('model/')) return startDownload(l.name);
  const folder = leftPath(id);
  const w = weightsIn(folder, filesIn(folder));
  if (!l.canAdd) return startGguf(w.repo!, w.first!, l.name);
  if (existsSync(join(colibriModelsDir(), l.name))) throw new Error(`There is a broken model folder called ${l.name} in the way: delete that one first`);
  return startJob('gguf', l.name, `Add ${l.name}`, ['import', join(folder, w.first!), colibriModelsDir(), l.name]);
}
