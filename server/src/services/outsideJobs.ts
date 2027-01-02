// R338: long work with a number: a picture, a 3D model or music asked by a program with its key (api/jobs.ts), and model
// downloads for ComfyUI asked in a chat. Kept in the database, so it goes on after a restart.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { User } from '../api/auth.js';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import { JOB_TURN, outsidePlace, outsideTurn } from './outsideLine.js';
import { beginWork } from './workTracker.js';

export const JOB_KINDS = ['picture', 'music', 'model3d'] as const;
export type JobKind = (typeof JOB_KINDS)[number];
type Kind = JobKind | 'download';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';
type Input = Record<string, any>;
interface Row {
  id: string;
  owner_id: string;
  token_id: string | null;
  client: string;
  kind: Kind;
  input: string;
  status: JobStatus;
  note: string | null;
  files: string;
  error: string | null;
  tries: number;
  made_at: number;
  ended_at: number | null;
  extern_id: number | null;
}
export interface Made {
  name: string;
  data: Buffer;
}
export interface Maker {
  (o: { user: User; input: Input; signal: AbortSignal; note(t: string): void; more: boolean }): Promise<Made[]>;
}

/** After this long a waiting job goes first, whatever model is loaded. */
const WAITED_LONG = 10 * 60_000;
/** Behind everything a person asks for (100). */
const PRIORITY = 150;
const MAX_WAITING = 200;
const running = new Map<string, AbortController>();

const get = (id: string) => db.prepare('SELECT * FROM outside_jobs WHERE id = ?').get(id) as unknown as Row | undefined;
const userOf = (r: Row): User | undefined => {
  const u = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(r.owner_id) as unknown as User | undefined;
  if (!u || !r.token_id) return u;
  const t = db.prepare('SELECT name, scope FROM api_tokens WHERE id = ?').get(r.token_id) as { name: string; scope: string | null } | undefined;
  return t && { ...u, tokenId: r.token_id, tokenName: t.name, ...(t.scope && { scope: JSON.parse(t.scope) }) };
};

/** What one key may ask for (Settings → API tokens); nothing until its owner switches it on. */
export function mayMake(tokenId: string | undefined): JobKind[] {
  const may = tokenId ? (db.prepare('SELECT may FROM api_tokens WHERE id = ?').get(tokenId) as { may: string } | undefined)?.may : undefined;
  return JOB_KINDS.filter((k) => may?.split(',').includes(k));
}

/** What the program sees of a job. */
export function jobView(r: Row) {
  const files = JSON.parse(r.files) as { name: string; path: string; bytes: number }[];
  const before = r.status === 'queued' ? (db.prepare("SELECT COUNT(*) AS n FROM outside_jobs WHERE status IN ('queued', 'running') AND kind <> 'download' AND made_at < ?").get(r.made_at) as { n: number }).n : undefined;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    ...((r.note ?? (r.status === 'queued' && outsidePlace(r.id)?.text)) && { progress: r.note ?? outsidePlace(r.id)?.text }),
    ...(before !== undefined && { before }),
    ...(r.error && { error: r.error }),
    files: files.map((f) => ({ name: f.name, bytes: f.bytes, url: `/v1/jobs/${r.id}/files/${encodeURIComponent(f.name)}` })),
    createdAt: r.made_at,
    ...(r.ended_at && { endedAt: r.ended_at }),
  };
}

/** A job of this key only: one program never sees another one's. */
export const jobOf = (user: User, id: string) => {
  const r = get(id);
  return r && r.owner_id === user.id && r.token_id && r.token_id === user.tokenId ? r : undefined;
};
export const jobsOf = (user: User) => (db.prepare('SELECT * FROM outside_jobs WHERE owner_id = ? AND token_id = ? ORDER BY made_at DESC LIMIT 100').all(user.id, user.tokenId ?? '') as unknown as Row[]).map(jobView);
export const jobFile = (r: Row, name: string) => (JSON.parse(r.files) as { name: string; path: string }[]).find((f) => f.name === name)?.path;
export const downloadsOf = (ownerId: string) => db.prepare("SELECT * FROM outside_jobs WHERE owner_id = ? AND kind = 'download' ORDER BY made_at DESC LIMIT 5").all(ownerId) as unknown as Row[];

