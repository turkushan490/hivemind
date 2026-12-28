import type { FastifyInstance, FastifyReply } from 'fastify';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { buildProject } from '../services/build.js';
import { connectProject, disconnectProject, gitCommit, gitLog, gitPull, gitPullRequest, gitPush, gitStatus, githubSettings, listBranches, listRepos, removeGithub, saveGithubSettings, testGithub } from '../services/git.js';
import {
  checkPreviewToken,
  cleanRel,
  createProject,
  deleteProject,
  deleteProjectPath,
  getProject,
  isTextPath,
  makeFolder,
  moveProjectPath,
  previewUrl,
  siteUrl,
  projectFolders,
  projectHistory,
  projectPath,
  rootOf,
  projectTree,
  readProjectFile,
  recordChanges,
  renameProject,
  setProjectOnline,
  isProjectOnline,
  previewCookie,
  previewCookieName,
  checkPreviewCookie,
  PREVIEW_COOKIE_SECONDS,
  toProject,
  writeProjectFile,
  createOutsideProject,
} from '../services/projects.js';
import { bulkProjects, createProjectFolder, deleteProjectFolder, listProjectFolders, listProjectsForPage, placeProject, renameProjectFolder } from '../services/projectFolders.js';
import { createZip, readZip } from '../services/zip.js';
import { authenticate, requireAdmin, requireUser } from './auth.js';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { listOutside, outsideFolders, saveOutsideFolders } from '../services/outsideFolders.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.webmanifest': 'application/manifest+json', '.map': 'application/json',
  '.wasm': 'application/wasm', '.csv': 'text/csv; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

type Params = { id: string };
const q = (req: { query: unknown }) => req.query as Record<string, string | undefined>;

/** Errors with a status (400, 404, 409, 413) go to the client as they are. */
async function safe(reply: FastifyReply, fn: () => unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (!code) throw e;
    return reply.code(code).send({ error: (e as Error).message });
  }
}

