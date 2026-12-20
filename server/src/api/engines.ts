import type { FastifyInstance } from 'fastify';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import {
  applyEngineSettings,
  cancelInstall,
  chonkInstalled,
  engineSettings,
  engineStatus,
  engineUrl,
  install,
  installedVersion,
  isEngineUrl,
  replaced,
  saveEngineSettings,
  setReplaced,
  uninstall,
  type EngineSettings,
} from '../engines/localEngine.js';
import { requireAdmin } from './auth.js';
import { forgetModels, originOf, type ProviderRow } from './providers.js';

const ollamaRows = () => db.prepare("SELECT * FROM providers WHERE local = 1 AND (kind = 'ollama' OR preset LIKE 'ollama%') ORDER BY created_at").all() as unknown as ProviderRow[];
const setUrl = (id: string, url: string) => {
  db.prepare('UPDATE providers SET base_url = ? WHERE id = ?').run(url, id);
  forgetModels(id);
};

/**
 * After an install: HiveMind uses the engine. The picked providers move to it (same id, so every chat, workflow and
 * setting keeps working; their old address is kept to go back), with their decision models. Nothing picked: a new one.
 */
export function useEngine(move: string[]) {
  const rows = ollamaRows();
  const origins = new Set(rows.filter((r) => move.includes(r.id)).map((r) => originOf(r.base_url)));
  const was = replaced();
  for (const r of rows)
    if (origins.has(originOf(r.base_url)) && !isEngineUrl(r.base_url)) {
      was[r.id] = r.base_url;
      setUrl(r.id, engineUrl());
    }
  setReplaced(was);
  if (!ollamaRows().some((r) => r.kind === 'ollama' && isEngineUrl(r.base_url)))
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES (?, 'ollama', 'ollama', 'Ollama (in HiveMind)', ?, 1)").run(newId(), engineUrl());
}

/** Back to the old addresses; a provider the engine added itself goes. */
export function leaveEngine(remove: boolean) {
  const was = replaced();
  for (const r of ollamaRows().filter((x) => isEngineUrl(x.base_url))) {
    if (was[r.id]) setUrl(r.id, was[r.id]);
    else if (remove) db.prepare('DELETE FROM providers WHERE id = ?').run(r.id);
  }
  setReplaced({});
}

/** AI providers → Ollama → "in HiveMind": the Ollama inside this container. Admins only. */
export function engineRoutes(app: FastifyInstance) {
  const full = async () => ({
    ...(await engineStatus()),
    /** The Ollamas outside HiveMind that could be replaced. */
    others: ollamaRows()
      .filter((r) => r.kind === 'ollama' && !isEngineUrl(r.base_url))
      .map((r) => ({ id: r.id, name: r.name, baseUrl: r.base_url, cpuOnly: !!r.cpu_only })),
  });
  app.get('/api/engines/ollama', { preHandler: requireAdmin }, full);

  /** One click: the settings are kept, it downloads, starts and becomes a provider. Installing again updates Ollama. */
  app.post('/api/engines/ollama/install', { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as { settings?: Partial<EngineSettings>; move?: unknown; what?: string };
    const first = !installedVersion();
    try {
      const motor = b.what === 'chonk' ? 'chonk' : (b.settings?.motor ?? engineSettings().motor);
      const what: ('ollama' | 'chonk')[] = b.what === 'chonk' ? ['chonk'] : motor === 'chonk' && !chonkInstalled() ? ['ollama', 'chonk'] : ['ollama'];
      const move = Array.isArray(b.move) ? b.move.filter((x): x is string => typeof x === 'string') : [];
      const { motor: _m, on: _o, ...rest } = b.settings ?? {};
      if (first) saveEngineSettings(rest);
      return install(what, async () => {
        if (first) {
          await applyEngineSettings({ on: true, motor });
          useEngine(move);
        } else if (b.what === 'chonk') await applyEngineSettings({ motor: 'chonk' });
      });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  app.post('/api/engines/ollama/cancel', { preHandler: requireAdmin }, async () => {
    cancelInstall();
    return { ok: true };
  });

  /** Settings, and on/off: it starts again with them. */
  app.put('/api/engines/ollama', { preHandler: requireAdmin }, async (req, reply) => {
    const mine = ollamaRows().filter((r) => isEngineUrl(r.base_url));
    try {
      await applyEngineSettings((req.body ?? {}) as Partial<EngineSettings>);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    } finally {
      // Another port: its providers follow.
      for (const r of mine) if (r.base_url !== engineUrl()) setUrl(r.id, engineUrl());
    }
    return full();
  });

  /** Use it for these providers too, or go back to the old Ollama (the engine stays installed). */
  app.post('/api/engines/ollama/use', { preHandler: requireAdmin }, async (req) => {
    const b = (req.body ?? {}) as { move?: string[]; back?: boolean };
    if (b.back) leaveEngine(false);
    else useEngine(Array.isArray(b.move) ? b.move : []);
    return full();
  });

  app.delete('/api/engines/ollama', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      await uninstall();
    } catch (e) {
      return reply.code(409).send({ error: (e as Error).message });
    }
    leaveEngine(true);
    return full();
  });
}