export function addJob(user: User, kind: Kind, input: Input, o: { client: string; externId?: number }): Row {
  const waiting = (db.prepare("SELECT COUNT(*) AS n FROM outside_jobs WHERE owner_id = ? AND status = 'queued'").get(user.id) as { n: number }).n;
  if (waiting >= MAX_WAITING) throw Object.assign(new Error(`There are ${waiting} jobs waiting already: wait until some are done`), { statusCode: 429 });
  const id = newId();
  // A millisecond apart, so the order stays the order they came in.
  const last = (db.prepare('SELECT MAX(made_at) AS t FROM outside_jobs').get() as { t: number | null }).t ?? 0;
  db.prepare("INSERT INTO outside_jobs (id, owner_id, token_id, client, kind, input, status, made_at, extern_id) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)").run(
    id, user.id, user.tokenId ?? null, o.client, kind, JSON.stringify(input), Math.max(Date.now(), last + 1), o.externId ?? null,
  );
  kick();
  return get(id)!;
}

/** Waiting: off the list. Running: stopped. False when it had already ended. */
export function stopJob(id: string): boolean {
  const waiting = db.prepare("UPDATE outside_jobs SET status = 'stopped', ended_at = ? WHERE id = ? AND status = 'queued'").run(Date.now(), id).changes;
  if (waiting) {
    void tellExtern(get(id)!, 'Stopped before it began.', 'stopped');
    return true;
  }
  const c = running.get(id);
  c?.abort();
  return !!c;
}

async function tellExtern(r: Row, text: string, status: 'done' | 'failed' | 'stopped') {
  if (!r.extern_id) return;
  const { endExtern } = await import('./externChats.js');
  endExtern(r.extern_id, { text, ms: Date.now() - r.made_at, status });
}

/** R355: this job went well: the same one (same key, program and request) that failed before this was asked is solved. */
async function solveSame(r: Row) {
  const [{ solveErrors }, { safePath }] = await Promise.all([import('../errors.js'), import('./files.js')]);
  // Every 3D job keeps its picture under a new name: the picture itself is compared.
  const wish = (input: string) => {
    const { image, ...rest } = JSON.parse(input) as Input;
    return JSON.stringify(rest) + (image ? readFileSync(safePath(image)).toString('base64') : '');
  };
  const failed = db
    .prepare("SELECT j.id, j.input FROM outside_jobs j JOIN error_log e ON e.ref = 'job:' || j.id AND e.solved_at IS NULL WHERE j.status = 'failed' AND j.owner_id = ? AND j.token_id IS ? AND j.client = ? AND j.kind = ? AND j.ended_at <= ?")
    .all(r.owner_id, r.token_id, r.client, r.kind, r.made_at) as { id: string; input: string }[];
  if (!failed.length) return;
  const mine = wish(r.input);
  const same = failed.filter((f) => {
    try {
      return wish(f.input) === mine;
    } catch {
      return false; // its picture is gone: not sure, so it stays red
    }
  });
  solveErrors(same.map((f) => `job:${f.id}`));
}

/** The next one: of the model that is loaded now, so it loads once; but nobody waits longer than ten minutes for that. */
export function pickNext<T extends { kind: string; input: string; made_at: number }>(waiting: T[], loaded: string | undefined, now: number): T | undefined {
  const oldest = waiting[0];
  if (!oldest || now - oldest.made_at > WAITED_LONG) return oldest;
  return waiting.find((r) => modelKey(r) === loaded) ?? oldest;
}
const modelKey = (r: { kind: string; input: string }) => `${r.kind}:${(JSON.parse(r.input) as Input).model ?? ''}`;

// ---- what makes them ----

