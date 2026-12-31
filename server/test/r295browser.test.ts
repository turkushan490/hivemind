// R295: the chat's web browser live: the owner sees it, takes the mouse over, logs in himself. Fake sites on this machine
// and a real Chromium, as in r175.test.ts. What he types never reaches the AI.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { browserTools, DONE_BUTTON } from '../src/agent/browserTools.js';
import { readInput } from '../src/api/webLive.js';
import { browserAvailable } from '../src/services/browser.js';
import { redact, WebBrowser, type WebInput } from '../src/services/webBrowser.js';

vi.setConfig({ testTimeout: 45_000, hookTimeout: 45_000 });

const PW = 'grumbor-Horn7';
let server: Server;
let port = 0;
let ok = false;
let posted: string[] = [];
const field = (attrs: string, top: number) => `<input ${attrs} style="position:absolute;left:100px;top:${top}px;width:300px;height:40px">`;
const button = (text: string, top: number, more = '') => `<button ${more} style="position:absolute;left:100px;top:${top}px;width:300px;height:40px">${text}</button>`;
const PAGES: Record<string, string> = {
  '/login': `<title>Grumbor club</title><form method="post" action="/in">${field('name="user" aria-label="Name"', 100)}${field('type="password" name="password"', 200)}${button('Log in', 300)}</form>${button('Show password', 400, `onclick="document.querySelector('[name=password]').type='text'"`)}`,
  // Goes on by itself at the last digit.
  '/code': `<title>Code</title><p>Type your code</p>${field('autocomplete="one-time-code" name="c" oninput="if(this.value.length==6)location.href=\'/coded?c=\'+this.value"', 100)}`,
  '/boxes': `<title>Boxes</title>${[0, 1, 2, 3].map((i) => `<input class="b" maxlength="1" style="position:absolute;left:${100 + i * 60}px;top:100px;width:40px;height:40px" oninput="var n=this.nextElementSibling;n&&n.focus();document.getElementById('o').textContent=[].map.call(document.querySelectorAll('.b'),e=>e.value).join('')">`).join('')}<p id="o" style="margin-top:300px"></p>`,
  '/files': '<title>Files</title><a href="/grumbor.stl" download>Get the model</a><a href="/big.bin" download>Get the big one</a><a href="/plain">Nothing here</a><a href="/grumbor.stl" target="_blank">In a new tab</a>',
  '/plain': '<title>Plain</title><p>Just a page about horned monsters.</p>',
  '/popup': `<title>Shop</title><p>Welcome to the monster shop</p>${button('Sign in with Horn', 100, `onclick="window.open('/horn','h','width=420,height=500')"`)}`,
  '/horn': `<title>Horn login</title>${button('Allow', 100, 'onclick="window.close()"')}`,
  '/lan': `<title>Lan</title>${button('Router', 100, `onclick="window.open('http://192.168.0.1/','_blank')"`)}`,
};
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url ?? '';
      const html = (h: string, code = 200) => void res.writeHead(code, { 'content-type': 'text/html' }).end(h);
      if (url === '/in') {
        posted.push(body);
        const f = new URLSearchParams(body);
        return html(`<title>Hello</title><p>Welcome ${f.get('user')}, your password is ${f.get('password')}</p>`);
      }
      if (url.startsWith('/coded')) return html(`<title>In</title><p>The code ${new URL(url, 'http://x').searchParams.get('c')} was right</p>`);
      // Slower than the page asked for after it: the numbers must still follow the order asked for.
      if (url === '/code') return void setTimeout(html, 500, PAGES[url]);
      if (url === '/grumbor.stl') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="grumbor.stl"' }).end('solid grumbor');
      if (url === '/big.bin') {
        // Never says how big it is, and never ends by itself.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"' });
        const t = setInterval(() => res.write(Buffer.alloc(256 * 1024)), 50);
        return void res.on('close', () => clearInterval(t));
      }
      html(PAGES[url.split('?')[0]] ?? 'not found', PAGES[url.split('?')[0]] ? 200 : 404);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  ok = await browserAvailable();
});
const made: WebBrowser[] = [];
const guard = { resolve: async () => ['127.0.0.1'], testAllow: (ip: string, p: number) => ip === '127.0.0.1' && p === port };
const browser = (o: ConstructorParameters<typeof WebBrowser>[0] = {}) => {
  const b = new WebBrowser({ guard, obscuraAvailable: () => false, loginOverHttp: true, actionMs: 4000, ...o });
  made.push(b);
  return b;
};
let b: WebBrowser;
beforeAll(() => void (b = browser()));
afterAll(async () => {
  await Promise.all(made.map((x) => x.shutdown()));
  server.closeAllConnections();
  server.close();
});
const at = (path: string) => `http://monsters.test:${port}${path}`;
const kept: { name: string; data: Buffer }[] = [];
const tools = (chatId: string, o: Partial<Parameters<typeof browserTools>[0]> = {}) => {
  const list = browserTools({ chatId, browser: b, engine: 'auto', saveShot: (d, name) => (kept.push({ name, data: d }), `shots/${name}`), saveFile: (data, name) => (kept.push({ name, data }), `chats/${chatId}/files/${name}`), ...o });
  return (name: string, a: Record<string, unknown>, signal = new AbortController().signal) => list.find((t) => t.def.function.name === name)!.run(a, signal);
};
const targetOf = (text: string, label: string) => Number(new RegExp(`\\[(\\d+)\\] \\w+ "[^"]*${label}`).exec(text)?.[1]);
const click = (y: number, x = 250): WebInput => ({ k: 'click', x: x / 1280, y: (y + 20) / 800 });
const type = (text: string): WebInput => ({ k: 'text', text });
const soon = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Everything the AI, the step list and the page address know in this chat. */
const known = async (chatId: string, ...more: unknown[]) => JSON.stringify([(await b.look(chatId, { waitMs: 0 }))!, ...more].map((x) => (x && typeof x === 'object' ? { ...x, frame: undefined } : x)));

