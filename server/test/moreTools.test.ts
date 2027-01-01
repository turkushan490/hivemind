import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { globRegex, moreTools, pageText, privateAddress, publicUrl, sliceLines } from '../src/agent/moreTools.js';
import { projectsDir } from '../src/services/projects.js';
import type { User } from '../src/api/auth.js';

const ID = `test-more-${Date.now()}`;
const root = join(projectsDir, ID);
mkdirSync(join(root, 'css'), { recursive: true });
writeFileSync(join(root, 'index.html'), '<h1>Hi</h1>\n<script src="game.js"></script>\n');
writeFileSync(join(root, 'game.js'), Array.from({ length: 50 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n'));
writeFileSync(join(root, 'css', 'site.css'), 'body { color: red; }\n');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const user = { id: 'u1' } as User;
const pub = async () => ['93.184.216.34'];
const tools = (over: Partial<Parameters<typeof moreTools>[0]> = {}) => {
  const list = moreTools({ user, chatPictures: [], project: () => ({ id: ID, name: 'p' }), resolve: pub, ...over });
  return (name: string) => list.find((t) => t.def.function.name === name)!;
};
const sig = new AbortController().signal;

describe('more agent tools', () => {
  it('reads part of a file, numbered, and says how to read on', async () => {
    expect(sliceLines('a\nb\nc\nd', 2, 2)).toBe('2\tb\n3\tc\n… 1 more lines (read on with offset 4)');
    const r = await tools()('read_lines').run({ project: 'p', path: 'game.js', offset: 10, limit: 2 }, sig);
    expect(r.text).toMatch(/^10\tconst line10 = 10;\n11\tconst line11/);
  });

  it('greps the project and finds files by glob', async () => {
    const g = await tools()('search_files').run({ project: 'p', pattern: 'line4[0-2] =' }, sig);
    expect(g.text.split('\n')).toEqual(['game.js:40: const line40 = 40;', 'game.js:41: const line41 = 41;', 'game.js:42: const line42 = 42;']);
    expect((await tools()('search_files').run({ project: 'p', pattern: 'color', glob: '*.js' }, sig)).text).toMatch(/No match/);
    expect((await tools()('find_files').run({ project: 'p', pattern: '*.css' }, sig)).text).toMatch(/css\/site\.css/);
    expect(globRegex('**/*.{js,css}').test('css/site.css')).toBe(true);
    expect(globRegex('css/*.js').test('css/site.css')).toBe(false);
  });

  it('never leaves the project', async () => {
    await expect(tools()('read_lines').run({ project: 'p', path: '../other/x.txt' }, sig)).rejects.toThrow(/valid path/);
  });

  it('fetches only public pages: no LAN, no host, also not by a redirect', async () => {
    expect(privateAddress('192.168.0.6')).toBe(true);
    expect(privateAddress('127.0.0.1')).toBe(true);
    expect(privateAddress('::1')).toBe(true);
    expect(privateAddress('8.8.8.8')).toBe(false);
    await expect(publicUrl('http://localhost:4820/api')).rejects.toThrow(/public/);
    await expect(publicUrl('http://10.0.0.5/')).rejects.toThrow(/public/);
    await expect(publicUrl('file:///etc/passwd')).rejects.toThrow(/http/);
    await expect(publicUrl('http://evil.example/', async () => ['192.168.1.1'])).rejects.toThrow(/public/);
    const seen: string[] = [];
    const fetchPage = async (u: URL) => {
      seen.push(u.toString());
      return u.hostname === 'a.example' ? { status: 302, type: '', body: '', url: 'http://192.168.0.6/' } : { status: 200, type: 'text/html', body: '', url: u.toString() };
    };
    await expect(tools({ fetchPage })('fetch_page').run({ url: 'https://a.example/' }, sig)).rejects.toThrow(/public/);
    expect(seen).toEqual(['https://a.example/']);
  });

  it('turns a page into readable text', async () => {
    const html = '<html><head><title>Mew</title><style>x{}</style></head><body><h1>Mew</h1><p>A pink &amp; small Pokémon.</p><script>bad()</script></body></html>';
    expect(pageText(html).title).toBe('Mew');
    expect(pageText(html).text).toMatch(/^Mew\n\s*A pink & small Pokémon\.$/);
    const fetchPage = async (u: URL) => ({ status: 200, type: 'text/html', body: html, url: u.toString() });
    const r = await tools({ fetchPage })('fetch_page').run({ url: 'https://wiki.example/mew' }, sig);
    expect(r.text).toMatch(/^# Mew\nhttps:\/\/wiki\.example\/mew\n\nMew\n\s*A pink & small/);
  });

  it('looks at a project picture with the vision model', async () => {
    writeFileSync(join(root, 'cat.png'), Buffer.from([1, 2, 3]));
    const asked: string[] = [];
    const t = tools({ lookAt: async (imgs, q) => (asked.push(`${imgs.length}:${q}`), 'an orange cat') });
    expect((await t('look_at').run({ project: 'p', path: 'cat.png', question: 'what colour is the cat?' }, sig)).text).toBe('an orange cat');
    expect(asked).toEqual(['1:what colour is the cat?']);
    await expect(t('look_at').run({ project: 'p', path: 'game.js', question: 'x' }, sig)).rejects.toThrow(/pictures/);
  });

  it("looks at a screenshot in the chat's own files by name; a wrong number names those files; another chat's stay closed", async () => {
    const { saveInChatFolder } = await import('../src/services/chatFolder.js'); const { db } = await import('../src/db/index.js'); db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash) VALUES ('u1', 'u1-more', 'x')").run();
    const mine = saveInChatFolder(user.id, { id: 'chatshots1', lock: 'locked' }, 'browser-example.com.jpg', Buffer.from([1]));
    const other = saveInChatFolder(user.id, { id: 'chatshots2', lock: 'locked' }, 'secret.jpg', Buffer.from([2]));
    const t = tools({ chatId: 'chatshots1', lookAt: async (imgs) => `saw ${imgs[0][0]}` });
    expect((await t('look_at').run({ path: 'browser-example.com.jpg', question: 'x' }, sig)).text).toBe('saw 1');
    expect((await t('look_at').run({ path: mine, question: 'x' }, sig)).text).toBe('saw 1');
    expect((await t('look_at').run({ picture: 2, question: 'Look at browser-example.com.jpg: is it sharp?' }, sig)).text).toBe('saw 1');
    await expect(t('look_at').run({ picture: 2, question: 'x' }, sig)).rejects.toThrow(/browser-example\.com\.jpg/);
    await expect(t('look_at').run({ path: other, question: 'x' }, sig)).rejects.toThrow();
  });
});