const pictures: Maker = async ({ user, input, signal, note, more }) => {
  const [{ listImageModels, makeImages }, { getChatModelSettings }, { forLock }, { loraLocked }, { readOwnFile }] = await Promise.all([
    import('../agent/chatImages.js'), import('../agent/chatModelSettings.js'), import('../agent/picturePlan.js'), import('../agent/loraCardStore.js'), import('./files.js'),
  ]);
  const settings = getChatModelSettings(user.id).images;
  const { prompt, count, model, loras, ...style } = input;
  // What a normal chat may use, no more: a key never reaches a locked LoRA or model.
  const may = forLock(await listImageModels(user, settings.providerId), { unlocked: false, preferred: settings.preferred, locked: (n) => loraLocked(user.id, n) });
  const ckpt = model ?? (loras?.length ? may.checkpoints[0] : undefined);
  if (model && !may.checkpoints.includes(model)) throw new Error(`This key may not use the picture model "${model}". It may use: ${may.checkpoints.join(', ') || 'the standard one (leave model out)'}`);
  const names = may.loras.map((l) => (typeof l === 'string' ? l : (l as { name: string }).name));
  for (const l of (loras ?? []) as { name: string }[]) if (!names.includes(l.name)) throw new Error(`There is no LoRA "${l.name}"`);
  const made = await makeImages({
    user,
    chatId: 'outside-jobs',
    dir: 'outside-jobs',
    settings: { ...settings, ...(style.width && { width: style.width, height: style.height }) },
    prompts: Array(count).fill(prompt),
    ...(ckpt && { style: { model: ckpt, loras, ...style } }),
    hidden: false,
    keepLoaded: more,
    priority: PRIORITY,
    signal,
    onStatus: note,
    onImage: () => {},
  });
  return made.map((m, i) => {
    const data = readOwnFile(user, m.path, { run: true });
    return { name: `picture-${i + 1}.png`, data };
  });
};

const music: Maker = async ({ user, input, signal, note, more }) => {
  const { makeSong, musicWish } = await import('./music.js');
  const out: Made[] = [];
  for (let i = 1; i <= input.versions; i++) {
    note(`Making song ${i} of ${input.versions}`);
    const s = await makeSong(user, musicWish(input), { signal, onStatus: note, priority: PRIORITY, keepLoaded: more || i < input.versions });
    out.push({ name: `music-${i}.${s.ext}`, data: s.data });
  }
  return out;
};

const model3d: Maker = async ({ user, input, signal, note }) => {
  const [{ mesh3dDep }, { safePath }] = await Promise.all([import('../agent/mesh3dWire.js'), import('./files.js')]);
  const data = readFileSync(safePath(input.image));
  const r = await mesh3dDep(() => user).run(user.id, { picture: { data, ext: input.image.split('.').pop()! }, quality: input.quality, signal, onStatus: note, priority: PRIORITY });
  return [{ name: 'model.glb', data: r.glb }, ...Object.entries(r.views).flatMap(([k, v]) => (v ? [{ name: `view-${k}.png`, data: v }] : []))];
};

/** A model for ComfyUI: into <name>.part, checked, and only then under its real name. */
const download: Maker = async ({ input, signal, note }) => {
  const [{ downloadFile }, { token }] = await Promise.all([import('./download.js'), import('../lab/hf.js')]);
  const dest = input.dest as string;
  let said = 0;
  const bytes = await downloadFile({
    url: input.url, dest, token: token(), size: input.size, ...(input.sha256 && { sha256: input.sha256 }), what: basename(dest), signal,
    onProgress: (p) => {
      if (Date.now() - said < 3000) return;
      said = Date.now();
      note(`${gb(p.got)} of ${gb(p.total)} (${Math.floor((p.got / Math.max(1, p.total)) * 100)}%)${p.note ? `, ${p.note}` : ''}`);
    },
  });
  if (!(await looksRight(dest))) {
    rmSync(dest, { force: true });
    throw new Error(`${basename(dest)} is not a real model file inside: it was removed`);
  }
  note(`${gb(bytes)}, complete`);
  return [];
};
export const gb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
export async function looksRight(file: string): Promise<boolean> {
  if (!/\.gguf$/i.test(file)) return (await import('../agent/loraDownload.js')).isSafetensors(file);
  const { openSync, readSync, closeSync } = await import('node:fs');
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    readSync(fd, b, 0, 4, 0);
    return b.toString('latin1') === 'GGUF';
  } finally {
    closeSync(fd);
  }
}

