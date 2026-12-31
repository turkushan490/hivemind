import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { getSetting, setSetting } from '../db/index.js';
import { logError } from '../errors.js';

/**
 * R131: Ollama inside this container, so no second Docker is needed. AI providers → Ollama → Add → "Install it in
 * HiveMind" downloads Ollama's own release into /data/engines and starts it through ollama-gpu-router (in the image):
 * one Ollama per card, in the order the admin picks, big models over two cards.
 * To the rest of HiveMind it is a normal Ollama server on 127.0.0.1.
 *
 * The motor: Ollama answers with llama.cpp (its lib/ollama/llama-server). Three choices:
 *   standard — as Ollama ships it.
 *   moe      — with llama.cpp's MoE cache: the most used experts of a too big mixture-of-experts model stay on the card.
 *   chonk    — chonk.cpp (llama.cpp with a tuned MoE cache) for the models it can open, Ollama's own for the rest.
 * All read the same model folder: /ollama (the folder of an existing Ollama, when it is mapped) or /data/ollama.
 */

export type Motor = 'standard' | 'moe' | 'chonk';
export interface EngineSettings {
  /** Runs now and after a restart. */
  on: boolean;
  motor: Motor;
  /** Cards in order of preference: GPU UUIDs, "uuid+uuid" (a model over two cards) and "cpu". Empty = every card, then the CPU. */
  routes: string[];
  modelsDir: string;
  /** CPU threads it may use; 0 = all. */
  cpuCores: number;
  /** RAM its models may use in GB; 0 = no limit of its own. */
  ramGb: number;
  /** VRAM in GB to leave free on every card. */
  keepFreeGb: number;
  /** Minutes a model stays loaded after its last answer. */
  keepAliveMin: number;
  /** Context memory: full size, or q8_0 (half) / q4_0 (a quarter). */
  kvCache: 'f16' | 'q8_0' | 'q4_0';
  /** Other apps may use it too: it listens on every address (map the port in Docker). */
  openToOthers: boolean;
  port: number;
  /**
   * Cards that use the MoE cache (UUIDs). Unset: the cards on a wide slot (8 lanes or more); on a narrow one the parts
   * it fetches go through the slot and it is slower than without (measured: a T4 on 4 lanes).
   */
  moeCards?: string[];
  /** Models that run on the processor only (the CPU side of the one Ollama card). The desk models always do. */
  cpuModels?: string[];
}

const KEY = 'engine.ollama';
const OLD_URLS = 'engine.ollama.replaced';
/** chonk.cpp, built from its source (its own patches on llama.cpp) and attached to a HiveMind release. */
const CHONK = { version: '1.2.1', sha256: '4956e9e7e042177f3d919615e04de677dca168723d109184df807e5d62925435', url: 'https://github.com/turkushan490/hivemind/releases/download/engine-chonk-1.2.1/chonk-1.2.1-linux-x64-cuda.tar.zst' };

/** Share of a mixture-of-experts model that must fit on a card for the MoE cache to work well. 0.3 just missed a 10 GB card with a 30 GB model, and it went to a far slower 16 GB one. */
const MOE_FIT = '0.25';

const opts = {
  root: join(config.dataDir, 'engines'),
  router: process.env.OLLAMA_ROUTER_BIN || '/opt/ollama-gpu-router',
  api: 'https://api.github.com/repos/ollama/ollama/releases/latest',
  chonkUrl: CHONK.url,
  chonkSum: CHONK.sha256,
  force: false,
};
/** Tests: other folders and addresses, and not only on Linux. */
export const configureEngine = (o: Partial<typeof opts>) => Object.assign(opts, o);

const ollamaRoot = () => join(opts.root, 'ollama');
const chonkDir = () => join(opts.root, 'chonk', CHONK.version);
const versionFile = () => join(ollamaRoot(), 'version');