describe('small parts', () => {
  it('only what a page can do comes through; the longest secret goes first, a short one only as a word of its own', () => {
    expect(readInput([{ k: 'click', x: 0.5, y: 0.5 }, { k: 'key', key: 'F12' }, { k: 'key', key: 'Enter' }, { k: 'text', text: '' }, { k: 'evil' }, null, { k: 'click', x: 'a', y: 1 }])).toEqual([{ k: 'click', x: 0.5, y: 0.5 }, { k: 'key', key: 'Enter' }]);
    expect(readInput('x')).toEqual([]);
    expect(redact('hunter2 and hunter', ['hunter', 'hunter2'])).toBe('[password] and [password]');
    expect(redact('77 trolls, code 7a7, x7a7x', ['7a7'])).toBe('77 trolls, code [password], x7a7x');
  });
});

describe('the owner looks on', () => {
  it('sees the page, every step with its spot, and only then the browser takes its time', async (t) => {
    if (!ok) return t.skip();
    const run = tools('look');
    const first = (await run('open_pages', { urls: [at('/files')] })).text;
    const quick = Date.now();
    await run('use_page', { page: 1, action: 'scroll' });
    expect(Date.now() - quick).toBeLessThan(3000);
    const seen = (await b.look('look'))!;
    expect(Buffer.from(seen.frame!, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(seen).toMatchObject({ page: 1, canTake: true });
    expect(seen.steps.map((s) => s.text)).toEqual([expect.stringMatching(/^opened Files/), 'scrolls down']);
    await run('use_page', { page: 1, action: 'click', target: targetOf(first, 'Nothing here') });
    const after = (await b.look('look', { step: seen.steps.at(-1)!.at }))!;
    expect(after.steps.at(-1)).toMatchObject({ text: 'clicks "Nothing here"', x: expect.any(Number), y: expect.any(Number) });
    expect(after.url).toContain('/plain');
    expect(await b.look('nobody')).toBeUndefined();
  });
  it('the live pictures stop when nobody asks for them any more, and start again', async (t) => {
    if (!ok) return t.skip();
    const c = browser({ lookMs: 3000 });
    await c.open('w', [at('/plain')]);
    await c.look('w');
    const s = (c as unknown as { sessions: Map<string, { watch?: unknown }> }).sessions.get('w')!;
    expect(s.watch).toBeTruthy();
    await vi.waitFor(() => expect(s.watch).toBeUndefined(), 15_000);
    expect((await c.look('w'))!.frame).toBeTruthy();
  });
});

describe('the owner has the mouse', () => {
  it('no login known: the page goes to him; the password he types is nowhere the AI can see it', async (t) => {
    if (!ok) return t.skip();
    posted = [];
    kept.length = 0;
    const log = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    const run = tools('login');
    await run('open_pages', { urls: [at('/login')] });
    const asked = await run('use_page', { page: 1, action: 'login' });
    expect(asked.event).toMatchObject({ type: 'ask', buttons: expect.arrayContaining([DONE_BUTTON]) });
    expect((await b.look('login'))!.owner).toMatchObject({ asked: true });
    // The AI goes on in the same answer: told to stop, at once, not after a long wait.
    await expect(run('use_page', { page: 1, action: 'read' })).rejects.toThrow(/with the user now/);
    await expect(run('page_screenshot', { page: 1 })).rejects.toThrow(/with the user now/);
    await b.input('login', 1, [click(100), type('anna'), click(200)]);
    for (const c of PW) await b.input('login', 1, [type(c)]);
    // He looks if he typed it right, and gives the page back like that.
    await b.input('login', 1, [click(400)]);
    b.backToAi('login');
    const read = await run('use_page', { page: 1, action: 'read' });
    expect(read.shots).toBeUndefined();
    await expect(run('page_screenshot', { page: 1 })).rejects.toThrow(/No screenshot/);
    await expect(b.input('login', 1, [type('x')])).rejects.toMatchObject({ statusCode: 409 });
    b.takeOver('login', true);
    await b.input('login', 1, [click(300)]);
    await soon(500);
    b.takeOver('login', false);
    expect(new URLSearchParams(posted[0]).get('password')).toBe(PW);
    const now = await run('use_page', { page: 1, action: 'read' });
    expect(now.text).toContain('your password is [password]');
    expect(await known('login', asked, read, now, log.mock.calls, err.mock.calls, kept.map((x) => x.name))).not.toContain('Horn7');
    log.mockRestore();
    err.mockRestore();
  });
  it('a one-time code is known before the page goes on by itself, also in four boxes', async (t) => {
    if (!ok) return t.skip();
    const run = tools('code');
    await run('open_pages', { urls: [at('/code'), at('/boxes')] });
    b.takeOver('code', true);
    await b.input('code', 1, [click(100)]);
    for (const c of '481593') await b.input('code', 1, [type(c)]);
    await b.input('code', 2, [click(100, 120)]);
    for (const c of '7264') await b.input('code', 2, [type(c)]);
    await soon(300);
    b.takeOver('code', false);
    const one = await run('use_page', { page: 1, action: 'read' });
    const two = await run('use_page', { page: 2, action: 'read' });
    expect(one.text).toContain('The code [password] was right');
    expect(await known('code', one, two)).not.toMatch(/48159|7264/);
  });
  it('the AI waits while he has it; giving back, Stop and closing end the wait, and so does a long silence', async (t) => {
    if (!ok) return t.skip();
    const run = tools('wait');
    await run('open_pages', { urls: [at('/plain')] });
    b.takeOver('wait', true);
    let done = false;
    const waits = run('use_page', { page: 1, action: 'read' }).then((r) => ((done = true), r));
    await soon(400);
    expect(done).toBe(false);
    b.takeOver('wait', false);
    expect((await waits).text).toContain('horned monsters');
    b.takeOver('wait', true);
    const stop = new AbortController();
    const stopped = run('use_page', { page: 1, action: 'read' }, stop.signal);
    setTimeout(() => stop.abort(), 100);
    await expect(stopped).rejects.toThrow();
    const closed = run('use_page', { page: 1, action: 'read' });
    setTimeout(() => void b.close('wait'), 100);
    await expect(closed).rejects.toThrow(/closed/);
    const c = browser({ ownerMs: 300 });
    await c.open('q', [at('/plain')]);
    c.takeOver('q', true);
    expect((await c.use('q', 1, 'read', undefined)).text).toContain('horned monsters');
  });
  it('a "sign in with" window is what he sees until it closes; the local network stays shut', async (t) => {
    if (!ok) return t.skip();
    const run = tools('pop');
    await run('open_pages', { urls: [at('/popup'), at('/lan')] });
    b.takeOver('pop', true, { page: 1 });
    await b.input('pop', 1, [click(100)]);
    await soon(700);
    expect((await b.look('pop', { page: 1 }))!.url).toContain('/horn');
    await b.input('pop', 1, [click(100)]);
    await soon(500);
    expect((await b.look('pop', { page: 1 }))!.url).toContain('/popup');
    await b.input('pop', 2, [click(100)]);
    await soon(900);
    b.takeOver('pop', false);
    const r = await run('use_page', { page: 2, action: 'read' });
    expect(r.text).toMatch(/Blocked by HiveMind|Router/);
    expect(r.text).not.toMatch(/admin/i);
  });
  it('part of a bigger answer cannot hand a page over', async (t) => {
    if (!ok) return t.skip();
    const run = tools('job', { job: true });
    await run('open_pages', { urls: [at('/login')] });
    await expect(run('use_page', { page: 1, action: 'login' })).rejects.toThrow(/cannot ask them/);
    expect((await b.look('job'))!.owner).toBeUndefined();
  });
});

describe('downloads', () => {
  it('saves the file that was asked for, says so when there is none, and stops one that is too big', async (t) => {
    if (!ok) return t.skip();
    const c = browser({ downloadBytes: 2 * 1024 * 1024 });
    kept.length = 0;
    const run = tools('dl', { browser: c });
    const first = (await run('open_pages', { urls: [at('/files')] })).text;
    const get = (label: string) => run('use_page', { page: 1, action: 'download', target: targetOf(first, label) });
    expect((await get('Get the model')).text).toContain('path chats/dl/files/grumbor.stl');
    expect(kept.find((x) => x.name === 'grumbor.stl')!.data.toString()).toBe('solid grumbor');
    expect((await get('In a new tab')).text).toContain('path chats/dl/files/grumbor.stl');
    await expect(get('Get the big one')).rejects.toThrow(/more than 2 MB/);
    expect(kept.some((x) => x.name === 'big.bin')).toBe(false);
    const none = await get('Nothing here');
    expect(none.failed).toBe(true);
    expect(none.text).toContain('No file came');
  });
  it('a plain click of the AI saves nothing; a click of the owner does, and the AI hears of it', async (t) => {
    if (!ok) return t.skip();
    kept.length = 0;
    const run = tools('dl2');
    const first = (await run('open_pages', { urls: [at('/files')] })).text;
    await run('use_page', { page: 1, action: 'click', target: targetOf(first, 'Get the model') });
    await soon(500);
    expect(kept.some((x) => x.name === 'grumbor.stl')).toBe(false);
    const box = await b.look('dl2');
    expect(box).toBeTruthy();
    b.takeOver('dl2', true);
    await b.input('dl2', 1, [{ k: 'click', x: 40 / 1280, y: 17 / 800 }]);
    await vi.waitFor(() => expect(kept.some((x) => x.name === 'grumbor.stl')).toBe(true), 15_000);
    b.takeOver('dl2', false);
    await vi.waitFor(() => expect(b.coming('dl2')).toBe(0), 5000);
    expect((await run('use_page', { page: 1, action: 'read' })).text).toContain('Saved with the files of this chat: grumbor.stl');
  });
});