/** Tests pass stand-ins. */
export const makers: Record<Kind, Maker> = { picture: pictures, music, model3d, download };

// ---- running them: one at a time on the graphics card, downloads next to that ----

const lanes = { card: { busy: false, loaded: undefined as string | undefined }, download: { busy: false, loaded: undefined as string | undefined } };
let started = false;
function kick() {
  if (!started) return;
  for (const name of ['card', 'download'] as const) if (!lanes[name].busy) void lane(name);
}

async function lane(name: 'card' | 'download') {
  const l = lanes[name];
  l.busy = true;
  const waiting = () => db.prepare(`SELECT * FROM outside_jobs WHERE status = 'queued' AND kind ${name === 'download' ? '=' : '<>'} 'download' ORDER BY made_at`).all() as unknown as Row[];
  try {
    for (;;) {
      const r = pickNext(waiting(), l.loaded, Date.now());
      if (!r) break;
      l.loaded = modelKey(r);
      const more = () => waiting().length > 1;
      if (name === 'download') await one(r, more());
      // Stopped while it waited for its turn: nothing to make. Out of the line between two jobs, so code goes in between.
      else await outsideTurn(r.id, `${r.client} (${r.kind === 'model3d' ? '3D model' : r.kind})`, async () => void (get(r.id)?.status === 'queued' && (await one(r, more()))), { priority: JOB_TURN });
    }
  } finally {
    l.busy = false;
  }
}

async function one(r: Row, more: boolean) {
  const stop = new AbortController();
  running.set(r.id, stop);
  db.prepare("UPDATE outside_jobs SET status = 'running', tries = tries + 1 WHERE id = ?").run(r.id);
  if (r.extern_id) db.prepare("UPDATE extern_messages SET status = 'running' WHERE id = ?").run(r.extern_id);
  // A download goes on after a restart where it was: an update need not wait for it.
  const done = r.kind === 'download' ? () => {} : beginWork('v1');
  const note = (t: string) => void db.prepare('UPDATE outside_jobs SET note = ? WHERE id = ?').run(t.slice(0, 300), r.id);
  const end = (status: JobStatus, files: unknown[], error?: string) =>
    db.prepare('UPDATE outside_jobs SET status = ?, files = ?, error = ?, note = CASE WHEN kind = \'download\' THEN note END, ended_at = ? WHERE id = ?').run(status, JSON.stringify(files), error ?? null, Date.now(), r.id);
  try {
    const user = userOf(r);
    if (!user) throw new Error('The key of this job was removed');
    if (r.tries >= 3) throw new Error('HiveMind stopped three times during this job, so it is not tried again');
    const { usageOnly } = await import('./usageLog.js');
    const made = await usageOnly({ kind: 'api', ownerId: r.owner_id, name: r.client, ...(r.token_id && { tokenId: r.token_id }) }, () => makers[r.kind]({ user, input: JSON.parse(r.input) as Input, signal: stop.signal, note, more }));
    const { writeUnique } = await import('./files.js');
    const files = made.map((m) => ({ name: m.name, path: writeUnique(`outside-jobs/${r.id}/${m.name}`, m.data, r.owner_id), bytes: m.data.length }));
    end('done', files);
    const { fileLink } = await import('../agent/boxKit.js');
    await tellExtern(r, files.map((f) => `${/\.(png|jpe?g|webp)$/i.test(f.name) ? '!' : ''}[${f.name}](${fileLink(f.path)})`).join('\n\n') || 'Done.', 'done');
    if (files.length) await solveSame(r).catch(() => {}); // a made job never fails on this
  } catch (e) {
    const why = (e as Error).message;
    end(stop.signal.aborted ? 'stopped' : 'failed', [], stop.signal.aborted ? undefined : why);
    await tellExtern(r, stop.signal.aborted ? 'Stopped.' : why, stop.signal.aborted ? 'stopped' : 'failed').catch(() => {});
    if (!stop.signal.aborted) {
      const { logError } = await import('../errors.js');
      logError({ source: 'run', message: `Job ${r.kind} (${r.client}): ${why}`, userId: r.owner_id, ref: `job:${r.id}` });
    }
  } finally {
    running.delete(r.id);
    done();
  }
}