/** This HiveMind can run an engine: the Docker image (Linux, with the router). */
export const engineAvailable = () => opts.force || (process.platform === 'linux' && process.arch === 'x64' && existsSync(opts.router));
export const installedVersion = (): string | undefined => {
  try {
    const v = readFileSync(versionFile(), 'utf8').trim();
    return v && existsSync(join(ollamaRoot(), v, 'bin', 'ollama')) ? v : undefined;
  } catch {
    return undefined;
  }
};
export const chonkInstalled = () => existsSync(join(chonkDir(), 'llama-server'));

const defaults = (): EngineSettings => ({
  on: false,
  motor: 'standard',
  routes: [],
  modelsDir: existsSync('/ollama') ? '/ollama/models' : join(config.dataDir, 'ollama', 'models'),
  cpuCores: 0,
  ramGb: 0,
  keepFreeGb: 0,
  keepAliveMin: 5,
  kvCache: 'q8_0',
  openToOthers: false,
  port: 11434,
});
export function engineSettings(): EngineSettings {
  try {
    return { ...defaults(), ...(JSON.parse(getSetting(KEY) ?? '{}') as Partial<EngineSettings>) };
  } catch {
    return defaults();
  }
}

const ROUTE = /^(cpu|GPU-[0-9a-f-]{8,60}(\+GPU-[0-9a-f-]{8,60})*)$/i;
const num = (v: unknown, lo: number, hi: number, old: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : old);
export function saveEngineSettings(p: Partial<EngineSettings>): EngineSettings {
  const s = engineSettings();
  if (p.modelsDir !== undefined && (typeof p.modelsDir !== 'string' || !/^\/[^\0\n]{1,300}$/.test(p.modelsDir.trim()))) throw new Error('The model folder must be a full path inside the container, like /ollama/models');
  const routes = Array.isArray(p.routes) ? [...new Set(p.routes.filter((r): r is string => typeof r === 'string' && ROUTE.test(r)))].slice(0, 20) : s.routes;
  if (Array.isArray(p.routes) && p.routes.length && !routes.length) throw new Error('Pick at least one card, or the CPU');
  const next: EngineSettings = {
    on: typeof p.on === 'boolean' ? p.on : s.on,
    motor: p.motor && ['standard', 'moe', 'chonk'].includes(p.motor) ? p.motor : s.motor,
    routes,
    modelsDir: p.modelsDir?.trim().replace(/(.)\/+$/, '$1') || s.modelsDir,
    cpuCores: Math.round(num(p.cpuCores, 0, cpus().length, s.cpuCores)),
    ramGb: Math.round(num(p.ramGb, 0, 4096, s.ramGb)),
    keepFreeGb: num(p.keepFreeGb, 0, 200, s.keepFreeGb),
    keepAliveMin: num(p.keepAliveMin, 0, 1440, s.keepAliveMin),
    kvCache: p.kvCache && ['f16', 'q8_0', 'q4_0'].includes(p.kvCache) ? p.kvCache : s.kvCache,
    openToOthers: typeof p.openToOthers === 'boolean' ? p.openToOthers : s.openToOthers,
    port: Math.round(num(p.port, 1024, 65000, s.port)),
    ...(Array.isArray(p.cpuModels) ? { cpuModels: [...new Set(p.cpuModels.filter((x): x is string => typeof x === 'string' && x.length < 300))].slice(0, 500) } : s.cpuModels && { cpuModels: s.cpuModels }),
    ...(p.moeCards === null ? {} : Array.isArray(p.moeCards) ? { moeCards: [...new Set(p.moeCards.filter((x): x is string => typeof x === 'string' && /^GPU-[0-9a-f-]{8,60}$/i.test(x)))].slice(0, 16) } : s.moeCards && { moeCards: s.moeCards }),
  };
  setSetting(KEY, JSON.stringify(next));
  return next;
}

export const engineUrl = () => `http://127.0.0.1:${engineSettings().port}`;
/** This address is the engine inside HiveMind (its GPU is the one ComfyUI and the others on this machine use). */
export function isEngineUrl(url: string): boolean {
  if (!getSetting(KEY)) return false;
  try {
    const u = new URL(url);
    return ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port) === engineSettings().port;
  } catch {
    return false;
  }
}

// ---- the cards ----

