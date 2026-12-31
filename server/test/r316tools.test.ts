// R316 (r294 block F): a sound file, clips together, a working page, and finding a skill.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MoreMakeOpts } from '../src/agent/moreMakeTools.js';
import { testApp } from './helpers.js';

const ffmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);
let m: typeof import('../src/agent/moreMakeTools.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let files: typeof import('../src/services/files.js');
let skills: typeof import('../src/services/skills.js');
let user: MoreMakeOpts['user'];
beforeAll(async () => {
  const { db } = await testApp('r316tools', [['m1', 'user']]);
  [m, store, folder, files, skills] = await Promise.all([import('../src/agent/moreMakeTools.js'), import('../src/services/chatStore.js'), import('../src/services/chatFolder.js'), import('../src/services/files.js'), import('../src/services/skills.js')]);
  user = db.prepare("SELECT * FROM users WHERE id = 'm1'").get() as unknown as MoreMakeOpts['user'];
}, 60_000);
const setup = (o: Partial<MoreMakeOpts> = {}) => {
  const chat = store.createChat('m1', { title: 'R316', lock: 'locked' });
  const list = m.moreMakeTools({ user, chat, chatPictures: [], ...o });
  const go = (name: string, a: Record<string, unknown>) => list.find((t) => t.def.function.name === name)!.run(a, new AbortController().signal);
  const names = () => folder.listChatFolder(chat.id).map((f) => f.name);
  const made = (name: string) => readFileSync(files.safePath(folder.listChatFolder(chat.id).find((f) => f.name === name)!.path));
  return { chat, go, names, made };
};
/** A PCM wav of `n` bytes of sound. */
const wav = (n: number) => {
  const b = Buffer.alloc(44 + n, 1);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + n, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(n, 40);
  return b;
};

describe('make_voice_file', () => {
  it('reads a long text in pieces and saves one good file', async () => {
    const said: string[] = [];
    const { go, made } = setup({ speak: async (t) => (said.push(t), { audio: wav(100), type: 'audio/wav' }) });
    await go('make_voice_file', { text: 'The dragon Grumbor sleeps under the hill. '.repeat(70), name: 'grumbor' });
    expect(said.length).toBeGreaterThan(1);
    expect(said.join(' ')).toBe('The dragon Grumbor sleeps under the hill. '.repeat(70).trim());
    const f = made('grumbor.wav');
    expect(f.readUInt32LE(40)).toBe(said.length * 100);
    expect(f.length).toBe(44 + said.length * 100);
  });
  it('says plainly that there is no voice, and saves nothing', async () => {
    const { go, names } = setup({ speak: async () => Promise.reject(Object.assign(new Error('x'), { name: 'TtsNotConfigured' })) });
    await expect(go('make_voice_file', { text: 'Hello' })).rejects.toThrow(/Settings → Voice/);
    expect(names()).toEqual([]);
  });
});

describe('join_media', () => {
  it('writes subtitles, and refuses times that cannot be', () => {
    expect(m.srtOf([{ start: '0:01', end: 2.5, text: 'Hi' }], 5)).toBe('1\n00:00:01,000 --> 00:00:02,500\nHi\n');
    expect(() => m.srtOf([{ start: 9, end: 10, text: 'x' }], 5)).toThrow(/the film is 5.0 seconds/);
  });
  it.skipIf(!ffmpeg)('really joins two clips with music and subtitles', async () => {
    const { chat, go, made } = setup();
    const make = (args: string[], ext: string) => spawnSync('ffmpeg', ['-v', 'error', ...args, '-f', ext, ...(ext === 'mp4' ? ['-movflags', 'frag_keyframe+empty_moov'] : []), '-'], { maxBuffer: 1e8 }).stdout;
    folder.saveInChatFolder('m1', chat, 'a.mp4', make(['-f', 'lavfi', '-i', 'testsrc=s=320x240:d=2', '-pix_fmt', 'yuv420p'], 'mp4'));
    folder.saveInChatFolder('m1', chat, 'b.mp4', make(['-f', 'lavfi', '-i', 'testsrc=s=200x200:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-pix_fmt', 'yuv420p'], 'mp4'));
    folder.saveInChatFolder('m1', chat, 'm.mp3', make(['-f', 'lavfi', '-i', 'sine=d=1'], 'mp3'));
    const r = await go('join_media', { files: ['a.mp4', 'b.mp4'], music: 'm.mp3', subtitles: [{ start: 0, end: 1, text: 'Hi' }], name: 'film' });
    expect(r.text).toContain('3 seconds, 320 x 240');
    expect(made('film.mp4').length).toBeGreaterThan(1000);
  }, 60_000);
});

describe('show_page', () => {
  it('shows a page without internet, changes it in place, and says what is wrong', async () => {
    const { go, made, names } = setup();
    const r = await go('show_page', { name: 'tip', html: '<p id="o">10</p><script>document.getElementById("o").textContent = 5 * 3</script>' });
    expect(r.link).toMatch(/tip\.page\.html/);
    expect(made('tip.page.html').toString()).toMatch(/^<!doctype html>.*default-src 'none'/);
    await go('show_page', { file: 'tip.page.html', edits: [{ find: '5 * 3', replace: '5 * 4' }] });
    expect(made('tip.page.html').toString()).toContain('5 * 4');
    expect(names()).toEqual(['tip.page.html']);
    await expect(go('show_page', { html: '<script>let a = ;</script><p>x</p>' })).rejects.toThrow(/script does not work/);
    await expect(go('show_page', { html: '<script src="https://x.test/a.js"></script>' })).rejects.toThrow(/no internet/);
    await expect(go('show_page', { file: 'tip.page.html', edits: [{ find: 'nope', replace: '' }] })).rejects.toThrow(/not in the page/);
  });
});

describe('find_skill', () => {
  it('finds the skill by what is needed, else names what there is', async () => {
    const md = (name: string, description: string) => [{ path: 'SKILL.md', data: Buffer.from(`---\nname: ${name}\ndescription: ${description}\n---\nDo it well.`) }];
    skills.saveSkill(user, md('bread-baker', 'Bakes sourdough bread step by step'));
    skills.saveSkill(user, md('letter-writer', 'Writes formal letters'));
    const { go } = setup();
    expect((await go('find_skill', { need: 'a formal letter' })).text).toMatch(/^- letter-writer/);
    expect((await go('find_skill', { need: 'zzz' })).text).toMatch(/No skill has those words.*bread-baker/);
  });
});
