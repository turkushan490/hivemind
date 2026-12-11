import type { CanvasGraph, FileChange, Project, ProjectFile, RunEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, chain, edge, node, runAndWait, testApp } from './helpers.js';

/** Projects: folders that stay, their blocks (Read project, Write files, Update notes, For each … Collect) and the preview. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let projects: typeof import('../src/services/projects.js');

/** A fake Ollama: each chat is answered by reply(the last user message, the system prompt). */
let reply: (user: string, system: string) => string = () => 'ok';
const chats: { user: string; system: string }[] = [];
function fakeOllama() {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [] }));
    if (u.endsWith('/api/chat')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { role: string; content: string }[] };
      const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
      const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
      chats.push({ user, system });
      return new Response(`${JSON.stringify({ message: { content: reply(user, system) } })}\n${JSON.stringify({ done: true, done_reason: 'stop' })}\n`);
    }
    return new Response('not found', { status: 404 });
  });
}

const M = { providerId: 'ollama', model: 'coder' };
const api = (who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

async function newProject(who: string, name: string): Promise<Project> {
  const res = await api(who, 'POST', '/api/projects', { name });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Project;
}
const put = (who: string, id: string, path: string, text: string) => api(who, 'PUT', `/api/projects/${id}/file?path=${encodeURIComponent(path)}`, { text });
const read = async (who: string, id: string, path: string) => (await api(who, 'GET', `/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).json() as { text: string };
const tree = async (who: string, id: string) => ((await api(who, 'GET', `/api/projects/${id}/tree`)).json() as { files: ProjectFile[] }).files.map((f) => f.path);

beforeAll(async () => {
  ({ app, db } = await testApp('projects', [
    ['admin', 'admin'],
    ['a', 'user'],
    ['b', 'user'],
  ]));
  projects = await import('../src/services/projects.js');
  db.prepare("UPDATE users SET profile_id = 'everything'").run();
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ollama', 'ollama', 'ollama', 'Ollama', 'http://gpu.test:11434', 1)").run();
});
beforeEach(() => {
  fakeOllama();
  chats.length = 0;
  reply = () => 'ok';
});
afterAll(() => app?.close());

describe('projects', () => {
  it('writes and reads a nested file, and refuses paths outside the project', async () => {
    const p = await newProject('a', 'Site');
    expect((await put('a', p.id, 'pages/blog/first.html', '<h1>Hi</h1>')).json()).toMatchObject({ path: 'pages/blog/first.html', status: 'added', added: 1 });
    expect((await read('a', p.id, 'pages/blog/first.html')).text).toBe('<h1>Hi</h1>');
    expect(await tree('a', p.id)).toEqual(['pages/blog/first.html']);
    for (const bad of ['../x.html', '/etc/passwd', 'C:/x.html', 'a/../../x', '.git/config', 'pages//x', './']) {
      expect((await put('a', p.id, bad, 'x')).statusCode, bad).toBe(400);
    }
    expect((await api('a', 'GET', `/api/projects/${p.id}/file?path=${encodeURIComponent('../../hivemind.db')}`)).statusCode).toBe(400);
    // A second write shows the diff.
    const change = (await put('a', p.id, 'pages/blog/first.html', '<h1>Hello</h1>\n<p>New</p>')).json() as FileChange;
    expect(change).toMatchObject({ status: 'changed', added: 2, removed: 1 });
    expect(change.diff).toContain('+ <p>New</p>');
  });

  it('creates a project from the New project form: validates the name and description, refuses a name in use', async () => {
    const bare = await newProject('a', '  Fresh site  ');
    expect(bare).toMatchObject({ name: 'Fresh site', files: 0 });
    expect(await tree('a', bare.id)).toEqual([]);
    const listed = (await api('a', 'GET', '/api/projects')).json() as Project[];
    expect(listed.map((x) => x.id)).toContain(bare.id);

    const withText = await api('a', 'POST', '/api/projects', { name: 'Blog', description: 'A small blog.' });
    expect(withText.statusCode, withText.body).toBe(200);
    const blog = withText.json() as Project;
    expect(await tree('a', blog.id)).toEqual(['README.md']);
    expect((await read('a', blog.id, 'README.md')).text).toBe('# Blog\n\nA small blog.\n');

    for (const bad of [{}, { name: '' }, { name: '   ' }, { name: { x: 1 } }, { name: 'Ok', description: 5 }, { name: 'Ok', description: 'x'.repeat(4001) }]) {
      const res = await api('a', 'POST', '/api/projects', bad);
      expect(res.statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
      expect((res.json() as { error: string }).error).toBeTruthy();
    }
    // The same name (any case) again is refused for that user, but another user may use it.
    const again = await api('a', 'POST', '/api/projects', { name: 'fresh SITE' });
    expect(again.statusCode).toBe(409);
    expect((again.json() as { error: string }).error).toContain('already');
    expect((await api('b', 'POST', '/api/projects', { name: 'Fresh site' })).statusCode).toBe(200);
  });

  it.skipIf(process.platform === 'win32')('refuses links that lead out of the project', async () => {
    const p = await newProject('a', 'Links');
    const root = projects.rootOf(p);
    symlinkSync('/etc', join(root, 'etc'));
    expect((await api('a', 'GET', `/api/projects/${p.id}/file?path=etc/hostname`)).statusCode).toBe(400);
    expect((await put('a', p.id, 'etc/evil.txt', 'x')).statusCode).toBe(400);
    expect(await tree('a', p.id)).toEqual([]);
  });

  it("B can't see or change A's project; an admin can", async () => {
    const p = await newProject('a', 'Private');
    await put('a', p.id, 'index.html', 'a');
    expect(((await api('b', 'GET', '/api/projects')).json() as Project[]).map((x) => x.id)).not.toContain(p.id);
    expect((await api('b', 'GET', `/api/projects/${p.id}/tree`)).statusCode).toBe(404);
    expect((await put('b', p.id, 'index.html', 'b')).statusCode).toBe(404);
    expect((await api('b', 'DELETE', `/api/projects/${p.id}`)).statusCode).toBe(404);
    expect((await api('admin', 'GET', `/api/projects/${p.id}/tree`)).statusCode).toBe(200);
    expect(((await api('admin', 'GET', '/api/projects')).json() as Project[]).find((x) => x.id === p.id)?.owner).toBe('user_a');
    // Not through the Files tab either.
    const up = await app.inject({ method: 'POST', url: `/api/files?name=${encodeURIComponent(`projects/${p.id}/x.html`)}`, headers: { ...bearer('b'), 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') });
    expect(up.statusCode).toBe(400);
    expect(((await api('admin', 'GET', '/api/files')).json() as { path: string }[]).some((f) => f.path.startsWith('projects/'))).toBe(false);
  });

  it('keeps to the size limits', async () => {
    const p = await newProject('a', 'Big');
    const old = { ...projects.PROJECT_LIMITS };
    Object.assign(projects.PROJECT_LIMITS, { totalBytes: 1000, files: 3 });
    try {
      expect((await put('a', p.id, 'a.txt', 'x'.repeat(600))).statusCode).toBe(200);
      expect((await put('a', p.id, 'b.txt', 'x'.repeat(600))).statusCode).toBe(413);
      await put('a', p.id, 'b.txt', 'x');
      await put('a', p.id, 'c.txt', 'x');
      expect((await put('a', p.id, 'd.txt', 'x')).statusCode).toBe(413);
    } finally {
      Object.assign(projects.PROJECT_LIMITS, old);
    }
    expect(() => projects.writeProjectFile(p, 'big.js', 'x'.repeat(2 * 1024 * 1024 + 1), { byBlock: true })).toThrow(/too big/);
    expect(() => projects.writeProjectFile(p, 'run.sh', 'echo', { byBlock: true })).toThrow(/may not write .sh/);
  });

  it('serves the preview on a signed link, sandboxed, without a login', async () => {
    const p = await newProject('a', 'Preview');
    await put('a', p.id, 'index.html', '<link rel="stylesheet" href="css/site.css"><h1>Home</h1>');
    await put('a', p.id, 'css/site.css', 'h1{color:red}');
    const { previewUrl } = (await api('a', 'GET', `/api/projects/${p.id}/tree`)).json() as { previewUrl: string };
    const page = await app.inject({ method: 'GET', url: previewUrl });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toMatch(/^sandbox allow-scripts/);
    expect(page.headers['content-security-policy']).not.toContain('allow-same-origin');
    expect(page.body).toContain('<h1>Home</h1>');
    expect((await app.inject({ method: 'GET', url: `${previewUrl}css/site.css` })).body).toBe('h1{color:red}');
    expect((await app.inject({ method: 'GET', url: `${previewUrl}../../hivemind.db` })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: `${previewUrl}..%2F..%2F..%2Fhivemind.db` })).statusCode).toBe(404);
    const forged = previewUrl.replace(/\.[^./]+\/$/, '.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/');
    expect((await app.inject({ method: 'GET', url: forged })).statusCode).toBe(404);
  });

  it('an offline project (the default) opens only for people logged in; online for anyone with the link', async () => {
    const p = await newProject('a', 'Private site');
    await put('a', p.id, 'index.html', '<link rel="stylesheet" href="css/site.css"><h1>Home</h1>');
    await put('a', p.id, 'css/site.css', 'h1{color:red}');
    const { previewUrl } = (await api('a', 'GET', `/api/projects/${p.id}/tree`)).json() as { previewUrl: string };
    // Someone on the internet behind the proxy (https), not logged in: nothing at all.
    const stranger = { remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https' } };
    const page = await app.inject({ method: 'GET', url: previewUrl, ...stranger });
    expect(page.statusCode).toBe(401);
    expect(page.body).toContain('This project is offline');
    expect(page.body).not.toContain('<h1>Home</h1>');
    expect((await app.inject({ method: 'GET', url: `${previewUrl}css/site.css`, ...stranger })).statusCode).toBe(401);
    // Logged in: the page opens and sets the cookie its sandboxed CSS/scripts need.
    const mine = await app.inject({ method: 'GET', url: previewUrl, remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https', ...bearer('a') } });
    expect(mine.statusCode).toBe(200);
    const cookie = String(mine.headers['set-cookie']);
    expect(cookie).toMatch(new RegExp(`hm_pv_${p.id}=`));
    expect(cookie).toMatch(/SameSite=None/i);
    expect(cookie).toMatch(/Secure/);
    const value = /hm_pv_[^=]+=([^;]+)/.exec(cookie)![1];
    const css = await app.inject({ method: 'GET', url: `${previewUrl}css/site.css`, remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https', cookie: `hm_pv_${p.id}=${value}` } });
    expect(css.body).toBe('h1{color:red}');
    expect((await app.inject({ method: 'GET', url: `${previewUrl}css/site.css`, remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https', cookie: `hm_pv_${p.id}=9999999999.forged` } })).statusCode).toBe(401);
    // Someone else's account can't open it either.
    expect((await app.inject({ method: 'GET', url: previewUrl, remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https', ...bearer('b') } })).statusCode).toBe(401);
    // Online: anyone with the link.
    const on = await api('a', 'PATCH', `/api/projects/${p.id}`, { online: true });
    expect(on.json().online).toBe(true);
    expect((await app.inject({ method: 'GET', url: previewUrl, ...stranger })).statusCode).toBe(200);
    await api('a', 'PATCH', `/api/projects/${p.id}`, { online: false });
    expect((await app.inject({ method: 'GET', url: previewUrl, ...stranger })).statusCode).toBe(401);
    // Plain http on the LAN: the page needs the login, its CSS comes on the signed link (no cookie possible there).
    expect((await app.inject({ method: 'GET', url: previewUrl, remoteAddress: '192.168.1.20' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${previewUrl}css/site.css`, remoteAddress: '192.168.1.20' })).statusCode).toBe(200);
  });

  it('R26: the stable site link never expires, follows online/offline, and 404s for an unknown project', async () => {
    const p = await newProject('a', 'Stable site');
    await put('a', p.id, 'index.html', '<h1>Blastoise</h1>');
    const { siteUrl } = (await api('a', 'GET', `/api/projects/${p.id}/tree`)).json() as { siteUrl: string };
    expect(siteUrl).toBe(`/api/projects/site/${p.id}/`);
    const stranger = { remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https' } };
    expect((await app.inject({ method: 'GET', url: siteUrl, ...stranger })).statusCode).toBe(401);
    const mine = await app.inject({ method: 'GET', url: siteUrl, remoteAddress: '10.0.0.5', headers: { 'x-forwarded-proto': 'https', ...bearer('a') } });
    expect(mine.statusCode).toBe(200);
    expect(mine.body).toContain('<h1>Blastoise</h1>');
    expect(mine.headers['content-security-policy']).toMatch(/^sandbox allow-scripts/);
    await api('a', 'PATCH', `/api/projects/${p.id}`, { online: true });
    expect((await app.inject({ method: 'GET', url: siteUrl, ...stranger })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `${siteUrl}../../hivemind.db`, ...stranger })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/projects/site/nope123/', ...stranger })).statusCode).toBe(404);
  });
});

