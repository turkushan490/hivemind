// R294: what the tools in the tool box share: checked arguments, running a program without a shell, and the files of the
// chat they work on (read from, saved to). Taken out of boxTools.ts so every tool file uses the same rules.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chat } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { findChatFile, saveInChatFolder } from '../services/chatFolder.js';
import { readOwnFile, safePath } from '../services/files.js';
import type { AgentTool, ChatPicture } from './chatAgent.js';

export type Json = Record<string, any>;
export const S = { type: 'string' } as const;
export const N = { type: 'number' } as const;
export const B = { type: 'boolean' } as const;
export const list = (items: object) => ({ type: 'array', items }) as const;
export const oneOf = (...values: string[]) => ({ type: 'string', enum: values }) as const;

export const str = (v: unknown, what: string): string => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  if (!s) throw new Error(`Give ${what}`);
  return s;
};
export const num = (v: unknown, what: string): number => {
  const s = String(v ?? '').trim();
  const n = s ? Number(/^-?\d+,\d{1,2}$/.test(s) ? s.replace(',', '.') : s) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number`);
  return n;
};

/** A tool that lies in the box: `brief` = the few words find_tool shows. */
export const boxTool = (name: string, brief: string, description: string, properties: Json, required: string[], label: (a: Json) => string, go: AgentTool['run']): AgentTool => ({
  later: true,
  brief,
  def: { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } },
  label,
  run: go,
});

/** Runs a program without a shell. Its error text comes back in plain words. */
export function run(bin: string, args: string[], signal: AbortSignal, o: { input?: string; ms?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  return new Promise((res, rej) => {
    const c = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(o.ms ?? 180_000)]), ...(o.cwd && { cwd: o.cwd }), ...(o.env && { env: o.env }) });
    let [out, err] = ['', ''];
    c.stdout.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-400_000)));
    c.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    c.stdin.on('error', () => {});
    c.stdin.end(o.input ?? '');
    c.on('error', (e) => rej(new Error(signal.aborted ? 'Stopped' : (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin} is not in this build` : e.name === 'AbortError' || e.name === 'TimeoutError' ? 'It took too long and was stopped: take a shorter piece' : e.message)));
    c.on('close', (code) => (code === 0 ? res(out) : rej(new Error(err.trim().split('\n').slice(-3).join(' ').slice(0, 400) || `${bin} stopped with code ${code}`))));
  });
}
export const PYTHON = () => process.env.PYTHON_BIN || 'python3';
export const FFMPEG = () => process.env.FFMPEG_BIN || 'ffmpeg';
export const FFPROBE = () => process.env.FFPROBE_BIN || 'ffprobe';
export const MEDIA = /\.(mp4|m4v|mov|mkv|webm|avi|mp3|wav|flac|ogg|opus|m4a|aac|gif|png|jpe?g|webp)$/i;
/** Never a playlist or a list of files: those could name other files on the disk. */
export const SAFE_IN = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,flac,ogg,aac,gif,png_pipe,jpeg_pipe,webp_pipe,image2'];

export const fileLink = (rel: string) => `/api/files/raw?path=${encodeURIComponent(rel).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
/** A file name from a title. */
export const nameFrom = (title: unknown, or: string) => String(title || or).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 50) || or;

export async function inTmp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'hm-box-'));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface KitOpts {
  user: User;
  chat: Pick<Chat, 'id' | 'lock'>;
  chatPictures: ChatPicture[];
}

/** The files of this chat only: find one, save a new one in made/. */
export function fileKit(o: KitOpts) {
  const file = (v: unknown, kinds = MEDIA) => {
    const f = findChatFile(o.chat.id, str(v, 'the file of this chat'));
    if (!kinds.test(f.name)) throw new Error(`${f.name} is not the right kind of file for this`);
    return { ...f, full: safePath(f.path) };
  };
  return {
    file,
    save: (name: string, data: Buffer) => {
      const rel = saveInChatFolder(o.user.id, o.chat, name, data, { sub: 'made' });
      const file = rel.split('/').pop()!;
      return { rel, said: `Made ${file} (${Math.max(1, Math.round(data.length / 1024))} KB) in Chat files: [${file}](${fileLink(rel)})`, link: fileLink(rel) };
    },
    picture: (v: unknown): Buffer => {
      const n = Number(v);
      const p = Number.isInteger(n) ? o.chatPictures.find((x) => x.n === n) : undefined;
      return readOwnFile(o.user, p ? p.path : file(v, /\.(png|jpe?g|webp|gif)$/i).path, { run: true });
    },
    probe: async (path: string, signal: AbortSignal) =>
      JSON.parse(
        await run(FFPROBE(), ['-v', 'error', ...SAFE_IN, '-show_format', '-show_streams', '-of', 'json', path], signal, { ms: 20_000 }).catch((e: Error) => {
          throw /not in this build|Stopped|too long/.test(e.message) ? e : new Error('This is no video, sound or picture file that can be read (damaged, or something else under that name)');
        }),
      ) as { format: Json; streams: Json[] },
  };
}