export interface Gpu {
  index: number;
  uuid: string;
  name: string;
  totalMb: number;
  usedMb: number;
  temp?: number;
  /** PCIe lanes the card has now. */
  lanes?: number;
}
const run = promisify(execFile);
export async function listGpus(): Promise<Gpu[]> {
  return parseGpus((await smiOutput()) ?? '');
}
/**
 * nvidia-smi's GPU list as text — stdout and stderr, also when it fails (R152: a card that dropped out says "Unable to
 * determine the device handle" / "GPU is lost" there). undefined when there is no nvidia-smi on this machine.
 */
export async function smiOutput(): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await run('nvidia-smi', ['--query-gpu=index,uuid,memory.total,memory.used,temperature.gpu,pcie.link.width.current,name', '--format=csv,noheader,nounits'], { timeout: 10_000 });
    return `${stdout}\n${stderr}`;
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string };
    if (err.code === 'ENOENT') return undefined;
    return `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
  }
}
/** The graphics driver's version; '' when there is no nvidia-smi. */
export const gpuDriver = (): Promise<string> =>
  run('nvidia-smi', ['--query-gpu=driver_version', '--format=csv,noheader'], { timeout: 10_000 }).then(
    (r) => r.stdout.trim().split('\n')[0],
    () => '',
  );
export const parseGpus = (text: string): Gpu[] =>
  text.split('\n').flatMap((l) => {
    const f = l.split(',').map((x) => x.trim());
    if (f.length < 6 || !/^GPU-/.test(f[1])) return [];
    const t = Number(f[4]);
    const lanes = f.length > 6 && /^\d+$/.test(f[5]) ? Number(f[5]) : undefined;
    return [{ index: Number(f[0]), uuid: f[1], totalMb: Number(f[2]) || 0, usedMb: Number(f[3]) || 0, ...(Number.isFinite(t) && { temp: t }), ...(lanes && { lanes }), name: f.slice(lanes ? 6 : 5).join(', ').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '') }];
  });

// ---- install ----

export interface EngineJob {
  what: 'ollama' | 'chonk';
  state: 'running' | 'done' | 'error';
  step: string;
  doneBytes: number;
  totalBytes: number;
  error?: string;
}
let job: EngineJob | undefined;
let jobStop: AbortController | undefined;
export const engineJob = () => job;
export const cancelInstall = () => jobStop?.abort();

async function download(url: string, file: string, sha256: string, j: EngineJob, signal: AbortSignal) {
  const res = await fetch(url, { signal, headers: { 'user-agent': 'hivemind' } });
  if (!res.ok || !res.body) throw new Error(`The download failed: HTTP ${res.status}`);
  j.totalBytes = Number(res.headers.get('content-length')) || j.totalBytes;
  const free = statfsSync(opts.root);
  if (free.bavail * free.bsize < j.totalBytes * 3.5) throw new Error(`Not enough disk space in /data: it needs about ${Math.ceil((j.totalBytes * 3.5) / 1e9)} GB free`);
  const hash = createHash('sha256');
  const count = new Transform({
    transform(c: Buffer, _e, cb) {
      hash.update(c);
      j.doneBytes += c.length;
      cb(null, c);
    },
  });
  await pipeline(Readable.fromWeb(res.body as never), count, createWriteStream(file), { signal });
  if (hash.digest('hex') !== sha256) throw new Error('The download is damaged (its checksum is wrong). Try again');
}

const unpack = async (file: string, dir: string, signal: AbortSignal) => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await run('tar', ['--zstd', '--no-same-owner', '-xf', file, '-C', dir], { signal, maxBuffer: 1e7 });
};

/** The sha256 of one file in a "<hash>  ./<file>" list. */
export const sumOf = (list: string, name: string) => list.split('\n').map((l) => l.trim().match(/^([0-9a-f]{64})\s+\*?(?:\.\/)?(.+)$/i)).find((m) => m?.[2] === name)?.[1].toLowerCase();

let latest: { at: number; version?: string } | undefined;
/** The newest Ollama release (asked once an hour). */
export async function latestVersion(): Promise<string | undefined> {
  if (latest && Date.now() - latest.at < 3600_000) return latest.version;
  let version = latest?.version;
  try {
    const res = await fetch(opts.api, { headers: { 'user-agent': 'hivemind' }, signal: AbortSignal.timeout(5000) });
    if (res.ok) version = ((await res.json()) as { tag_name?: string }).tag_name ?? version;
  } catch {}
  latest = { at: Date.now(), version };
  return version;
}

/** Downloads and unpacks in the background; progress in engineJob(). A running engine goes on until the new one is ready. */
export function install(whats: ('ollama' | 'chonk')[], then?: () => Promise<void>): EngineJob {
  if (job?.state === 'running') throw new Error('An install is already running');
  if (!engineAvailable()) throw new Error('This HiveMind cannot run an engine itself: that needs the HiveMind Docker image (Linux, x64)');
  if (whats[0] === 'chonk' && !installedVersion()) throw new Error('Install Ollama first: chonk.cpp works inside it');
  const j: EngineJob = (job = { what: whats[0], state: 'running', step: 'Looking up the newest version', doneBytes: 0, totalBytes: 0 });
  const ctl = (jobStop = new AbortController());
  const tmp = join(opts.root, 'download.tmp');
  void (async () => {
    try {
      mkdirSync(opts.root, { recursive: true });
      for (const what of whats) {
        Object.assign(j, { what, doneBytes: 0, totalBytes: 0 });
        if (what === 'ollama') {
          const res = await fetch(opts.api, { headers: { 'user-agent': 'hivemind' }, signal: ctl.signal });
          if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}; try again later`);
          const rel = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string; size: number }[] };
          if (!/^v[\w.-]{1,40}$/.test(rel.tag_name)) throw new Error('GitHub gave no usable Ollama version');
          const name = 'ollama-linux-amd64.tar.zst';
          const asset = rel.assets.find((a) => a.name === name);
          const sums = rel.assets.find((a) => a.name === 'sha256sum.txt');
          if (!asset || !sums) throw new Error(`Ollama ${rel.tag_name} has no Linux download`);
          const sum = sumOf(await (await fetch(sums.browser_download_url, { signal: ctl.signal })).text(), name);
          if (!sum) throw new Error(`Ollama ${rel.tag_name} has no checksum for its Linux download`);
          j.step = `Downloading Ollama ${rel.tag_name}`;
          j.totalBytes = asset.size;
          await download(asset.browser_download_url, tmp, sum, j, ctl.signal);
          j.step = 'Unpacking';
          const dir = join(ollamaRoot(), rel.tag_name);
          await unpack(tmp, `${dir}.new`, ctl.signal);
          if (!existsSync(join(`${dir}.new`, 'bin', 'ollama'))) throw new Error('The download has no Ollama in it');
          const was = state;
          await stopEngineProcess();
          const old = installedVersion();
          rmSync(dir, { recursive: true, force: true });
          renameSync(`${dir}.new`, dir);
          writeFileSync(versionFile(), rel.tag_name);
          // The version before this one stays, to go back by hand; older ones go.
          for (const d of readdirSync(ollamaRoot())) if (/^v/.test(d) && d !== 'version' && d !== rel.tag_name && d !== old) rmSync(join(ollamaRoot(), d), { recursive: true, force: true });
          if (was !== 'stopped') await startEngineProcess();
        } else {
          j.step = `Downloading chonk.cpp ${CHONK.version}`;
          await download(opts.chonkUrl, tmp, opts.chonkSum, j, ctl.signal);
          j.step = 'Unpacking';
          await unpack(tmp, `${chonkDir()}.new`, ctl.signal);
          if (!existsSync(join(`${chonkDir()}.new`, 'llama-server'))) throw new Error('The download has no chonk.cpp in it');
          rmSync(chonkDir(), { recursive: true, force: true });
          renameSync(`${chonkDir()}.new`, chonkDir());
        }
      }
      if (then) {
        j.step = 'Starting';
        await then();
      }
      j.state = 'done';
      j.step = 'Installed';
    } catch (e) {
      j.state = 'error';
      j.error = ctl.signal.aborted ? 'Cancelled' : (e as Error).message.slice(0, 300);
      if (!ctl.signal.aborted) logError({ source: 'server', message: `Installing ${j.what === 'ollama' ? 'Ollama' : 'chonk.cpp'} in HiveMind failed: ${j.error}` });
    } finally {
      rmSync(tmp, { force: true });
      // An unpack that failed or was cancelled (a finished one was renamed).
      rmSync(`${chonkDir()}.new`, { recursive: true, force: true });
      if (existsSync(ollamaRoot())) for (const d of readdirSync(ollamaRoot())) if (d.endsWith('.new')) rmSync(join(ollamaRoot(), d), { recursive: true, force: true });
    }
  })();
  return j;
}