describe('project blocks', () => {
  const site = async (name: string) => (await newProject('a', name)).id;

  it('Write files: fenced blocks with a path and JSON make folders and files; delete works; blocked types are refused', async () => {
    const id = await site('Blocks');
    reply = () =>
      'Here you go.\n\n```html path=index.html\n<h1>Home</h1>\n```\n\n```css path=css/site.css\nbody { margin: 0 }\n```\n\n```markdown path=docs/notes.md\nUse ```code``` here\n```\n\n```sh path=deploy.sh\nrm -rf /\n```';
    const graph = chain(node('q', 'input'), node('c', 'llm', { model: M }), node('w', 'writeFiles', { project: id }), node('o', 'output'));
    const run = await runAndWait(app, { question: 'Make a site', graph }, 'a');
    expect(run.status).toBe('done');
    expect((await tree('a', id)).sort()).toEqual(['css/site.css', 'docs/notes.md', 'index.html']);
    expect((await read('a', id, 'docs/notes.md')).text).toBe('Use ```code``` here\n');
    expect(run.final).toContain('Refused');
    expect(run.final).toContain('deploy.sh');

    reply = () => JSON.stringify({ files: [{ path: 'pages/about.html', content: '<h1>About</h1>' }], delete: ['css/site.css'] });
    const run2 = await runAndWait(app, { question: 'About page', graph }, 'a');
    expect(run2.status).toBe('done');
    expect((await tree('a', id)).sort()).toEqual(['docs/notes.md', 'index.html', 'pages/about.html']);
    const history = (await api('a', 'GET', `/api/projects/${id}/history`)).json() as { changes: { runId?: string; changes: FileChange[] }[] };
    expect(history.changes[0].runId).toBe(run2.id);
    expect(history.changes[0].changes.map((c) => `${c.status} ${c.path}`).sort()).toEqual(['added pages/about.html', 'deleted css/site.css']);
  });

  it('Read project: keeps to the budget, always includes PROJECT.md, and lists what did not fit', async () => {
    const id = await site('Reader');
    await put('a', id, 'PROJECT.md', '# Reader\nBlue and calm.');
    await put('a', id, 'a.html', 'A'.repeat(600));
    await put('a', id, 'b.html', 'B'.repeat(600));
    await put('a', id, 'node_modules/x/index.js', 'skip me');
    const graph = chain(node('q', 'input'), node('r', 'readProject', { budget: 1000, globs: '*.html, *.js' }), node('o', 'output'));
    const run = await runAndWait(app, { question: 'x', graph, vars: { project: 'Reader' } }, 'a');
    expect(run.final).toContain('Blue and calm.');
    expect(run.final).toContain('### a.html');
    expect(run.final).not.toContain('### b.html');
    expect(run.final).toMatch(/Not included[\s\S]*b\.html/);
    expect(run.final).not.toContain('skip me');

    // Only the files a plan names.
    const named = chain(node('q', 'input'), node('t', 'template', { prompt: '{"files":[{"path":"b.html"}]}' }), node('r', 'readProject', { project: id, onlyNamed: true }), node('o', 'output'));
    const run2 = await runAndWait(app, { question: 'x', graph: named }, 'a');
    expect(run2.final).toContain('### b.html');
    expect(run2.final).not.toContain('### a.html');
  });

  it("can't read or write another user's project", async () => {
    const id = await site('Mine');
    const graph = chain(node('q', 'input'), node('r', 'readProject', { project: id }), node('o', 'output'));
    const run = await runAndWait(app, { question: 'x', graph }, 'b');
    expect(run.events.find((e) => e.type === 'error' && e.nodeId === 'r')?.error).toMatch(/not found/);
  });

  it('For each runs the blocks up to Collect once per item, in order', async () => {
    const id = await site('Loop');
    reply = (user) => {
      const path = user.match(/"path":"([^"]+)"/)?.[1] ?? 'x';
      return `\`\`\`html path=${path}\n<p>${path}</p>\n\`\`\``;
    };
    const graph: CanvasGraph = {
      nodes: [
        node('q', 'input'),
        node('plan', 'template', { prompt: '{"files":[{"path":"one.html"},{"path":"two.html"},{"path":"three.html"}]}' }),
        node('each', 'foreach'),
        node('c', 'llm', { model: M, prompt: 'Write {{inputs}}' }),
        node('w', 'writeFiles', { project: id }),
        node('all', 'collect'),
        node('o', 'output'),
      ],
      edges: [edge('q', 'plan'), edge('plan', 'each'), edge('each', 'c'), edge('c', 'w'), edge('w', 'all'), edge('all', 'o')],
    };
    const run = await runAndWait(app, { question: 'x', graph }, 'a');
    expect(run.status).toBe('done');
    expect((await tree('a', id)).sort()).toEqual(['one.html', 'three.html', 'two.html']);
    expect(chats.map((c) => c.user.match(/"path":"([^"]+)"/)?.[1])).toEqual(['one.html', 'two.html', 'three.html']);
    expect(run.final).toMatch(/Item 1: one\.html[\s\S]*Item 2: two\.html[\s\S]*Item 3: three\.html/);
  });

  it('refuses a For each without one Collect, and blocks that leave the loop', async () => {
    const noCollect = chain(node('q', 'input'), node('each', 'foreach'), node('t', 'template'), node('o', 'output'));
    expect((await api('a', 'POST', '/api/runs', { question: 'x', graph: noCollect })).statusCode).toBe(400);
    const leaks: CanvasGraph = {
      nodes: [node('q', 'input'), node('each', 'foreach'), node('t', 'template'), node('all', 'collect'), node('o', 'output')],
      edges: [edge('q', 'each'), edge('each', 't'), edge('t', 'all'), edge('t', 'o'), edge('all', 'o')],
    };
    const res = await api('a', 'POST', '/api/runs', { question: 'x', graph: leaks });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/inside/);
  });

  it('Site builder: a second run sees the files and PROJECT.md of the first, and changes only the planned files', async () => {
    const id = await site('Builder');
    const { TEMPLATES } = await import('../../web/src/canvas/templates.js');
    const t = TEMPLATES.find((x) => x.id === 'site-builder')!;
    const graph = t.build({ text: [M, M, M], judge: M });
    // Pause blocks (the template's checks) are taken out here: Pause has its own tests.
    const pauses = graph.nodes.filter((n) => n.type === 'pause').map((n) => n.id);
    for (const pid of pauses) {
      const into = graph.edges.filter((e) => e.target === pid).map((e) => e.source);
      const out = graph.edges.filter((e) => e.source === pid).map((e) => e.target);
      graph.edges = graph.edges.filter((e) => e.source !== pid && e.target !== pid);
      for (const a of into) for (const b of out) graph.edges.push(edge(a, b));
    }
    graph.nodes = graph.nodes.filter((n) => !pauses.includes(n.id));
    reply = (user, system) => {
      if (/PROJECT\.md, the notes/.test(system)) return `# Builder\n## Decisions\n- ${/blog/.test(user) ? 'Added a blog. ' : ''}Started.`;
      if (/plan/i.test(system)) return /blog/.test(user) ? '{"files":[{"path":"blog.html","action":"create","reason":"blog"}]}' : '{"files":[{"path":"index.html","action":"create","reason":"home"}]}';
      if (/You check a website/.test(system)) return 'All good.';
      if (/web designer/i.test(system)) return 'Looks good.';
      const path = user.match(/"path":"([^"]+)"/)?.[1] ?? 'index.html';
      return `\`\`\`html path=${path}\n<h1>${path}</h1>\n\`\`\``;
    };
    const one = await runAndWait(app, { question: 'Make a home page', graph, vars: { project: id } }, 'a');
    expect(one.status, JSON.stringify(one.events.filter((e: RunEvent) => e.type === 'error'))).toBe('done');
    expect((await tree('a', id)).sort()).toEqual(['PROJECT.md', 'index.html']);
    const before = (await read('a', id, 'index.html')).text;
    chats.length = 0;
    const two = await runAndWait(app, { question: 'Add a blog', graph, vars: { project: id } }, 'a');
    expect(two.status).toBe('done');
    // The planner of run two read run one's files and notes.
    const planner = chats.find((c) => /plan/i.test(c.system))!;
    expect(planner.user).toContain('### index.html');
    expect(planner.user).toContain('Started.');
    expect((await tree('a', id)).sort()).toEqual(['PROJECT.md', 'blog.html', 'index.html']);
    expect((await read('a', id, 'index.html')).text).toBe(before);
    expect((await read('a', id, 'PROJECT.md')).text).toContain('Added a blog');
  });
});