/** At the start: what a restart cut off waits for its turn again. */
export function startOutsideJobs(): void {
  db.prepare("UPDATE outside_jobs SET status = 'queued' WHERE status = 'running'").run();
  started = true;
  kick();
}

// ---- a model for ComfyUI ----

export interface ModelFile {
  url: string;
  page: string;
  file: string;
  folder: string;
  dest: string;
  size: number;
  sha256?: string;
  licence: string;
}

/** Reads a Hugging Face link: which file, how big, which licence. Only model files, only into ComfyUI's model folders. */
export async function modelFromLink(link: string, folder: string, modelsDir: string, signal: AbortSignal): Promise<ModelFile> {
  const u = (() => {
    try {
      return new URL(link.trim());
    } catch {
      return undefined;
    }
  })();
  if (u?.protocol !== 'https:' || u.hostname !== 'huggingface.co') throw new Error('Only links of https://huggingface.co');
  const [owner, repo, way, rev, ...path] = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (!owner || !repo || !/^[\w.-]+$/.test(owner + repo)) throw new Error('This link names no model page');
  const { headMeta, hfResolveUrl } = await import('./download.js');
  const token = (await import('../lab/hf.js')).token();
  const headers: Record<string, string> = { 'user-agent': 'HiveMind', ...(token && { authorization: `Bearer ${token}` }) };
  const res = await fetch(`https://huggingface.co/api/models/${owner}/${repo}`, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  if (!res.ok) throw new Error(`Hugging Face: HTTP ${res.status} for ${owner}/${repo}`);
  const info = (await res.json()) as { siblings?: { rfilename: string }[]; cardData?: { license?: string | string[]; license_name?: string }; tags?: string[] };
  const MODEL = /\.(safetensors|gguf)$/i;
  const all = (info.siblings ?? []).map((s) => s.rfilename).filter((f) => MODEL.test(f));
  const asked = ['blob', 'resolve'].includes(way) ? path.join('/') : '';
  if (asked && !MODEL.test(asked)) throw new Error('Only .safetensors and .gguf files');
  if (!asked && all.length !== 1) throw new Error(all.length ? `${owner}/${repo} has ${all.length} model files. Give the link of one: ${all.slice(0, 20).join(', ')}` : `${owner}/${repo} has no .safetensors or .gguf file`);
  const file = asked || all[0];
  if (!all.includes(file)) throw new Error(`There is no file ${file} in ${owner}/${repo}`);
  if (!/^[\w-]{1,40}$/.test(folder) || !existsSync(join(modelsDir, folder)) || !statSync(join(modelsDir, folder)).isDirectory()) throw new Error(`ComfyUI has no model folder "${folder}"`);
  const url = hfResolveUrl('https://huggingface.co', `${owner}/${repo}`, file, asked ? rev : 'main');
  const meta = await headMeta(url, headers, signal);
  if (!meta.size) throw new Error('Hugging Face does not say how big this file is, so it cannot be checked: not downloaded');
  const l = info.cardData?.license_name ?? info.cardData?.license ?? info.tags?.find((t) => t.startsWith('license:'))?.slice(8);
  return { url, page: `https://huggingface.co/${owner}/${repo}`, file: basename(file), folder, dest: join(modelsDir, folder, basename(file)), size: meta.size, ...(meta.sha256 && { sha256: meta.sha256 }), licence: [l].flat().join(', ') || 'not given' };
}