/** Removes the engine's programs; the models stay. */
export async function uninstall() {
  if (job?.state === 'running') throw new Error('An install is running: wait for it or cancel it first');
  saveEngineSettings({ on: false, motor: 'standard' });
  await stopEngineProcess();
  rmSync(ollamaRoot(), { recursive: true, force: true });
  rmSync(join(opts.root, 'chonk'), { recursive: true, force: true });
  job = undefined;
}

// ---- which llama-server Ollama uses ----

/**
 * The start script for chonk.cpp. A model it cannot open (some models from Ollama's library are in Ollama's own form)
 * is answered by Ollama's own llama-server, and remembered. setpriv: when Ollama kills this script, chonk goes too.
 */
/** Shell test: this llama-server runs on one of the cards with the MoE cache (the router gives each its cards). */
const onCacheCard = (cards: string[]) => (cards.length ? `case ",$CUDA_VISIBLE_DEVICES," in ${cards.map((c) => `*,${c},*`).join('|')}) true ;; *) false ;; esac` : 'false');

/** The start script for the MoE cache: on its cards with the cache, elsewhere Ollama's own as it is. */
export const moeScript = (lib: string, cards: string[]) => `#!/bin/sh
if ${onCacheCard(cards)}; then export LLAMA_ARG_MOE_CACHE_FIT=1; fi
exec "${lib}/llama-server" "$@"
`;

