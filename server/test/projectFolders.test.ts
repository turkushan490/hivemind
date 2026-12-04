import type { Project, ProjectFolder } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** Projects page: folders per user, moving projects into them, descriptions for search, and folder zips. */

let app: FastifyInstance;
let readZip: typeof import('../src/services/zip.js').readZip;

const api = (who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const list = async (who: string) => (await api(who, 'GET', '/api/projects')).json() as Project[];
const folders = async (who: string) => (await api(who, 'GET', '/api/project-folders')).json() as ProjectFolder[];
async function newProject(who: string, name: string, description?: string): Promise<Project> {
  const res = await api(who, 'POST', '/api/projects', { name, ...(description && { description }) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Project;
}
async function newFolder(who: string, name: string): Promise<ProjectFolder> {
  const res = await api(who, 'POST', '/api/project-folders', { name });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ProjectFolder;
}

beforeAll(async () => {
  ({ app } = await testApp('projectfolders', [
    ['admin', 'admin'],
    ['a', 'user'],
    ['b', 'user'],
  ]));
  ({ readZip } = await import('../src/services/zip.js'));
});
afterAll(() => app?.close());

describe('project folders', () => {
  it('creates, lists (by name), renames and refuses bad or duplicate names', async () => {
    const web = await newFolder('a', '  Websites ');
    expect(web).toMatchObject({ name: 'Websites' });
    await newFolder('a', 'Apps');
    expect((await folders('a')).map((f) => f.name)).toEqual(['Apps', 'Websites']);
    expect((await api('a', 'POST', '/api/project-folders', { name: 'websites' })).statusCode).toBe(409);
    for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(61) }, { name: 5 }, {}]) {
      expect((await api('a', 'POST', '/api/project-folders', bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const renamed = await api('a', 'PATCH', `/api/project-folders/${web.id}`, { name: 'Sites' });
    expect(renamed.json()).toMatchObject({ id: web.id, name: 'Sites' });
    expect((await api('a', 'PATCH', `/api/project-folders/${web.id}`, { name: 'APPS' })).statusCode).toBe(409);
    // Renaming to itself in another case is fine.
    expect((await api('a', 'PATCH', `/api/project-folders/${web.id}`, { name: 'sites' })).statusCode).toBe(200);
  });

  it('keeps folders per user: others cannot see, rename, delete or use them', async () => {
    const mine = await newFolder('a', 'Private stuff');
    expect((await folders('b')).some((f) => f.id === mine.id)).toBe(false);
    expect((await api('b', 'PATCH', `/api/project-folders/${mine.id}`, { name: 'Taken' })).statusCode).toBe(404);
    expect((await api('b', 'DELETE', `/api/project-folders/${mine.id}`)).statusCode).toBe(404);
    // b may use the same name for their own folder.
    await newFolder('b', 'Private stuff');
    const bp = await newProject('b', 'B site');
    expect((await api('b', 'PUT', `/api/projects/${bp.id}/placement`, { folderId: mine.id })).statusCode).toBe(404);
    // ...and a may not place b's project.
    expect((await api('a', 'PUT', `/api/projects/${bp.id}/placement`, { folderId: mine.id })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/project-folders' })).statusCode).toBe(401);
  });

  it('moves a project into a folder and back; deleting a folder puts its projects back under No folder', async () => {
    const f = await newFolder('a', 'Games');
    const other = await newFolder('a', 'Tools');
    const p = await newProject('a', 'Snake');
    expect((await list('a')).find((x) => x.id === p.id)?.folderId).toBeUndefined();
    expect((await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: f.id })).json()).toEqual({ folderId: f.id });
    expect((await list('a')).find((x) => x.id === p.id)?.folderId).toBe(f.id);
    // Moving again replaces the folder (a project is in one folder at a time).
    await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: other.id });
    expect((await list('a')).find((x) => x.id === p.id)?.folderId).toBe(other.id);
    expect((await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: null })).json()).toEqual({ folderId: null });
    expect((await list('a')).find((x) => x.id === p.id)?.folderId).toBeUndefined();
    expect((await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: 42 })).statusCode).toBe(400);
    expect((await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: 'nope' })).statusCode).toBe(404);
    expect((await api('a', 'PUT', '/api/projects/nope/placement', { folderId: f.id })).statusCode).toBe(404);

    await api('a', 'PUT', `/api/projects/${p.id}/placement`, { folderId: f.id });
    expect((await api('a', 'DELETE', `/api/project-folders/${f.id}`)).json()).toEqual({ ok: true });
    expect((await folders('a')).some((x) => x.id === f.id)).toBe(false);
    const after = (await list('a')).find((x) => x.id === p.id);
    expect(after).toBeDefined();
    expect(after?.folderId).toBeUndefined();
    expect((await api('a', 'DELETE', `/api/project-folders/${f.id}`)).statusCode).toBe(404);
  });

  it("lets an admin sort other users' projects in their own folders without changing the owner's", async () => {
    const p = await newProject('b', 'Shop');
    const bf = await newFolder('b', 'Work');
    await api('b', 'PUT', `/api/projects/${p.id}/placement`, { folderId: bf.id });
    const af = await newFolder('admin', 'Users');
    expect((await api('admin', 'PUT', `/api/projects/${p.id}/placement`, { folderId: af.id })).statusCode).toBe(200);
    expect((await list('admin')).find((x) => x.id === p.id)?.folderId).toBe(af.id);
    expect((await list('b')).find((x) => x.id === p.id)?.folderId).toBe(bf.id);
    // Deleting the project removes its placements too.
    expect((await api('b', 'DELETE', `/api/projects/${p.id}`)).statusCode).toBe(200);
    expect((await list('admin')).some((x) => x.id === p.id)).toBe(false);
  });

  it('gives each project the first paragraph of its README.md as description', async () => {
    const p = await newProject('a', 'Blog', 'A blog about cats.\nWith photos.');
    expect((await list('a')).find((x) => x.id === p.id)?.description).toBe('A blog about cats. With photos.');
    const bare = await newProject('a', 'Bare');
    expect((await list('a')).find((x) => x.id === bare.id)?.description).toBeUndefined();
  });
});

