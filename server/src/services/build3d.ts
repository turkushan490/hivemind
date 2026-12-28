// R292: the live view of Blender in the chat, and how a finished model was made. hm_steps.py writes one line per step;
// runBlender passes them on as they come. While it builds (and some minutes after) they are here in memory, per build, for
// the owner's page only; a model that is kept gets them zipped next to its files. The shapes never go into the chat's
// history or to the model. "Download video": the page draws the pictures (the same player), ffmpeg here makes the .mp4.
import type { ChatEvent } from '@hivemind/shared';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { BlenderResult } from './blender.js';

export type BuildEvent = Extract<ChatEvent, { type: 'build3d' }>;

interface Build {
  chatId: string;
  name: string;
  script: string;
  lines: string[];
  state: BuildEvent['state'];
  error?: string;
  at: number;
}
const builds = new Map<string, Build>();
const KEEP_MS = 15 * 60_000;
const MOST = 12;
/** One answer to the page: about this much, the rest comes with its next question. */
const ANSWER = 3 * 1024 * 1024;

function tidy() {
  const now = Date.now();
  for (const [id, b] of builds) if (b.state !== 'running' && now - b.at > KEEP_MS) builds.delete(id);
  for (const [id, b] of builds) if (builds.size > MOST && b.state !== 'running') builds.delete(id);
}

const how = new WeakMap<object, { data: Buffer; steps: number }>();
/** The zipped steps of a build that worked (kept with the version). */
export const howMade = (r: object) => how.get(r);

const zip = promisify(gzip);
export const stepCount = (lines: readonly string[]) => lines.filter((l) => l.startsWith('{"n":')).length;
export async function packSteps(name: string, script: string, lines: readonly string[]) {
  return zip(Buffer.from([JSON.stringify({ head: 1, name, script }), ...lines].join('\n')), { level: 6 });
}

/** Runs one build and lets the page follow it. The build is the same with or without anybody looking. */
export async function buildLive(chatId: string, name: string, script: string, tell: ((e: BuildEvent) => void) | undefined, run: (onSteps: (lines: string[]) => void) => Promise<BlenderResult>): Promise<BlenderResult> {
  tidy();
  const id = randomUUID();
  const b: Build = { chatId, name, script, lines: [], state: 'running', at: Date.now() };
  builds.set(id, b);
  let told = false;
  const start = () => {
    if (!told) tell?.({ type: 'build3d', id, chat: chatId, name, state: 'running' });
    told = true;
  };
  try {
    const r = await run((lines) => {
      b.lines.push(...lines);
      start();
    });
    b.state = r.ok ? 'done' : 'failed';
    if (!r.ok) b.error = r.error;
    if (r.ok && stepCount(b.lines)) {
      try {
        how.set(r, { data: await packSteps(name, script, b.lines), steps: stepCount(b.lines) });
      } catch {
        /* no replay then: the model itself is fine */
      }
    }
    return r;
  } catch (e) {
    b.state = 'failed';
    b.error = (e as Error).message;
    throw e;
  } finally {
    b.at = Date.now();
    if (told) tell?.({ type: 'build3d', id, chat: chatId, name, state: b.state === 'done' ? 'done' : 'failed', ...(b.error && { error: b.error.slice(0, 300) }) });
  }
}

/** The steps of a build of this chat from line `from` on (undefined: not here, or another chat's). */
export function buildSteps(chatId: string, id: string, from: number) {
  const b = builds.get(id);
  if (!b || b.chatId !== chatId) return undefined;
  const start = Math.max(0, Math.floor(from) || 0);
  let to = start;
  for (let bytes = 0; to < b.lines.length && (to === start || bytes < ANSWER); to++) bytes += b.lines[to].length;
  return { name: b.name, state: b.state, ...(b.error && { error: b.error }), ...(start === 0 && { script: b.script }), lines: b.lines.slice(start, to), next: to, more: to < b.lines.length };
}