export const chonkScript = (chonk: string, lib: string, list: string, cards: string[]) => `#!/bin/sh
own="${lib}/llama-server"
${onCacheCard(cards)} || exec "$own" "$@"
model=""; prev=""
for a in "$@"; do [ "$prev" = "--model" ] && model="$a"; prev="$a"; done
if [ -z "$model" ] || grep -qxF "$model" "${list}" 2>/dev/null; then exec "$own" "$@"; fi
stopped=0; t0=$(date +%s)
(unset GGML_BACKEND_PATH; export LD_LIBRARY_PATH="${chonk}:${lib}/cuda_v12" LLAMA_ARG_MOE_CACHE_FIT=1 LLAMA_CHONK_MOE_PREFETCH=1; exec setpriv --pdeathsig KILL "${chonk}/llama-server" "$@") &
pid=$!
trap 'stopped=1; kill -TERM $pid 2>/dev/null' TERM INT
wait $pid; code=$?
[ $stopped = 1 ] && { wait $pid 2>/dev/null; exit 0; }
if [ $code -ne 0 ] && [ $(( $(date +%s) - t0 )) -lt 180 ]; then
  echo "chonk.cpp could not run $model (code $code): Ollama's own llama.cpp takes it"
  echo "$model" >> "${list}"
  exec "$own" "$@"
fi
exit $code
`;