describe('project downloads', () => {
  it('downloads one file as an attachment, the whole project or one folder of it as a zip', async () => {
    const p = await newProject('a', 'Zip me');
    const put = (path: string, text: string) => api('a', 'PUT', `/api/projects/${p.id}/file?path=${encodeURIComponent(path)}`, { text });
    await put('index.html', '<h1>Home</h1>');
    await put('pages/about.html', '<h1>About</h1>');
    await put('pages/deep/x.css', 'body{}');

    const one = await api('a', 'GET', `/api/projects/${p.id}/file?path=index.html&raw=1`);
    expect(one.statusCode).toBe(200);
    expect(one.headers['content-disposition']).toContain('attachment');
    expect(one.body).toBe('<h1>Home</h1>');

    const all = await api('a', 'GET', `/api/projects/${p.id}/zip`);
    expect(all.headers['content-type']).toBe('application/zip');
    expect((readZip(all.rawPayload) as { name: string }[]).map((e) => e.name).sort()).toEqual(['Zip me/index.html', 'Zip me/pages/about.html', 'Zip me/pages/deep/x.css']);

    const sub = await api('a', 'GET', `/api/projects/${p.id}/zip?folder=pages`);
    expect(sub.statusCode).toBe(200);
    expect(sub.headers['content-disposition']).toContain('Zip%20me-pages.zip');
    const entries = readZip(sub.rawPayload) as { name: string; data: Buffer }[];
    expect(entries.map((e) => e.name).sort()).toEqual(['Zip me-pages/about.html', 'Zip me-pages/deep/x.css']);
    expect(entries.find((e) => e.name.endsWith('about.html'))?.data.toString()).toBe('<h1>About</h1>');

    expect((await api('a', 'GET', `/api/projects/${p.id}/zip?folder=nothing`)).statusCode).toBe(404);
    expect((await api('a', 'GET', `/api/projects/${p.id}/zip?folder=${encodeURIComponent('../x')}`)).statusCode).toBe(400);
    expect((await api('b', 'GET', `/api/projects/${p.id}/zip`)).statusCode).toBe(404);
  });
});
