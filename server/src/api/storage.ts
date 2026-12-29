// R305: what takes the disk space, one line per kind, so nothing big stays unseen: every line is measured on the disk and
// "the rest" is what is left of the data folder, so the lines always add up to the total.
import { existsSync } from 'node:fs';
import { lstat, readdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { colibriModelsDir } from '../colibri/engine.js';
import { leftBehind } from '../colibri/models.js';
import { config } from '../config.js';
import { engineSettings } from '../engines/localEngine.js';
import { HERETIC_DIR } from '../lab/heretic.js';
import { LAB_DIR } from '../lab/train.js';
import { allowedFor } from '../services/access.js';
import { modelDir, partsDir } from '../services/anyShape.js';
import { ggufDir } from '../services/ggufFolder.js';
import { bytesOf, diskBytes, removeBlobs, unusedBlobs } from '../services/ollamaParts.js';
import { requireAdmin } from './auth.js';
import { pullsRunning } from './library.js';
import { allowedModelsOf, usableRows } from './providers.js';

export interface StorageLine {
  kind: string;
  label: string;
  bytes: number;
  /** Of it: files no model uses. */
  left?: number;
  /** On another computer: not in the total. */
  elsewhere?: boolean;
}

/** Bytes under a folder, without the folders in `skip`. Links are not followed. */
async function measure(dir: string, skip: ReadonlySet<string>): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (skip.has(p)) continue;
    if (e.isDirectory()) n += await measure(p, skip);
    else if (e.isFile()) n += await lstat(p).then(diskBytes, () => 0);
  }
  return n;
}

const KINDS = (): [string, string, string[]][] => [
  ['colibri', 'Colibri models', [colibriModelsDir()]],
  ['ollama', 'Ollama models', [engineSettings().modelsDir]],
  ['gguf', 'GGUF files (models-gguf)', [ggufDir()]],
  ['3d', '3D models', [join(config.dataDir, 'models3d'), modelDir(), partsDir()]],
  ['training', 'Training', [LAB_DIR, HERETIC_DIR, process.env.HF_HOME || join(config.dataDir, 'trainer-cache')]],
  ['voice', 'Voice models', ['whisper', 'kokoro', 'voiceid'].map((d) => join(config.dataDir, d))],
];

/** Half files another Ollama on the same folder may still be writing are left alone. */
const OLD_MS = 24 * 3600_000;
const ollamaLeft = () => unusedBlobs(engineSettings().modelsDir).filter((f) => Date.now() - f.at > OLD_MS);

async function read(): Promise<{ lines: StorageLine[]; total: number }> {
  const kinds = KINDS().map(([kind, label, dirs]) => ({ kind, label, dirs: [...new Set(dirs.map((d) => resolve(d)))] }));
  // A folder that is inside another kind's folder counts once, with its own kind.
  const all = new Set(kinds.flatMap((k) => k.dirs));
  const lines: StorageLine[] = [];
  for (const k of kinds) {
    let bytes = 0;
    for (const d of k.dirs) bytes += await measure(d, all);
    const left = k.kind === 'colibri' ? leftBehind().reduce((n, l) => n + l.sizeBytes, 0) : k.kind === 'ollama' ? bytesOf(ollamaLeft()) : 0;
    lines.push({ kind: k.kind, label: k.label, bytes, ...(left > 0 && { left }) });
  }
  lines.push({ kind: 'rest', label: 'The rest (chats, files, projects, programs)', bytes: await measure(resolve(config.dataDir), all) });
  return { lines, total: lines.reduce((n, l) => n + l.bytes, 0) };
}

let cached: { at: number; value: ReturnType<typeof read> } | undefined;

export function storageRoutes(app: FastifyInstance) {
  app.get('/api/storage', { preHandler: requireAdmin }, async (req) => {
    if (!cached || (req.query as { fresh?: string }).fresh === '1' || Date.now() - cached.at > 10 * 60_000) cached = { at: Date.now(), value: read() };
    const { lines, total } = await cached.value;
    const disk = await statfs(config.dataDir);
    // The Ollama folder is not mapped into HiveMind: what those servers say, apart from the total.
    const away: StorageLine[] = [];
    if (!existsSync(join(engineSettings().modelsDir, 'manifests')))
      for (const row of usableRows(req.user!).filter((r) => r.kind === 'ollama' && r.enabled)) {
        const bytes = (await allowedModelsOf(row, allowedFor(req.user!)).catch(() => [])).reduce((n, m) => n + (m.sizeBytes ?? 0), 0);
        if (bytes) away.push({ kind: 'ollama', label: row.name, bytes, elsewhere: true });
      }
    return { lines: [...lines, ...away], total, free: disk.bavail * disk.bsize, size: disk.blocks * disk.bsize };
  });

  /** Half downloads and loose layers in the Ollama folder that no model uses. */
  app.delete('/api/storage/ollama-left', { preHandler: requireAdmin }, async (_req, reply) => {
    if (pullsRunning()) return reply.code(409).send({ error: 'A model is being downloaded now: wait until that is done' });
    removeBlobs(ollamaLeft());
    cached = undefined;
    return { ok: true };
  });
}
