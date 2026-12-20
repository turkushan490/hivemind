import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import {
  applyEngineSettings,
  cancelInstall,
  chonkInstalled,
  engineSettings,
  engineState,
  engineStatus,
  engineUrl,
  install,
  installedVersion,
  isEngineUrl,
  replaced,
  saveEngineSettings,
  setReplaced,
  uninstall,
  type EngineJob,
  type EngineSettings,
} from '../engines/localEngine.js';
import { logError } from '../errors.js';
import { systemOneAdapter } from '../providers/decisions.js';
import type { ProviderConfig } from '../providers/types.js';
import { requireAdmin } from './auth.js';
import { forgetModels, originOf, type ProviderRow } from './providers.js';

const ollamaRows = () => db.prepare("SELECT * FROM providers WHERE local = 1 AND (kind = 'ollama' OR preset LIKE 'ollama%') ORDER BY created_at").all() as unknown as ProviderRow[];
const setUrl = (id: string, url: string) => {
  db.prepare('UPDATE providers SET base_url = ? WHERE id = ?').run(url, id);
  // The name says where it runs now: "Ollama" kept looking like the old outside server and was switched off (2026-12-20).
  const name = (db.prepare('SELECT name FROM providers WHERE id = ?').get(id) as { name?: string } | undefined)?.name ?? '';
  const inside = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url);
  const bare = name.replace(/\s*\((?:in HiveMind|RAM)\)\s*$/i, '');
  db.prepare('UPDATE providers SET name = ? WHERE id = ?').run(inside ? `${bare} (in HiveMind)` : bare, id);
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

/**
 * Decision models on the engine: every Ollama decision provider moves to it (the Decide blocks that use it keep working),
 * or a new one is made. cpuOnly: they answer from normal memory and never wait for a card.
 */
export function useEngineForDecisions(cpuOnly: boolean): { providerId: string; ollamaId: string } {
  useEngine([]);
  const was = replaced();
  for (const r of ollamaRows().filter((x) => x.preset === 'ollama-decisions' && !isEngineUrl(x.base_url))) {
    was[r.id] = r.base_url;
    setUrl(r.id, engineUrl());
  }
  setReplaced(was);
  const mine = () => ollamaRows().filter((r) => isEngineUrl(r.base_url));
  if (!mine().some((r) => r.preset === 'ollama-decisions'))
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES (?, 'ollama-decisions', 'decision', 'Ollama decision models (in HiveMind)', ?, 1)").run(newId(), engineUrl());
  for (const r of mine().filter((x) => x.preset === 'ollama-decisions')) {
    db.prepare('UPDATE providers SET cpu_only = ? WHERE id = ?').run(cpuOnly ? 1 : 0, r.id);
    forgetModels(r.id);
  }
  return { providerId: mine().find((r) => r.preset === 'ollama-decisions')!.id, ollamaId: mine().find((r) => r.kind === 'ollama')!.id };
}

/** The decision models that are in the engine's folder already. */
async function decisionModels(): Promise<string[]> {
  if (engineState() !== 'running') return [];
  return systemOneAdapter({ id: 'engine', preset: 'ollama-decisions', kind: 'decision', name: '', baseUrl: engineUrl() } as ProviderConfig)
    .listModels()
    .then((l) => l.map((m) => m.model), () => []);
}

/** The chat models in the engine's folder (no decision or desk models): what the CPU side can be given. */
async function chatModels(): Promise<string[]> {
  if (engineState() !== 'running') return [];
  try {
    const r = await fetch(`${engineUrl()}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    const d = (await r.json()) as { models?: { name: string; capabilities?: string[] }[] };
    return (d.models ?? []).filter((m) => !m.capabilities?.includes('decision') && !/^hivemind-desk-/i.test(m.name)).map((m) => m.name).sort();
  } catch {
    return [];
  }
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

export interface InstallAsk {
  settings?: Partial<EngineSettings>;
  /** Providers that go along to the engine. */
  move?: unknown;
  what?: string;
}
/** Downloads, starts and takes over, in the background. Installed already: an update, or chonk.cpp added. */
export function startInstall(b: InstallAsk): EngineJob {
  const first = !installedVersion();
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
}

/**
 * Set up without a browser: /data/engines/install.json with the same body as the install request ({"settings": {…},
 * "move": ["ollama"]}) is done once at HiveMind's start, and then removed.
 */
export function bootInstall(file = join(config.dataDir, 'engines', 'install.json')) {
  if (!existsSync(file)) return;
  try {
    const ask = JSON.parse(readFileSync(file, 'utf8')) as InstallAsk;
    rmSync(file);
    if (!installedVersion()) startInstall(ask);
  } catch (e) {
    logError({ source: 'server', message: `The set-up in engines/install.json was not done: ${(e as Error).message}` });
  }
}

/** AI providers → Ollama → "in HiveMind": the Ollama inside this container. Admins only. */
export function engineRoutes(app: FastifyInstance) {
  const full = async () => ({
    ...(await engineStatus()),
    /** The Ollamas outside HiveMind that could be replaced. */
    others: ollamaRows()
      .filter((r) => r.kind === 'ollama' && !isEngineUrl(r.base_url))
      .map((r) => ({ id: r.id, name: r.name, baseUrl: r.base_url, cpuOnly: !!r.cpu_only })),
    decisionModels: await decisionModels(),
    /** The decision provider that uses the engine, when there is one. */
    decisions: ollamaRows().filter((r) => r.preset === 'ollama-decisions' && isEngineUrl(r.base_url)).map((r) => ({ id: r.id, cpuOnly: !!r.cpu_only }))[0],
    /** Every chat model in its folder, and the CPU side: the provider and the models picked for it. */
    chatModels: await chatModels(),
    cpuSide: ollamaRows().filter((r) => r.kind === 'ollama' && !!r.cpu_only && isEngineUrl(r.base_url)).map((r) => ({ id: r.id, name: r.name }))[0],
  });
  app.get('/api/engines/ollama', { preHandler: requireAdmin }, full);

  /** One click: the settings are kept, it downloads, starts and becomes a provider. Installing again updates Ollama. */
  app.post('/api/engines/ollama/install', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return startInstall((req.body ?? {}) as InstallAsk);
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

  /** The models that run on the CPU only (one Ollama card, a CPU tick per model). No restart. */
  app.put('/api/engines/ollama/cpu-models', { preHandler: requireAdmin }, async (req, reply) => {
    const models = (req.body as { models?: unknown } | undefined)?.models;
    if (!Array.isArray(models)) return reply.code(400).send({ error: 'models must be a list' });
    saveEngineSettings({ cpuModels: models as string[] });
    for (const r of ollamaRows().filter((x) => isEngineUrl(x.base_url))) forgetModels(r.id);
    return full();
  });

  /** Decision models run on it too. Answers with the providers, so the page can download a model to them. */
  app.post('/api/engines/ollama/decisions', { preHandler: requireAdmin }, async (req, reply) => {
    if (!installedVersion()) return reply.code(400).send({ error: 'Install Ollama in HiveMind first' });
    return useEngineForDecisions((req.body as { cpuOnly?: unknown } | undefined)?.cpuOnly === true);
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
