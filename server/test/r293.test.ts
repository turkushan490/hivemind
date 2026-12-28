// R293: the tool box: small in the request, found by name or by need, and every tool in it really does its work.
import type { ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { BoxOpts } from '../src/agent/boxTools.js';
import type { AgentTool } from '../src/agent/chatAgent.js';
import { testApp } from './helpers.js';

const has = (bin: string, ...a: string[]) => spawnSync(bin, a).status === 0;
const ffmpeg = has('ffmpeg', '-version') && has('ffprobe', '-version');
const plot = has('python3', '-c', 'import matplotlib');
const sig = () => new AbortController().signal;
let mod: typeof import('../src/agent/boxTools.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let files: typeof import('../src/services/files.js');
let agent: typeof import('../src/agent/chatAgent.js');
let base: ChatModelSettings;
let user: BoxOpts['user'];
beforeAll(async () => {
  const { db } = await testApp('r293', [['b1', 'user']]);
  [mod, store, folder, files, agent] = await Promise.all([import('../src/agent/boxTools.js'), import('../src/services/chatStore.js'), import('../src/services/chatFolder.js'), import('../src/services/files.js'), import('../src/agent/chatAgent.js')]);
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
  user = db.prepare("SELECT * FROM users WHERE id = 'b1'").get() as unknown as BoxOpts['user'];
});

const NL = { name: 'Utrecht', country: 'Netherlands', country_code: 'NL', admin1: 'Utrecht', latitude: 52.09, longitude: 5.12, timezone: 'Europe/Amsterdam' };
const JP = { name: 'Tokyo', country: 'Japan', country_code: 'JP', latitude: 35.69, longitude: 139.69, timezone: 'Asia/Tokyo' };
/** What the public services answer. */
const web = (u: string): unknown => {
  if (u.includes('geocoding')) return { results: /Tokyo/.test(u) ? [JP] : /Utrecht/.test(u) ? [NL] : [] };
  if (u.includes('forecast')) return { current: { time: '2026-12-28T10:00', temperature_2m: 4.1, apparent_temperature: 0.5, weather_code: 61, wind_speed_10m: 22 }, daily: { time: ['2026-12-28'], weather_code: [3], temperature_2m_max: [6], temperature_2m_min: [1], precipitation_sum: [2.4], precipitation_probability_max: [80], wind_speed_10m_max: [35] } };
  if (u.includes('frankfurter')) return { date: '2026-12-24', rates: { EUR: 0.9 } };
  if (u.includes('nager')) return [{ date: '2027-04-27', localName: 'Koningsdag', name: "King's Day", global: true }];
  if (u.includes('list=search')) return { query: { search: [{ title: 'Blender (software)' }, { title: 'Blender' }] } };
  if (u.includes('prop=extracts')) return { query: { pages: { 1: { title: 'Blender (software)', extract: 'Blender is a 3D program.\nIt was first released in 1994.\nIt has a dolphin?' } } } };
  if (u.includes('/contents/src/a.js')) return { path: 'src/a.js', encoding: 'base64', content: Buffer.from('let a = 1').toString('base64'), html_url: 'https://github.com/o/r/blob/main/src/a.js' };
  if (u.includes('/issues?')) return [{ number: 4, title: 'It breaks', state: 'open', created_at: '2026-12-01', comments: 2 }, { number: 5, title: 'A pull', state: 'open', created_at: '2026-12-02', pull_request: {} }];
  if (u.includes('registry.npmjs')) return { 'dist-tags': { latest: '9.1.0' }, description: 'A library', readme: '# Start\nhello\n# Colours\nuse paint()' };
  return undefined;
};
const setup = (o: Partial<BoxOpts> = {}) => {
  const chat = store.createChat('b1', { title: 'R293', lock: 'locked' });
  const list = mod.boxTools({ user, chat, chatPictures: [], project: () => ({ id: 'x', name: 'x' }), get: async (u) => (/\.xml/.test(u) ? { status: 200, body: '<rss><item><title><![CDATA[News &amp; more]]></title><pubDate>Mon</pubDate><link>https://e.com/1</link><description>Text</description></item></rss>' } : web(u) ? { status: 200, body: JSON.stringify(web(u)) } : { status: 404, body: '' }), now: () => new Date(2026, 11, 28, 12), ...o });
  const go = (name: string, a: Record<string, unknown>) => list.find((t) => t.def.function.name === name)!.run(a, sig());
  return { chat, list, go };
};

describe('counting', () => {
  it('units', () => {
    const c = (v: number, a: string, b: string) => mod.convertUnits(v, a, b);
    expect(c(55, 'inch', 'cm')).toBeCloseTo(139.7);
    expect(c(100, '°F', 'celsius')).toBeCloseTo(37.778, 2);
    expect(c(10, 'kg', 'pounds')).toBeCloseTo(22.046, 2);
    expect(c(1, 'GiB', 'MB')).toBeCloseTo(1073.74, 1);
    expect(() => c(1, 'kg', 'cm')).toThrow(/weight and cm a length/);
    expect(() => c(1, 'blub', 'cm')).toThrow(/Unknown unit "blub"/);
  });
  it('dates', async () => {
    const { go } = setup();
    expect((await go('date_math', { from: '2026-12-27', to: '2027-03-14' })).text).toMatch(/Sunday 2026-12-27 \(week 52\) to Sunday 2027-03-14 \(week 10\): 77 days \(11 weeks and 0 days; 55 days/);
    expect((await go('date_math', { from: '31-01-2027', add: 1, unit: 'months' })).text).toMatch(/2027-02-28/);
    expect((await go('date_math', { from: 'today', add: 3, unit: 'workdays' })).text).toMatch(/Thursday 2026-12-31/);
    await expect(go('date_math', { from: '2027-02-30' })).rejects.toThrow(/no real date/);
  });
  it('what differs between two texts, also from a file', async () => {
    const { chat, go } = setup();
    folder.saveInChatFolder('b1', chat, 'old.txt', 'a\nb\nc');
    expect((await go('compare_texts', { a: 'old.txt', b: 'a\nB\nc\nd' })).text).toMatch(/3 lines differ.*- 2: b\n\+ 2: B\n\+ 4: d/s);
    expect((await go('compare_texts', { a: 'x\n', b: 'x\n' })).text).toMatch(/exactly the same/);
  });
});

describe('public services', () => {
  it('weather, money, time, distance, holidays', async () => {
    const { go } = setup();
    expect((await go('weather', { place: 'Utrecht' })).text).toMatch(/Utrecht, Utrecht, Netherlands, now.*4\.1 °C.*light rain[^]*1 to 6 °C, overcast, rain 2\.4 mm \(chance 80 %\)/);
    expect((await go('convert_currency', { amount: '10', from: 'usd', to: 'eur' })).text).toBe('10 USD = 9.00 EUR (rate 0.9, 2026-12-24, European Central Bank).');
    expect((await go('world_time', { places: ['Utrecht', 'Tokyo'], time: '09:00' })).text).toMatch(/Utrecht.*09:00[^]*Tokyo.*17:00/);
    expect((await go('distance', { from: 'Utrecht', to: 'Tokyo' })).text).toMatch(/: 9[23]\d\d km in a straight line/);
    expect((await go('public_holidays', { country: 'nl', year: 2027 })).text).toMatch(/2027-04-27 \(Tuesday\): Koningsdag/);
  });
  it('an article, a repository, a package, a feed', async () => {
    const { go } = setup();
    const w = await go('wikipedia', { topic: 'Blender', find: 'released' });
    expect(w.text).toMatch(/1994/);
    expect(w.pages?.[0].text).toMatch(/dolphin/);
    expect((await go('github_read', { repo: 'https://github.com/o/r', what: 'issues' })).text).toBe('#4 It breaks (open, 2026-12-01, 2 comments)');
    expect((await go('github_read', { repo: 'o/r', path: 'src/../src/a.js' }).catch((e) => ({ text: String(e) }))).text).toMatch(/let a = 1|no public repository/);
    expect((await go('library_docs', { name: 'lib', find: 'colours' })).text).toMatch(/9\.1\.0[^]*paint\(\)/);
    expect((await go('read_feed', { url: 'https://93.184.216.34/f.xml' })).text).toMatch(/- News & more \(Mon\) https:\/\/e\.com\/1/);
  });
  it('says what to do next when a place, a repository or the service is not there', async () => {
    const { go } = setup();
    await expect(go('weather', { place: 'Xyzzy' })).rejects.toThrow(/No place called "Xyzzy"/);
    await expect(go('github_read', { repo: 'no/no' })).rejects.toThrow(/no public repository/);
    await expect(go('read_feed', { url: 'http://192.168.0.6/f.xml' })).rejects.toThrow();
    await expect(setup({ get: async () => ({ status: 429, body: '' }) }).go('weather', { place: 'Utrecht' })).rejects.toThrow(/Use search_web instead, do not try again/);
  });
});

describe('files of this chat', () => {
  it('packs and opens a zip; two files of one name both stay', async () => {
    const { chat, go } = setup();
    folder.saveInChatFolder('b1', chat, 'a.txt', 'one');
    folder.saveInChatFolder('b1', chat, 'a.txt', 'two', { sub: 'made' });
    const paths = folder.listChatFolder(chat.id).map((f) => f.path);
    await go('zip_files', { files: paths, name: 'all' });
    expect((await go('unzip_file', { file: 'all.zip' })).text).toMatch(/has 2 files:\n- a\.txt \(3 bytes\)\n- a-2\.txt/);
    expect((await go('unzip_file', { file: 'all.zip', take: ['a-2.txt'] })).text).toMatch(/Made a-2\.txt/);
    await expect(go('unzip_file', { file: 'all.zip', take: ['b'] })).rejects.toThrow(/It has: a\.txt/);
  });
  it('never a file of another chat', async () => {
    const other = setup().chat;
    const rel = folder.saveInChatFolder('b1', other, 'secret.txt', 's');
    await expect(setup().go('zip_files', { files: [rel] })).rejects.toThrow(/no files yet|no file/);
    await expect(setup().go('zip_files', { files: ['../../x'] })).rejects.toThrow(/no files yet|no file/);
  });
  it('two pictures next to each other, and the text of one', async () => {
    const seen: [number, string][] = [];
    const { chat, go } = setup({ lookAt: async (p, q) => (seen.push([p.length, q]), 'A is red') });
    for (const n of ['a.png', 'b.png']) folder.saveInChatFolder('b1', chat, n, Buffer.from([137, 80, 78, 71]));
    expect((await go('compare_pictures', { a: 'a.png', b: 'b.png' })).text).toBe('A is red');
    await go('read_picture_text', { picture: 'a.png' });
    expect(seen.map((s) => s[0])).toEqual([2, 1]);
  });
  it('without a vision model or speech those tools are not there', () => {
    expect(setup().list.map((t) => t.def.function.name)).not.toEqual(expect.arrayContaining(['watch_video']));
    expect(setup().list.some((t) => t.def.function.name === 'transcribe')).toBe(false);
  });
  it('a chart with wrong numbers is refused with why', async () => {
    const { go } = setup();
    await expect(go('draw_chart', { kind: 'bar', labels: ['a', 'b'], series: [{ name: 'x', values: [1] }] })).rejects.toThrow(/1 values for 2 labels/);
    await expect(go('draw_chart', { kind: 'pie', labels: ['a'], series: [{ name: 'x', values: ['much'] }] })).rejects.toThrow(/must be a number/);
  });
  it.skipIf(!plot)('draws a real chart', async () => {
    const { chat, go } = setup();
    for (const kind of ['bar', 'line', 'pie']) {
      const r = await go('draw_chart', { kind, title: `Kosten ${kind}`, labels: ['huur', 'eten'], series: [{ name: '€', values: [950, 400] }], unit: '€' });
      expect(readFileSync(files.safePath(r.shots![0])).subarray(1, 4).toString()).toBe('PNG');
    }
    expect(folder.listChatFolder(chat.id)).toHaveLength(3);
  });
  it.skipIf(!ffmpeg)('cuts, resizes, takes the sound out, watches and listens to a real video', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hm-v-')), 'v.mp4');
    expect(has('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240:d=6', '-f', 'lavfi', '-i', 'sine=d=6', '-pix_fmt', 'yuv420p', f)).toBe(true);
    const looked: number[] = [];
    const { chat, go } = setup({ lookAt: async (p) => (looked.push(p.length), 'bars'), hear: async (w) => `${w.length > 100_000}` });
    folder.saveInChatFolder('b1', chat, 'v.mp4', readFileSync(f));
    expect((await go('media_info', { file: 'v.mp4' })).text).toMatch(/6\.0 seconds\npicture: h264, 320 x 240, 25 pictures per second\naudio/);
    await go('change_media', { file: 'v.mp4', start: '0:01', end: 3, width: 160, turn: 90, speed: 2 });
    expect((await go('media_info', { file: 'v-changed.mp4' })).text).toMatch(/1\.0 seconds\npicture: h264, 160 x 21\d/);
    await go('change_media', { file: 'v.mp4', to: 'mp3' });
    expect((await go('media_info', { file: 'v-changed.mp3' })).text).toMatch(/^v-changed\.mp3: .*\naudio: mp3/);
    for (const to of ['gif', 'png']) expect((await go('change_media', { file: 'v.mp4', to, end: 1 })).shots).toHaveLength(1);
    expect((await go('watch_video', { file: 'v.mp4', question: 'what?' })).text).toMatch(/3 pictures were looked at.*bars/s);
    expect(looked).toEqual([3]);
    expect((await go('transcribe', { file: 'v.mp4' })).text).toBe('[0:00] true');
    await expect(go('change_media', { file: 'v.mp4', start: 9 })).rejects.toThrow(/6\.0 seconds long/);
    // A list of files that calls itself a video may not read other files.
    folder.saveInChatFolder('b1', chat, 'trick.mp4', "ffconcat version 1.0\nfile '/etc/passwd'\n");
    await expect(go('media_info', { file: 'trick.mp4' })).rejects.toThrow();
  });
});

describe('the box', () => {
  const box = async () => (await import('../src/agent/toolBox.js'));
  it('is small, and gives a tool by name or by need', async () => {
    const { findTool } = await box();
    const { list } = setup({ lookAt: async () => '', hear: async () => '' });
    expect(list.length).toBeGreaterThanOrEqual(22);
    const got: string[] = [];
    const t = findTool(list, (x) => got.push(...x.map((y) => y.def.function.name)));
    // The names of all together cost far less than the tools themselves.
    expect(JSON.stringify(t.def).length).toBeLessThan(JSON.stringify(list.map((x) => x.def)).length * 0.3);
    expect((await t.run({ names: ['weather'] }, sig())).text).toMatch(/Loaded, call it now:\nweather: .*"place"/s);
    await t.run({ need: 'rate of the currency dollar' }, sig());
    await t.run({ names: ['transcribe_video'] }, sig());
    expect(got[0]).toBe('weather');
    expect(got).toEqual(expect.arrayContaining(['convert_currency', 'transcribe']));
    expect((await t.run({ need: 'qqq' }, sig())).failed).toBe(true);
  });
  it('in a chat: the model sees find_tool, takes one, and then has it; a direct call works too', async () => {
    const { list } = setup();
    const plain: AgentTool = { def: { type: 'function', function: { name: 'search_web', description: 'x', parameters: { type: 'object', properties: {} } } }, label: () => 'x', run: async () => ({ text: 'x' }) };
    const steps = [{ name: 'find_tool', args: { names: ['weather'] } }, { name: 'weather', args: { place: 'Utrecht' } }, { name: 'convert_units', args: { value: 1, from: 'inch', to: 'cm' } }];
    const offered: string[][] = [];
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const chat = store.createChat('b1', { title: 'R293', lock: 'locked' });
    let n = 0;
    let heard = '';
    const deps = {
      settings: () => ({ ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: false } }) as ChatModelSettings,
      tools: () => [plain, ...list],
      pollMs: 5,
      stream: async function* (_o: string, model: string, req: { messages: { content: unknown }[]; json?: unknown; tools?: { function: { name: string } }[] }) {
        if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['search'] }) };
        else if (req.json) yield { type: 'token', text: '{"parts":[],"facts":[]}' };
        else {
          if (req.tools) offered.push(req.tools.map((t) => t.function.name));
          heard = JSON.stringify(req.messages);
          const s = req.tools ? steps[n++] : undefined;
          if (s) yield { type: 'tool_call', index: 0, id: `c${n}`, name: s.name, arguments: JSON.stringify(s.args) };
          else yield { type: 'token', text: 'It is 4.1 °C in Utrecht, with light rain.' };
        }
        yield { type: 'done', inputTokens: 10 };
      },
    } as never;
    const message = { id: 'u', role: 'user', text: 'What is the weather in Utrecht right now?', createdAt: new Date().toISOString() } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'b1', chat, history: [], message, attachments: [], signal: sig() }, deps)) evs.push(e);
    expect(offered[0]).toContain('find_tool');
    expect(offered[0]).not.toContain('weather');
    expect(offered[1]).toContain('weather');
    expect(offered[1]).not.toContain('distance');
    expect(heard).toContain('feels like 0.5');
    expect(heard).toContain('1 inch = 2.54 cm');
    expect(evs.find((e) => e.type === 'error')).toBeUndefined();
  });
});