// ---- The video -----------------------------------------------------------------------------------------------------

export const VIDEO_FPS = 24;
const VIDEO_BYTES = 200 * 1024 * 1024;
const VIDEO_FRAMES = VIDEO_FPS * 40;
const QUIET_MS = 120_000;

interface Video {
  owner: string;
  chatId: string;
  path: string;
  dir: string;
  ff: ChildProcess;
  bytes: number;
  frames: number;
  err: string;
  ended: Promise<number | null>;
  timer: NodeJS.Timeout;
}
const videos = new Map<string, Video>();
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export function dropVideo(id: string) {
  const v = videos.get(id);
  if (!v) return;
  videos.delete(id);
  clearTimeout(v.timer);
  v.ff.kill('SIGKILL');
  rmSync(v.dir, { recursive: true, force: true });
}

export const videoBusy = (path: string) => [...videos.values()].some((v) => v.path === path);

/** ffmpeg waits for JPEG pictures on its input. path: the model's build file (says where the video goes). */
export function startVideo(owner: string, chatId: string, path: string, bin = process.env.FFMPEG_BIN || 'ffmpeg'): string {
  if (videoBusy(path)) throw fail(409, 'This video is being made on another page right now');
  if (videos.size >= 3) throw fail(429, 'Other videos are being made right now: try again in a minute');
  const dir = mkdtempSync(join(tmpdir(), 'hm-video-'));
  const id = randomUUID();
  const args = ['-loglevel', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(VIDEO_FPS), '-i', 'pipe:0', '-vf', 'scale=1280:720:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-profile:v', 'main', '-color_range', 'tv', '-preset', 'veryfast', '-crf', '21', '-threads', '4', '-movflags', '+faststart', join(dir, 'out.mp4')];
  const ff = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const v: Video = { owner, chatId, path, dir, ff, bytes: 0, frames: 0, err: '', ended: new Promise((res) => (ff.on('close', res), ff.on('error', () => res(null)))), timer: setTimeout(() => dropVideo(id), QUIET_MS) };
  ff.on('error', (e) => (v.err = e.message));
  ff.stdin!.on('error', () => {});
  ff.stderr!.on('data', (d: Buffer) => (v.err = (v.err + d.toString()).slice(-2000)));
  videos.set(id, v);
  return id;
}

const mine = (id: string, owner: string, chatId: string) => {
  const v = videos.get(id);
  if (!v || v.owner !== owner || v.chatId !== chatId) throw fail(404, 'This video is not being made any more');
  return v;
};

/** The next pictures, one JPEG after the other. */
export async function addFrames(id: string, owner: string, chatId: string, data: Buffer, frames: number) {
  const v = mine(id, owner, chatId);
  if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw fail(400, 'Not JPEG pictures');
  v.bytes += data.length;
  v.frames += Math.max(1, Math.floor(frames) || 1);
  if (v.bytes > VIDEO_BYTES || v.frames > VIDEO_FRAMES) {
    dropVideo(id);
    throw fail(413, 'The video is too long');
  }
  v.timer.refresh();
  if (v.ff.exitCode !== null) throw fail(500, `The video could not be made: ${v.err.split('\n')[0] || 'ffmpeg stopped'}`);
  if (!v.ff.stdin!.write(data)) await Promise.race([new Promise((r) => v.ff.stdin!.once('drain', r)), v.ended]);
}

/** No more pictures: the finished .mp4 and the build file it belongs to. */
export async function endVideo(id: string, owner: string, chatId: string): Promise<{ data: Buffer; path: string }> {
  const v = mine(id, owner, chatId);
  try {
    v.ff.stdin!.end();
    v.timer.refresh();
    const code = await v.ended;
    if (code !== 0) throw fail(500, `The video could not be made: ${v.err.split('\n')[0] || 'ffmpeg stopped'}`);
    return { data: readFileSync(join(v.dir, 'out.mp4')), path: v.path };
  } finally {
    dropVideo(id);
  }
}