describe('project folders on disk', () => {
  it('keeps .git out of the tree and the zip', async () => {
    const p = await newProject('a', 'Zip');
    await put('a', p.id, 'index.html', 'x');
    mkdirSync(join(projects.rootOf(p), '.git'), { recursive: true });
    writeFileSync(join(projects.rootOf(p), '.git', 'config'), 'secret');
    expect(await tree('a', p.id)).toEqual(['index.html']);
    const zip = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/zip`, headers: bearer('a') });
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.toString('latin1')).not.toContain('.git/config');
  });
});

describe('chat tools', () => {
  it('append_file writes a big file in parts', async () => {
    const p = await newProject('a', 'Parts');
    const { chatTools } = await import('../src/agent/chatTools.js');
    const user = db.prepare("SELECT * FROM users WHERE id = 'a'").get() as unknown as Parameters<typeof chatTools>[0]['user'];
    const now = new Date().toISOString();
    const tools = chatTools({ user, chat: { id: 'c', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now }, model: 'x', chatPictures: [] });
    const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.def.function.name === name)!.run(args, new AbortController().signal);
    await run('write_file', { project: p.id, path: 'index.html', content: '<h1>One</h1>' });
    const r = await run('append_file', { project: p.id, path: 'index.html', content: '<p>Two</p>\n<p>Three</p>' });
    expect(r.text).toMatch(/Added 2 lines to index.html \(now 3 lines\)/);
    expect((await read('a', p.id, 'index.html')).text).toBe('<h1>One</h1>\n<p>Two</p>\n<p>Three</p>');
  });
  it('replace_in_file changes a part; write_file refuses to wipe a file with a snippet', async () => {
    const p = await newProject('a', 'Edits');
    const { chatTools } = await import('../src/agent/chatTools.js');
    const user = db.prepare("SELECT * FROM users WHERE id = 'a'").get() as unknown as Parameters<typeof chatTools>[0]['user'];
    const now = new Date().toISOString();
    const tools = chatTools({ user, chat: { id: 'c', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now }, model: 'x', chatPictures: [] });
    const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.def.function.name === name)!.run(args, new AbortController().signal);
    const page = `<html><body>\n<img id="hero" src="">\n${'<p>filler text</p>\n'.repeat(80)}</body></html>`;
    await run('write_file', { project: p.id, path: 'index.html', content: page });
    await expect(run('write_file', { project: p.id, path: 'index.html', content: '<img id="hero" src="images/a.png">' })).rejects.toThrow(/replace_in_file/);
    const r = await run('replace_in_file', { project: p.id, path: 'index.html', find: '<img id="hero" src="">', replace: '<img id="hero" src="images/a.png">' });
    expect(r.text).toMatch(/Changed 1 place in index.html/);
    const text = (await read('a', p.id, 'index.html')).text;
    expect(text).toContain('src="images/a.png"');
    expect(text.length).toBeGreaterThan(1000);
    await expect(run('replace_in_file', { project: p.id, path: 'index.html', find: '<p>filler text</p>', replace: '' })).rejects.toThrow(/80 times/);
    await expect(run('replace_in_file', { project: p.id, path: 'index.html', find: 'nope', replace: 'x' })).rejects.toThrow(/not in index.html/);
    await run('write_file', { project: p.id, path: 'index.html', content: '<p>new</p>', overwrite: true });
    expect((await read('a', p.id, 'index.html')).text).toBe('<p>new</p>');
  });
  it('search_web and install_lora run when their deps are given', async () => {
    const { chatTools } = await import('../src/agent/chatTools.js');
    const user = db.prepare("SELECT * FROM users WHERE id = 'a'").get() as unknown as Parameters<typeof chatTools>[0]['user'];
    const now = new Date().toISOString();
    let loraFamily = '';
    const tools = chatTools({
      user,
      chat: { id: 'c', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now },
      model: 'x',
      chatPictures: [],
      searchWeb: async (q) => [{ title: `About ${q}`, url: 'https://example.com/mew', snippet: 'A psychic Pokémon.' }],
      installLora: async (x) => {
        loraFamily = x.family ?? 'illustrious';
        return { name: 'mew.safetensors', page: 'https://civitai.com/models/1', sizeBytes: 100, triggers: ['mew'], family: 'illustrious', source: 'civitai' };
      },
    });
    const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.def.function.name === name)!.run(args, new AbortController().signal);
    const web = await run('search_web', { query: 'Mew pokemon' });
    expect(web.text).toMatch(/About Mew pokemon/);
    expect(web.text).toContain('https://example.com/mew');
    const lora = await run('install_lora', { subject: 'Mew pokemon' });
    expect(lora.text).toMatch(/Installed LoRA "mew\.safetensors"/);
    expect(lora.text).toMatch(/Trigger words: mew/);
    expect(loraFamily).toBe('illustrious');
  });
});
