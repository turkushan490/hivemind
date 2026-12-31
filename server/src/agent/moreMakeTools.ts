// R294: more to make in a chat: a sound file of a text, clips joined into one film (music, subtitles), a small working
// page; and find a skill by what you need.
import { Script } from 'node:vm';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findChatFile } from '../services/chatFolder.js';
import { safePath } from '../services/files.js';
import { skillsForRun } from '../services/skills.js';
import { speak, speakable } from '../services/voice.js';
import { boxTool as t, FFMPEG, fileKit, inTmp, type Json, type KitOpts, list, nameFrom, num, run, S, SAFE_IN, str } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';
import { rank } from './toolBox.js';

// ---- a sound file ----------------------------------------------------------------------------------------------------
/** The format and the samples of a PCM wav. */
function wavParts(b: Buffer): { fmt: Buffer; data: Buffer } {
  let at = 12;
  let fmt: Buffer | undefined;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4);
    const size = Math.min(b.readUInt32LE(at + 4), b.length - at - 8);
    if (id === 'fmt ') fmt = b.subarray(at + 8, at + 8 + size);
    if (id === 'data' && fmt) return { fmt, data: b.subarray(at + 8, at + 8 + size) };
    at += 8 + size + (size % 2);
  }
  throw new Error('The voice sent a sound file that cannot be read');
}
/** Pieces of speech in one file: mp3 frames simply follow each other, wav gets one new header. */
export function joinSpeech(parts: Buffer[]): { data: Buffer; ext: 'wav' | 'mp3' } {
  const wav = (b: Buffer) => b.toString('latin1', 0, 4) === 'RIFF';
  if (parts.every((p) => !wav(p))) return { data: Buffer.concat(parts), ext: 'mp3' };
  if (!parts.every(wav)) throw new Error('The voice changed its sound format halfway: try again');
  const all = parts.map(wavParts);
  if (all.some((p) => !p.fmt.equals(all[0].fmt))) throw new Error('The voice changed its sound format halfway: try again');
  const data = Buffer.concat(all.map((p) => p.data));
  const head = Buffer.alloc(20);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(4 + 8 + all[0].fmt.length + 8 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(all[0].fmt.length, 16);
  const tail = Buffer.alloc(8);
  tail.write('data', 0, 'latin1');
  tail.writeUInt32LE(data.length, 4);
  return { data: Buffer.concat([head, all[0].fmt, tail, data]), ext: 'wav' };
}
/** Whole sentences, at most `max` characters a piece. */
export function pieces(text: string, max = 1200): string[] {
  const out: string[] = [];
  for (const s of text.match(/[^.!?\n]+[.!?]*[\s]*|[.!?\n]+/g) ?? []) {
    for (let i = 0; i < s.length; i += max) {
      const p = s.slice(i, i + max);
      if (out.length && out[out.length - 1].length + p.length <= max) out[out.length - 1] += p;
      else out.push(p);
    }
  }
  return out.map((p) => p.trim()).filter((p) => /[\p{L}\p{N}]/u.test(p));
}

// ---- clips together --------------------------------------------------------------------------------------------------
export interface Clip {
  path: string;
  kind: 'video' | 'picture' | 'sound';
  sound: boolean;
  /** Seconds. */
  long: number;
}
/** The ffmpeg call that joins these. Every clip gets the same size, speed and sound first, else they do not fit. */
export function joinArgs(clips: Clip[], o: { width: number; height: number; out: string; music?: string; musicLevel?: number; subtitles?: string }): string[] {
  const film = clips.some((c) => c.kind !== 'sound');
  const total = clips.reduce((n, c) => n + c.long, 0);
  const inputs = clips.flatMap((c) => [...(c.kind === 'picture' ? ['-loop', '1', '-t', String(c.long)] : []), ...SAFE_IN, '-i', c.path]);
  const parts: string[] = [];
  clips.forEach((c, i) => {
    if (film) parts.push(`[${i}:v]scale=${o.width}:${o.height}:force_original_aspect_ratio=decrease,pad=${o.width}:${o.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`);
    // apad + atrim: the sound is exactly as long as the picture, so the next clip does not shift.
    parts.push(c.sound ? `[${i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${c.long}[a${i}]` : `anullsrc=r=44100:cl=stereo,atrim=0:${c.long}[a${i}]`);
  });
  parts.push(`${clips.map((_, i) => (film ? `[v${i}]` : '') + `[a${i}]`).join('')}concat=n=${clips.length}:v=${film ? 1 : 0}:a=1${film ? '[v]' : ''}[a]`);
  let [v, a] = ['[v]', '[a]'];
  if (o.music) {
    parts.push(`[${clips.length}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${o.musicLevel ?? 0.25},afade=t=out:st=${Math.max(0, total - 2)}:d=2[m]`, '[a][m]amix=inputs=2:duration=first:normalize=0[mix]');
    a = '[mix]';
  }
  if (o.subtitles && film) {
    parts.push(`[v]subtitles=${o.subtitles}[s]`);
    v = '[s]';
  }
  return ['-v', 'error', '-nostdin', '-y', ...inputs, ...(o.music ? ['-stream_loop', '-1', ...SAFE_IN, '-i', o.music] : []), '-filter_complex', parts.join(';'), ...(film ? ['-map', v, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac'] : []), '-map', a, '-t', String(total), '-threads', '4', '-fs', '500M', o.out];
}
const secondsOf = (v: unknown, what: string): number => {
  const s = String(v ?? '').trim().replace(',', '.');
  const m = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) throw new Error(`${what} must be seconds or m:ss`);
  return s.split(':').reduce((n, x) => n * 60 + Number(x), 0);
};
/** Subtitles as an .srt file. */
export function srtOf(rows: unknown, total: number): string {
  const at = (n: number) => new Date(Math.round(n * 1000)).toISOString().slice(11, 23).replace('.', ',');
  if (!Array.isArray(rows) || !rows.length || rows.length > 2000) throw new Error('subtitles is a list of {start, end, text}');
  return rows
    .map((r: Json, i) => {
      const [from, to] = [secondsOf(r?.start, `start of subtitle ${i + 1}`), secondsOf(r?.end, `end of subtitle ${i + 1}`)];
      if (to <= from) throw new Error(`Subtitle ${i + 1} ends before it starts`);
      if (from >= total) throw new Error(`Subtitle ${i + 1} starts at ${from} seconds, but the film is ${total.toFixed(1)} seconds`);
      return `${i + 1}\n${at(from)} --> ${at(to)}\n${str(r.text, `the text of subtitle ${i + 1}`).replace(/[{}]/g, '').replace(/\n{2,}/g, '\n').slice(0, 300)}\n`;
    })
    .join('\n');
}

// ---- a page in the chat ------------------------------------------------------------------------------------------------
/** Pages of show_page end on this: the chat shows them, working, under the answer. */
export const PAGE_END = '.page.html';
/** Stands before everything of the page: no internet, nothing sent away. */
const CLOSED = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">\n`;
/** What is wrong with the page, in words that say what to do. */
export function pageFaults(html: string): string[] {
  const out: string[] = [];
  if (!/<\w+[^>]*>/.test(html)) out.push('This is no HTML: write the whole page');
  const far = /<(?:script|link|img|iframe|audio|video|source)\b[^>]*\b(?:src|href)\s*=\s*["']?\s*((?:https?:)?\/\/[^\s"'>]+)/i.exec(html) ?? /@import\s+(?:url\()?["']?((?:https?:)?\/\/[^\s"')]+)/i.exec(html);
  if (far) out.push(`The page has no internet, so ${far[1].slice(0, 100)} will not load: write the styles and scripts in the page itself`);
  const nets = /\b(fetch\s*\(|XMLHttpRequest|new\s+WebSocket)/.exec(html);
  if (nets) out.push(`The page has no internet: take ${nets[1].replace(/\s*\($/, '')} out and put the data in the page`);
  if (/\b(localStorage|sessionStorage|document\.cookie)\b/.test(html)) out.push('The page cannot store anything (no localStorage or cookies): keep it in a variable');
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\b(src|type\s*=\s*["']?(?:module|application|text\/(?!javascript)))/i.test(m[1])) continue;
    try {
      // Only read, never run.
      new Script(m[2]);
    } catch (e) {
      out.push(`The script does not work: ${(e as Error).message}`);
    }
  }
  return out;
}

export interface MoreMakeOpts extends KitOpts {
  /** Tests pass a stand-in voice. */
  speak?: typeof speak;
}

export function moreMakeTools(o: MoreMakeOpts): AgentTool[] {
  const { file, save, probe } = fileKit(o);
  const say = o.speak ?? speak;
  return [
    t('make_voice_file', 'text to a sound file to keep (voice-over)', 'Reads a text out into a sound file the user can keep. To only read something aloud now, use read_aloud.', { text: S, voice: { type: 'string', description: 'Empty: the voice of Settings' }, speed: { type: 'number', description: '0.5 to 2, normal is 1' }, name: S }, ['text'], () => 'Making a sound file', async (a, signal) => {
      const text = speakable(str(a.text, 'the text to read out'));
      if (text.length > 20_000) throw new Error('The text is over 20000 characters: make several files');
      const speed = a.speed === undefined || a.speed === '' ? undefined : num(a.speed, 'speed');
      if (speed !== undefined && (speed < 0.5 || speed > 2)) throw new Error('speed goes from 0.5 to 2');
      const todo = pieces(text);
      if (!todo.length) throw new Error('There are no words in the text');
      const got: Buffer[] = [];
      const notes = new Set<string>();
      for (const p of todo) {
        if (signal.aborted) throw new Error('Stopped');
        const r = await say(p, o.user.id, { app: true, format: 'mp3', signal, ...(speed && { speed }), ...(a.voice ? { voice: String(a.voice).slice(0, 80) } : {}) }).catch((e: Error) => {
          throw new Error(e.name === 'TtsNotConfigured' || /no server address|browser voice/.test(e.message) ? 'HiveMind has no voice on the server: the user can set one in Settings → Voice' : `The voice did not work: ${e.message}`);
        });
        got.push(r.audio);
        if (r.note) notes.add(r.note);
      }
      const f = joinSpeech(got);
      const s = save(`${nameFrom(a.name, 'voice')}.${f.ext}`, f.data);
      return { text: `${s.said}.${notes.size ? ` Note: ${[...notes].join('; ')}` : ''}`, link: s.link };
    }),
    t('join_media', 'put clips, photos or sounds together; add music and subtitles', 'Joins files of this chat into one, in the order given: videos and pictures to an mp4, only sounds to an mp3. music: a sound file under it. subtitles: put on the picture. One video with music or subtitles is fine too.', { files: list(S), music: S, music_level: { type: 'number', description: '0.05 to 1, normal 0.25' }, subtitles: { type: 'array', items: { type: 'object', properties: { start: S, end: S, text: S } }, description: 'start and end in seconds or m:ss' }, picture_seconds: { type: 'number', description: 'How long a picture stays (default 4)' }, height: { type: 'number', description: 'Default: of the first video' }, name: S }, ['files'], () => 'Putting the clips together', async (a, signal) => {
      const names = [a.files].flat().filter(Boolean);
      if (!names.length || names.length > 40) throw new Error('Give 1 to 40 files');
      const stay = a.picture_seconds === undefined ? 4 : num(a.picture_seconds, 'picture_seconds');
      if (stay < 0.5 || stay > 60) throw new Error('picture_seconds goes from 0.5 to 60');
      const clips: Clip[] = [];
      let size: [number, number] | undefined;
      for (const n of names) {
        const f = file(n);
        const p = await probe(f.full, signal);
        const pic = p.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
        const still = /\.(png|jpe?g|webp)$/i.test(f.name);
        const long = still ? stay : Number(p.format.duration) || 0;
        if (!long) throw new Error(`The length of ${f.name} cannot be read: change it to mp4 or mp3 with change_media first`);
        clips.push({ path: f.full, kind: still ? 'picture' : pic ? 'video' : 'sound', sound: !still && p.streams.some((s) => s.codec_type === 'audio'), long });
        if (pic && (!size || (!still && clips.filter((c) => c.kind === 'video').length === 1))) size = [Number(pic.width), Number(pic.height)];
      }
      const film = clips.some((c) => c.kind !== 'sound');
      if (film && clips.some((c) => c.kind === 'sound')) throw new Error('Films and sounds cannot be in one row: give the sound as music');
      const total = clips.reduce((n, c) => n + c.long, 0);
      if (total > 3600) throw new Error('Together it is over an hour: take fewer or shorter clips');
      const music = a.music ? file(a.music) : undefined;
      if (music && !(await probe(music.full, signal)).streams.some((s) => s.codec_type === 'audio')) throw new Error(`${music.name} has no sound`);
      const level = a.music_level === undefined ? 0.25 : Math.min(1, Math.max(0.05, num(a.music_level, 'music_level')));
      const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
      const [w, h] = size ?? [1280, 720];
      const height = even(a.height === undefined ? Math.min(h, 1080) : Math.max(120, Math.min(2160, num(a.height, 'height'))));
      const subs = Array.isArray(a.subtitles) && a.subtitles.length ? srtOf(a.subtitles, total) : undefined;
      if (subs && !film) throw new Error('Subtitles need a picture: give a video or a photo');
      return inTmp(async (dir) => {
        const ext = film ? 'mp4' : 'mp3';
        if (subs) writeFileSync(join(dir, 's.srt'), subs);
        await run(FFMPEG(), joinArgs(clips, { width: even((w / h) * height), height, out: join(dir, `x.${ext}`), ...(music && { music: music.full, musicLevel: level }), ...(subs && { subtitles: 's.srt' }) }), signal, { ms: 1_200_000, cwd: dir });
        const s = save(`${nameFrom(a.name, 'joined')}.${ext}`, readFileSync(join(dir, `x.${ext}`)));
        return { text: `${s.said}, ${Math.round(total)} seconds${film ? `, ${even((w / h) * height)} x ${height}` : ''}. The old files are still there.`, link: s.link };
      });
    }),
    t('show_page', 'a small working page in the chat: calculator, form, game, table; or change it', 'Shows a small working page in the chat (HTML, styles and script in one). To change it later: file + edits. The page has no internet and stores nothing.', { name: S, html: { type: 'string', description: 'The whole page' }, file: { type: 'string', description: 'The page to change' }, edits: { type: 'array', items: { type: 'object', properties: { find: S, replace: S } }, description: 'Each find: text copied exactly from the page, once' } }, [], (a) => `${a.file ? 'Changing' : 'Making'} the page ${a.name ?? a.file ?? ''}`, async (a) => {
      const old = a.file ? findChatFile(o.chat.id, String(a.file)) : undefined;
      if (old && !old.name.endsWith(PAGE_END)) throw new Error(`${old.name} is not a page made with show_page`);
      let html = String(a.html ?? '');
      if (old && !html.trim()) {
        html = readFileSync(safePath(old.path), 'utf8').replace(CLOSED, '');
        const edits = Array.isArray(a.edits) ? (a.edits as Json[]) : [];
        // The page itself comes back, so the next edit is copied from the real text.
        if (!edits.length) return { text: `The page now:\n${html.slice(0, 30_000)}` };
        for (const e of edits) {
          const find = String(e?.find ?? '');
          const n = find ? html.split(find).length - 1 : 0;
          if (n !== 1) throw new Error(`${n ? `This is in the page ${n} times, copy a longer piece` : 'This is not in the page'}: "${find.slice(0, 120)}". Call show_page with only file to see the page`);
          html = html.replace(find, () => String(e.replace ?? ''));
        }
      }
      if (!html.trim()) throw new Error('Give html (the whole page), or file and edits to change one');
      if (html.length > 400_000) throw new Error('The page is too big (400 KB at most)');
      const bad = pageFaults(html);
      if (bad.length) throw new Error(`Not shown yet. ${bad.join('. ')}`);
      const data = Buffer.from(CLOSED + html);
      if (old) {
        writeFileSync(safePath(old.path), data);
        const link = `/api/files/raw?path=${encodeURIComponent(old.path)}`;
        return { text: `Changed ${old.name}: the user sees the page as it is now under your answer. Say in one sentence what is different.`, link };
      }
      const s = save(`${nameFrom(a.name, 'page')}${PAGE_END}`, data);
      return { text: `The page ${s.rel.split('/').pop()} works under your answer. Do not write its code in the answer; say in a sentence what it does. To change it: show_page with file and edits.`, link: s.link };
    }),
    t('find_skill', 'search a skill by what you need', 'Finds the skills that fit what you need. After that: read_skill with its name.', { need: S }, ['need'], (a) => `Looking for a skill: ${String(a.need ?? '').slice(0, 50)}`, async (a) => {
      const need = str(a.need, 'what you need');
      const all = skillsForRun(o.user, { hidden: o.chat.lock === 'unlocked' });
      const rows = all.list();
      const hit = rank(need, rows, (r) => ({ name: r.name, text: `${r.description} ${(all.raw(r.name) ?? []).map((f) => f.text.slice(0, 4000)).join(' ').slice(0, 8000)}` })).slice(0, 6);
      if (hit.length) return { text: `${hit.map((r) => `- ${r.name}: ${r.description.slice(0, 300)}`).join('\n')}\nRead the one that fits with read_skill; when none fits, work without a skill.` };
      return { text: rows.length ? `No skill has those words. All ${rows.length}: ${rows.map((r) => r.name).join(', ').slice(0, 3000)}` : 'There are no skills yet.' };
    }),
  ];
}