export function projectRoutes(app: FastifyInstance) {
  app.get('/api/projects', { preHandler: requireUser }, async (req) => listProjectsForPage(req.user!));

  // ---- Projects page folders (per user): group projects; deleting a folder puts its projects back under "No folder" ----
  app.get('/api/project-folders', { preHandler: requireUser }, async (req) => listProjectFolders(req.user!));
  app.post('/api/project-folders', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => createProjectFolder(req.user!, (req.body as { name?: unknown } | undefined)?.name)),
  );
  app.patch('/api/project-folders/:id', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => renameProjectFolder(req.user!, (req.params as Params).id, (req.body as { name?: unknown } | undefined)?.name)),
  );
  app.delete('/api/project-folders/:id', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      deleteProjectFolder(req.user!, (req.params as Params).id);
      return { ok: true };
    }),
  );
  /** Moves a project into one of your folders: {folderId} (null: back to "No folder"). */
  app.put('/api/projects/:id/placement', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => placeProject(req.user!, (req.params as Params).id, (req.body as { folderId?: unknown } | undefined)?.folderId)),
  );

  /**
   * R57: one action for many ticked projects: {ids, action: archive|restore|delete|move|keep, folderId?}. R81: keep = "Move
   * to My projects" (a chat-made project becomes the user's own); onlyChatMade: true = touch chat-made projects only.
   */
  app.post('/api/projects/bulk', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { ids?: unknown; action?: unknown; folderId?: unknown; onlyChatMade?: unknown };
      return bulkProjects(req.user!, b.ids, b.action, b.folderId, { onlyChatMade: b.onlyChatMade === true });
    }),
  );

  /** A new project: {name, description?} (the description becomes its README.md). 409 when the user has that name already. */
  app.post('/api/projects', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { name?: unknown; description?: unknown };
      return createProject(req.user!, b.name, { description: b.description });
    }),
  );

  // Folders of other apps (T3 Code's /projects): the switch, the allowed roots, and their folders. Admins only.
  app.get('/api/outside-folders', { preHandler: requireAdmin }, async () => ({ ...outsideFolders(), list: listOutside() }));
  app.put('/api/outside-folders', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => ({ ...saveOutsideFolders((req.body ?? {}) as { enabled?: boolean; roots?: string[] }), list: listOutside() })),
  );
  /** Opens one of those folders as a project, in place: { path, name? }. */
  app.post('/api/projects/outside', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { path?: unknown; name?: unknown };
      return createOutsideProject(req.user!, b.path, b.name);
    }),
  );

  app.get('/api/projects/:id', { preHandler: requireUser }, async (req, reply) => safe(reply, () => toProject(getProject(req.user!, (req.params as Params).id))));

  app.patch('/api/projects/:id', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const body = (req.body ?? {}) as { name?: unknown; online?: unknown };
      const id = (req.params as Params).id;
      if (typeof body.online === 'boolean') {
        const p = setProjectOnline(req.user!, id, body.online);
        if (body.name === undefined) return p;
      }
      return renameProject(req.user!, id, body.name);
    }),
  );

  app.delete('/api/projects/:id', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      deleteProject(req.user!, (req.params as Params).id);
      return { ok: true };
    }),
  );

  /** Every file (not .git) and folder, plus a fresh preview link. */
  app.get('/api/projects/:id/tree', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      return { files: projectTree(p), folders: projectFolders(p), previewUrl: previewUrl(p.id), siteUrl: siteUrl(p.id) };
    }),
  );

  /** A file: ?path=… (text as JSON {path, text}; ?raw=1 for the file itself, as a download). */
  app.get('/api/projects/:id/file', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      const path = q(req).path ?? '';
      const data = readProjectFile(p, path);
      if (q(req).raw === '1' || !isTextPath(path)) {
        return reply
          .header('content-type', 'application/octet-stream')
          .header('x-content-type-options', 'nosniff')
          .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`)
          .send(data);
      }
      return { path, text: data.toString('utf8') };
    }),
  );

  /** Saves a file: JSON {text} (the editor) or the raw file body (upload). ?path=… */
  app.put('/api/projects/:id/file', { preHandler: requireUser, bodyLimit: 60 * 1024 * 1024 }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      const path = q(req).path ?? '';
      const body = req.body as Buffer | { text?: unknown } | undefined;
      const data = Buffer.isBuffer(body) ? body : typeof body?.text === 'string' ? body.text : undefined;
      if (data === undefined) return reply.code(400).send({ error: 'Send {text} or the file itself' });
      const change = writeProjectFile(p, path, data);
      recordChanges(p.id, [change], Buffer.isBuffer(body) ? 'Upload' : 'Editor');
      return change;
    }),
  );

  app.delete('/api/projects/:id/file', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      const changes = deleteProjectPath(p, q(req).path ?? '');
      recordChanges(p.id, changes, 'Deleted');
      return { ok: true, changes };
    }),
  );

  app.post('/api/projects/:id/folder', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      makeFolder(getProject(req.user!, (req.params as Params).id), String((req.body as { path?: unknown } | undefined)?.path ?? ''));
      return { ok: true };
    }),
  );

  app.post('/api/projects/:id/move', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { from?: unknown; to?: unknown };
      moveProjectPath(getProject(req.user!, (req.params as Params).id), String(b.from ?? ''), String(b.to ?? ''));
      return { ok: true };
    }),
  );

  /** Upload a .zip: its files go into the project (optionally under ?folder=), replacing ones with the same path. */
  app.post('/api/projects/:id/zip', { preHandler: requireUser, bodyLimit: 200 * 1024 * 1024 }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the .zip as application/zip' });
      const folder = (q(req).folder ?? '').replace(/^\/+|\/+$/g, '');
      const entries = readZip(req.body, { file: 50 * 1024 * 1024, total: 200 * 1024 * 1024 }) as { name: string; data: Buffer }[];
      // A zip with everything in one top folder (as most exports are) is unpacked without that folder.
      const names = entries.map((e) => e.name.replace(/\\/g, '/')).filter((n) => !n.endsWith('/'));
      const tops = new Set(names.map((n) => n.split('/')[0]));
      const strip = tops.size === 1 && names.every((n) => n.includes('/')) ? `${[...tops][0]}/` : '';
      const changes = [];
      const refused: string[] = [];
      for (const e of entries) {
        const name = e.name.replace(/\\/g, '/');
        if (name.endsWith('/') || name.split('/').includes('__MACOSX')) continue;
        const rel = `${folder ? `${folder}/` : ''}${name.slice(strip.length)}`;
        try {
          changes.push(writeProjectFile(p, rel, e.data));
        } catch (err) {
          refused.push(`${rel}: ${(err as Error).message}`);
        }
      }
      recordChanges(p.id, changes, 'Zip upload');
      return { added: changes.filter((c) => c.status !== 'skipped').length, refused };
    }),
  );

  /** The whole project as a .zip (not .git); ?folder=a/b for only that folder of it. */
  app.get('/api/projects/:id/zip', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = getProject(req.user!, (req.params as Params).id);
      const folder = q(req).folder ? cleanRel(q(req).folder) : '';
      const files = projectTree(p).filter((f) => !folder || f.path.startsWith(`${folder}/`));
      if (folder && !files.length) return reply.code(404).send({ error: `No files in ${folder}` });
      const top = folder ? `${p.name}-${folder.split('/').pop()}` : p.name;
      const zip = createZip(files.map((f) => ({ name: `${top}/${folder ? f.path.slice(folder.length + 1) : f.path}`, data: readProjectFile(p, f.path) })));
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(top.replace(/[\\/:*?"<>|]+/g, '-'))}.zip`)
        .send(zip);
    }),
  );

  /** What runs and edits changed, newest first. */
  app.get('/api/projects/:id/history', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, async () => {
      const p = getProject(req.user!, (req.params as Params).id);
      return { changes: projectHistory(p.id), commits: await gitLog(p) };
    }),
  );

  // ---- Build ----
  app.post('/api/projects/:id/build', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      if (req.user!.scope) return reply.code(403).send({ error: 'This API token may not build projects' });
      const p = getProject(req.user!, (req.params as Params).id);
      const b = (req.body ?? {}) as { script?: string; outDir?: string };
      return buildProject(p, { script: b.script, outDir: b.outDir });
    }),
  );

  // ---- Git ----
  app.get('/api/projects/:id/git', { preHandler: requireUser }, async (req, reply) => safe(reply, () => gitStatus(getProject(req.user!, (req.params as Params).id))));

  /** Body: {repo: "owner/name", branch?, create?: true (a new private repo)}. */
  app.post('/api/projects/:id/git/connect', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => connectProject(getProject(req.user!, (req.params as Params).id), req.user!.id, (req.body ?? {}) as Record<string, unknown>)),
  );

  app.post('/api/projects/:id/git/disconnect', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      disconnectProject(getProject(req.user!, (req.params as Params).id));
      return { ok: true };
    }),
  );

  app.post('/api/projects/:id/git/commit', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => gitCommit(getProject(req.user!, (req.params as Params).id), req.user!.id, String((req.body as { message?: unknown } | undefined)?.message ?? ''))),
  );

  app.post('/api/projects/:id/git/push', { preHandler: requireUser }, async (req, reply) => safe(reply, () => gitPush(getProject(req.user!, (req.params as Params).id), req.user!.id)));

  app.post('/api/projects/:id/git/pull', { preHandler: requireUser }, async (req, reply) => safe(reply, () => gitPull(getProject(req.user!, (req.params as Params).id), req.user!.id)));

  app.post('/api/projects/:id/git/pr', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { title?: unknown; body?: unknown; branch?: unknown };
      const title = String(b.title ?? '').trim() || 'Changes from HiveMind';
      return gitPullRequest(getProject(req.user!, (req.params as Params).id), req.user!.id, { title, body: String(b.body ?? title), branch: b.branch ? String(b.branch) : undefined });
    }),
  );

  // ---- Settings → GitHub (per user; the token is never sent back) ----
  app.get('/api/settings/github', { preHandler: requireUser }, async (req) => githubSettings(req.user!.id));
  app.put('/api/settings/github', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => saveGithubSettings(req.user!.id, (req.body ?? {}) as Record<string, unknown>)),
  );
  app.delete('/api/settings/github', { preHandler: requireUser }, async (req) => {
    removeGithub(req.user!.id);
    return { ok: true };
  });
  app.post('/api/settings/github/test', { preHandler: requireUser }, async (req, reply) => safe(reply, () => testGithub(req.user!.id)));
  app.get('/api/github/repos', { preHandler: requireUser }, async (req, reply) => safe(reply, () => listRepos(req.user!.id)));
  /** ?repo=owner/name → the repo's branches, for the Connect dialog. */
  app.get('/api/github/branches', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => listBranches(req.user!.id, (req.query as { repo?: string } | undefined)?.repo)),
  );

  /**
   * An offline project opens only for someone logged in who may see it. Its page runs sandboxed, so its own CSS,
   * scripts and pictures come without the login: those get through with a per-project cookie set on the page itself.
   */
  const mayOpenOffline = (req: import('fastify').FastifyRequest, reply: FastifyReply, projectId: string, rel: string): boolean => {
    // HiveMind's own browser tool (inside the container) opens previews to check sites.
    const from = req.socket.remoteAddress ?? '';
    if (/^(127\.|::1$|::ffff:127\.)/.test(from)) return true;
    const https = config.secureCookies || req.protocol === 'https';
    const user = authenticate(req);
    if (user) {
      try {
        getProject(user, projectId);
        reply.setCookie(previewCookieName(projectId), previewCookie(projectId), {
          path: '/api/projects/',
          httpOnly: true,
          secure: https,
          sameSite: https ? 'none' : 'lax',
          maxAge: PREVIEW_COOKIE_SECONDS,
        });
        return true;
      } catch {
        return false;
      }
    }
    if (checkPreviewCookie(projectId, req.cookies[previewCookieName(projectId)])) return true;
    // Plain http (e.g. a LAN address) can't carry that cookie to a sandboxed page: there only the pages themselves
    // (.html) need the login, their CSS/scripts/pictures come on the signed link alone.
    const page = !rel || rel.endsWith('/') || /\.html?$/i.test(rel) || !extname(rel);
    return !https && !page;
  };

  // ---- Preview: the project as a static site on a signed link, sandboxed (no access to HiveMind) ----
  app.get('/api/projects/preview/:token/*', async (req, reply) => {
    const { token } = req.params as { token: string };
    const projectId = checkPreviewToken(token);
    if (!projectId) return reply.code(404).send('This preview link is not valid any more: open the preview again from the project');
    return serveSite(req, reply, projectId);
  });

  // The stable site link (no expiry): online = anyone with it, offline = logged in (R26: chat links stopped working).
  app.get('/api/projects/site/:id/*', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id))) return reply.code(404).send('No such project');
    return serveSite(req, reply, id);
  });
  app.get('/api/projects/site/:id', async (req, reply) => reply.redirect(`/api/projects/site/${encodeURIComponent((req.params as { id: string }).id)}/`));

  async function serveSite(req: import('fastify').FastifyRequest, reply: FastifyReply, projectId: string) {
    let rel = decodeURIComponent((req.params as { '*': string })['*'] ?? '').replace(/^\/+/, '');
    const root = { id: projectId };
    if (!isProjectOnline(projectId) && !mayOpenOffline(req, reply, projectId, rel)) {
      return reply
        .code(401)
        .header('content-type', 'text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .header('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'")
        .send(
          '<!doctype html><meta charset="utf-8"><title>Offline</title><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1>This project is offline</h1><p>Log in to HiveMind to open it, or switch the project to Online on the Projects page.</p></div>',
        );
    }
    let full: string;
    // The folder asked for (the project itself, or one of its folders): it gets a plain page of its files when it has
    // no index.html — a chat that only copied pictures had a site link that gave 404 (R38).
    let dir: string | undefined = !rel || rel.endsWith('/') ? rel : undefined;
    try {
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      full = projectPath(root, rel);
      if (statSync(full).isDirectory()) {
        dir = `${rel.replace(/\/+$/, '')}/`;
        full = projectPath(root, `${dir}index.html`);
      }
      if (!statSync(full).isFile()) throw new Error();
    } catch {
      const page = dir !== undefined ? folderPage(root, dir) : undefined;
      if (page)
        return reply
          .header('content-type', 'text/html; charset=utf-8')
          .header('cache-control', 'no-store')
          .header('content-security-policy', "sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'")
          .send(page);
      return reply.code(404).header('content-type', 'text/plain; charset=utf-8').send(`Not found in the project: ${rel}`);
    }
    const ext = extname(full).toLowerCase();
    return reply
      .header('content-type', MIME[ext] ?? 'application/octet-stream')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      // A sandbox without allow-same-origin: the page runs on its own, can't use the HiveMind login or read its pages.
      .header('content-security-policy', "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'")
      .send(createReadStream(full));
  }
}