/** The ollama program to start: its own for the standard motor, a copy that finds the start script of the MoE cache or chonk. */
function ollamaBin(version: string, motor: Motor, cards: string[]): string {
  const home = join(ollamaRoot(), version);
  if (motor === 'standard' || (motor === 'chonk' && !chonkInstalled())) return join(home, 'bin', 'ollama');
  const tree = join(home, `with-${motor}`);
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(join(tree, 'bin'), { recursive: true });
  mkdirSync(join(tree, 'lib', 'ollama'), { recursive: true });
  // Ollama looks next to its real file (links are followed), so the program itself is a copy.
  copyFileSync(join(home, 'bin', 'ollama'), join(tree, 'bin', 'ollama'));
  chmodSync(join(tree, 'bin', 'ollama'), 0o755);
  const lib = join(home, 'lib', 'ollama');
  for (const f of readdirSync(lib)) if (f !== 'llama-server') symlinkSync(join(lib, f), join(tree, 'lib', 'ollama', f));
  const script = motor === 'chonk' ? chonkScript(chonkDir(), lib, join(opts.root, 'chonk', `not-for-${CHONK.version}.txt`), cards) : moeScript(lib, cards);
  writeFileSync(join(tree, 'lib', 'ollama', 'llama-server'), script, { mode: 0o755 });
  return join(tree, 'bin', 'ollama');
}

/** The environment of the router and the Ollamas it starts. Not HiveMind's own: that has its secrets and library paths. */
export function engineEnv(s: EngineSettings, bin: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: join(opts.root, 'home'),
    ...(process.env.TZ && { TZ: process.env.TZ }),
    OLLAMA_HOST: `${s.openToOthers ? '0.0.0.0' : '127.0.0.1'}:${s.port}`,
    OLLAMA_MODELS: s.modelsDir,
    OLLAMA_KEEP_ALIVE: `${Math.round(s.keepAliveMin * 60)}s`,
    OLLAMA_FLASH_ATTENTION: '1',
    OLLAMA_KV_CACHE_TYPE: s.kvCache,
    OLLAMA_NO_CLOUD: '1',
    // Several Ollamas share the folder: none may clean up files another one is still downloading.
    OLLAMA_NOPRUNE: '1',
    ROUTER_OLLAMA_BIN: bin,
    ROUTER_BASE_PORT: String(s.port + 66),
    ROUTER_MARGIN_MB: String(1024 + Math.round(s.keepFreeGb * 1024)),
    // The driver keeps its compiled GPU code next to the models: the first start after an update is not slow again.
    CUDA_CACHE_PATH: join(dirname(s.modelsDir), 'cuda-cache'),
    CUDA_CACHE_MAXSIZE: '4294967296',
  };
  for (const k of ['NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES']) if (process.env[k]) env[k] = process.env[k]!;
  if (s.routes.length) env.OLLAMA_ROUTES = s.routes.join(',');
  if (s.openToOthers) env.OLLAMA_ORIGINS = '*';
  if (s.keepFreeGb > 0) env.OLLAMA_GPU_OVERHEAD = String(Math.round(s.keepFreeGb * 1024 ** 3));
  if (s.cpuCores > 0) env.LLAMA_ARG_THREADS = env.LLAMA_ARG_THREADS_BATCH = String(s.cpuCores);
  // With the cache a mixture-of-experts model needs only a part of itself on the card: one fast card beats two.
  if (s.motor !== 'standard') env.ROUTER_MOE_FIT = MOE_FIT;
  return env;
}

// ---- the process ----

let proc: ChildProcess | undefined;
let state: 'stopped' | 'starting' | 'running' | 'failed' = 'stopped';
let why = '';
let wanted = false;
let fails: number[] = [];
let lines: string[] = [];
let changing: Promise<unknown> = Promise.resolve();
export const engineState = () => state;

const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = changing.then(fn, fn);
  changing = next.catch(() => {});
  return next;
};
const logFile = () => join(opts.root, 'engine.log');
function note(text: string) {
  const add = text.split('\n').filter((l) => l.trim());
  lines = [...lines, ...add].slice(-400);
  try {
    if (existsSync(logFile()) && statSync(logFile()).size > 5e6) renameSync(logFile(), `${logFile()}.1`);
    appendFileSync(logFile(), add.map((l) => `${l}\n`).join(''));
  } catch {}
}

const portFree = (port: number) =>
  new Promise<boolean>((r) => {
    const srv = createServer().once('error', () => r(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => r(true)));
  });

