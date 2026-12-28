import type { FastifyInstance } from 'fastify';
import { createReadStream, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { cleanName, deleteFile, listFiles, ownPath, setFileHidden, writeUnique } from '../services/files.js';
import { requireUser } from './auth.js';
import { isUnlocked } from '../services/unlock.js';

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.zip': 'application/zip',
  // R290: a phone picks the app (Excel, Word, Sheets) by this type.
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Recordings and spoken answers (Speak block, Voice trainer) play in the browser.
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.mp4': 'video/mp4', '.webm': 'video/webm',
  // R157: 3D models made in the chat (Sculta) and their script.
  '.glb': 'model/gltf-binary', '.stl': 'model/stl', '.3mf': 'model/3mf', '.step': 'model/step', '.obj': 'model/obj', '.sculta': 'text/plain; charset=utf-8', '.blend': 'application/x-blender', '.py': 'text/plain; charset=utf-8',
};

export function fileRoutes(app: FastifyInstance) {
  // Uploads arrive as the raw file body.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 200 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  /** Your own files; an admin gets every file, with its owner. */
  app.get('/api/files', { preHandler: requireUser }, async (req) => listFiles(req.user!));

  /** Body: the file. ?name=folder/file.ext — an existing name gets " (2)" added. ?hidden=1 (unlock mode on): a hidden file. */
  app.post('/api/files', { preHandler: requireUser, bodyLimit: 200 * 1024 * 1024 }, async (req, reply) => {
    const { name: rawName, hidden } = req.query as { name?: string; hidden?: string };
    const name = String(rawName ?? '');
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the file as application/octet-stream' });
    const hide = hidden === '1' || hidden === 'true';
    if (hide && !isUnlocked(req.user!)) return reply.code(403).send({ error: 'Turn on unlock mode first' });
    const parts = name.split('/').map(cleanName);
    return { path: writeUnique(parts.join('/'), req.body, req.user!.id, { hidden: hide }) };
  });

  /**
   * Download (or ?inline=1 to show in the browser: images, PDFs, previews). HTML is always served as a download here.
   * Someone else's file is "not found", like a missing one.
   */
  app.get('/api/files/raw', { preHandler: requireUser }, async (req, reply) => {
    const { path, inline } = req.query as { path?: string; inline?: string };
    const full = ownPath(req.user!, path ?? '');
    let size: number;
    try {
      size = statSync(full).size;
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }
    const ext = extname(full).toLowerCase();
    // HTML from models is shown only inside the sandboxed preview (as text), never as a page on this origin.
    const type = ext === '.html' || ext === '.htm' ? 'text/plain; charset=utf-8' : (MIME[ext] ?? 'application/octet-stream');
    const disposition = inline === '1' ? 'inline' : 'attachment';
    reply
      .header('content-type', type)
      .header('content-length', size)
      .header('x-content-type-options', 'nosniff');
    // Nothing from the folder may run scripts on this origin (PDFs keep the browser's own viewer).
    if (ext !== '.pdf') reply.header('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    reply.header('content-disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(basename(full))}`);
    return reply.send(createReadStream(full));
  });

  /** Lock (hide) or unlock one of your own files: {path, hidden}. Only while unlock mode is on. */
  app.put('/api/files/hidden', { preHandler: requireUser }, async (req, reply) => {
    if (!isUnlocked(req.user!)) return reply.code(403).send({ error: 'Turn on unlock mode first' });
    const b = (req.body ?? {}) as { path?: string; hidden?: boolean };
    setFileHidden(req.user!, String(b.path ?? ''), !!b.hidden);
    return { ok: true };
  });

  app.delete('/api/files', { preHandler: requireUser }, async (req) => {
    deleteFile(req.user!, String((req.query as { path?: string }).path ?? ''));
    return { ok: true };
  });
}