const escHtml = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * R38: a folder of a project without an index.html, as a plain page: its pictures shown, its other files and folders
 * linked (relative links, so they open on the same site link). undefined when the folder does not exist or is empty.
 */
export function folderPage(root: { id: string }, dir: string): string | undefined {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir.replace(/\/+$/, '') ? projectPath(root, dir.replace(/\/+$/, '')) : rootOf(root), { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  } catch {
    return undefined;
  }
  // A picture-only project keeps its pictures in images/: show them on the start page too.
  const files: string[] = [];
  const folders: string[] = [];
  for (const e of entries) (e.isDirectory() ? folders : files).push(e.name);
  const pics = files.filter((f) => /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(f)).map((f) => f);
  for (const f of folders)
    try {
      for (const e of readdirSync(projectPath(root, `${dir.replace(/\/+$/, '') ? dir : ''}${f}`), { withFileTypes: true }))
        if (e.isFile() && /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(e.name)) pics.push(`${f}/${e.name}`);
    } catch {
      /* unreadable folder */
    }
  if (!files.length && !folders.length) return undefined;
  const num = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  pics.sort(num);
  const other = files.filter((f) => !pics.includes(f)).sort(num);
  const url = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(dir || 'Project')}</title>
<body style="font-family:system-ui;background:#0d1117;color:#e6edf3;margin:0;padding:24px">
${pics.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px">${pics.map((p) => `<a href="${url(p)}" style="color:inherit;text-decoration:none"><img src="${url(p)}" alt="${escHtml(p)}" style="width:100%;border-radius:8px;display:block"><div style="font-size:12px;opacity:.7;margin-top:4px">${escHtml(p)}</div></a>`).join('')}</div>` : ''}
${folders.length || other.length ? `<ul style="margin-top:24px">${[...folders.sort(num).map((f) => `${f}/`), ...other].map((f) => `<li><a style="color:#58a6ff" href="${url(f)}">${escHtml(f)}</a></li>`).join('')}</ul>` : ''}
</body>`;
}