/** The cards with the MoE cache: the chosen ones, or the cards on a wide slot. */
export const cacheCards = async (s: EngineSettings, gpus?: Gpu[]) => s.moeCards ?? (gpus ?? (await listGpus())).filter((g) => (g.lanes ?? 16) >= 8).map((g) => g.uuid);

async function startNow(): Promise<void> {
  if (proc && proc.exitCode === null && proc.signalCode === null) return;
  const version = installedVersion();
  if (!version) throw new Error('Ollama is not installed in HiveMind yet');
  const s = engineSettings();
  if (!(await portFree(s.port))) throw new Error(`Port ${s.port} is already used inside this container: pick another port in the engine's settings`);
  mkdirSync(s.modelsDir, { recursive: true });
  mkdirSync(join(opts.root, 'home'), { recursive: true });
  const env = engineEnv(s, ollamaBin(version, s.motor, await cacheCards(s)));
  const cmd = s.cpuCores > 0 && process.platform === 'linux' ? ['taskset', '-c', `0-${s.cpuCores - 1}`, opts.router] : [opts.router];
  wanted = true;
  state = 'starting';
  why = '';
  note(`--- ${new Date().toISOString()} start: Ollama ${version}, ${s.motor}, cards ${s.routes.join(',') || 'all'}`);
  // Its own process group: a stop takes every Ollama it started with it.
  const p = (proc = spawn(cmd[0], cmd.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }));
  for (const o of [p.stdout!, p.stderr!]) o.on('data', (d: Buffer) => note(d.toString('utf8')));
  let gone = false;
  const ended = () => {
    if (gone) return;
    gone = true;
    if (proc === p) proc = undefined;
    killGroup(p, 'SIGKILL');
    if (!wanted || proc) return;
    // It stopped by itself: start it again, but not for ever.
    fails = [...fails.filter((t) => Date.now() - t < 600_000), Date.now()];
    why = lines.filter((l) => /error|fatal|cannot|could not|failed/i.test(l)).slice(-1)[0]?.slice(0, 300) ?? 'it stopped without a reason';
    if (fails.length >= 4) {
      state = 'failed';
      logError({ source: 'server', message: `The Ollama inside HiveMind keeps stopping: ${why}`, detail: lines.slice(-20).join('\n') });
      return;
    }
    state = 'starting';
    setTimeout(() => wanted && void serial(startNow).catch(failed), 3000).unref();
  };
  p.once('error', (e) => {
    note(`could not start: ${e.message}`);
    ended();
  });
  p.once('exit', ended);
  for (const t = Date.now(); Date.now() - t < 60_000 && !gone; ) {
    if (await fetch(`http://127.0.0.1:${s.port}/api/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) {
      if (!gone) state = 'running';
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!gone) throw new Error('Ollama did not answer within a minute (see its log)');
}
const failed = (e: unknown) => {
  state = 'failed';
  why = (e as Error).message;
};
function killGroup(p: ChildProcess, sig: NodeJS.Signals) {
  try {
    if (process.platform === 'win32') p.kill(sig);
    else if (p.pid) process.kill(-p.pid, sig);
  } catch {}
}

export const startEngineProcess = () =>
  serial(async () => {
    fails = [];
    try {
      await startNow();
    } catch (e) {
      failed(e);
      throw e;
    }
  });
export const stopEngineProcess = () =>
  serial(async () => {
    wanted = false;
    const p = proc;
    if (p && p.exitCode === null && p.signalCode === null) {
      const gone = new Promise<void>((r) => p.once('exit', () => r()));
      p.kill('SIGTERM');
      const t = setTimeout(() => killGroup(p, 'SIGKILL'), 8000);
      await gone;
      clearTimeout(t);
      killGroup(p, 'SIGKILL');
    }
    proc = undefined;
    state = 'stopped';
    why = '';
  });
process.once('exit', () => proc && killGroup(proc, 'SIGKILL'));

/** New settings: saved, and a running engine starts again with them. */
export async function applyEngineSettings(p: Partial<EngineSettings>): Promise<EngineSettings> {
  const old = engineSettings();
  if (p.motor === 'chonk' && !chonkInstalled()) throw new Error('Install chonk.cpp first');
  if (p.on && !installedVersion()) throw new Error('Ollama is not installed in HiveMind yet');
  const s = saveEngineSettings(p);
  const changed = JSON.stringify({ ...old, on: 0, ramGb: 0 }) !== JSON.stringify({ ...s, on: 0, ramGb: 0 });
  if (!s.on) await stopEngineProcess();
  else if (state === 'stopped' || state === 'failed' || changed) {
    await stopEngineProcess();
    await startEngineProcess();
  }
  return s;
}

// ---- the RAM limit ----

type Ps = { name: string; size: number; size_vram: number };
const inRam = (m: Ps) => Math.max(0, m.size - m.size_vram);
/** RAM its loaded models use: the part that is not on a card. */
export const ramOf = (models: Ps[]) => models.reduce((n, m) => n + inRam(m), 0);
let told = '';
const askPs = async (): Promise<Ps[]> => ((await (await fetch(`${engineUrl()}/api/ps`, { signal: AbortSignal.timeout(5000) })).json()) as { models?: Ps[] }).models ?? [];
const unloadModel = async (model: string) => void (await fetch(`${engineUrl()}/api/generate`, { method: 'POST', body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(20_000) }));
/**
 * A container cannot give one of its programs a hard memory limit, so HiveMind watches: above the limit the models with
 * the biggest part in RAM are unloaded, and Problems says which one does not fit.
 */
export async function ramTick(get = askPs, unload = unloadModel): Promise<string[]> {
  const limit = engineSettings().ramGb;
  if (!limit || (get === askPs && state !== 'running')) return [];
  const max = limit * 1e9;
  const models = [...(await get().catch(() => []))].sort((a, b) => inRam(b) - inRam(a));
  const out: string[] = [];
  while (models.length && ramOf(models) > max) {
    const m = models.shift()!;
    out.push(m.name);
    await unload(m.name).catch(() => {});
    if (inRam(m) > max && told !== m.name) {
      told = m.name;
      logError({ source: 'server', message: `${m.name} needs ${(inRam(m) / 1e9).toFixed(0)} GB of RAM; the Ollama in HiveMind may use ${limit} GB. It was unloaded: raise the limit (AI providers → Ollama) or use a smaller model` });
    }
  }
  return out;
}

/** At HiveMind's start: an engine that was on starts again. */
export function bootEngine() {
  setInterval(() => void ramTick().catch(() => {}), 5000).unref();
  if (!engineAvailable() || !engineSettings().on || !installedVersion()) return;
  void startEngineProcess().catch((e) => logError({ source: 'server', message: `The Ollama inside HiveMind did not start: ${(e as Error).message}` }));
}

// ---- taking over from another Ollama ----

/** Providers that were moved to this engine, with their old address (to go back). */
export const replaced = (): Record<string, string> => {
  try {
    return JSON.parse(getSetting(OLD_URLS) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
};
export const setReplaced = (v: Record<string, string>) => setSetting(OLD_URLS, JSON.stringify(v));

function countManifests(dir: string, depth = 0): number {
  if (!existsSync(dir) || depth > 6) return 0;
  return readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countManifests(join(dir, e.name), depth + 1) : 1), 0);
}
const modelsIn = (dir: string) => {
  try {
    return countManifests(join(dir, 'manifests'));
  } catch {
    return 0;
  }
};

export async function engineStatus() {
  const s = engineSettings();
  const available = engineAvailable();
  const gpus = await listGpus();
  return {
    available,
    installed: installedVersion(),
    latest: available ? await latestVersion() : undefined,
    chonk: chonkInstalled() ? CHONK.version : undefined,
    state,
    ...(why && { why }),
    job,
    settings: s,
    url: engineUrl(),
    gpus,
    /** The cards that use the MoE cache now. */
    cacheCards: await cacheCards(s, gpus),
    cpus: cpus().length,
    models: modelsIn(s.modelsDir),
    /** An Ollama folder of the host is mapped into the container. */
    mapped: existsSync('/ollama'),
    replaced: replaced(),
    log: lines.slice(-60).join('\n'),
  };
}
