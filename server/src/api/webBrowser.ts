// R175: Settings → Chat → Web browser: on/off, the engine (Automatic / Obscura / Chromium), the versions, and "Try it"
// (opens one page the way the chat would and shows what it read).
import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';
import { setSetting } from '../db/index.js';
import { SETTINGS_KEY, webBrowser, webBrowserSettings, type EngineChoice } from '../services/webBrowser.js';
import { requireAdmin, requireUser } from './auth.js';

const ENGINES: EngineChoice[] = ['auto', 'obscura', 'chromium'];

function playwrightVersion(): string | undefined {
  try {
    return (createRequire(import.meta.url)('playwright-core/package.json') as { version?: string }).version;
  } catch {
    return undefined;
  }
}

export function webBrowserRoutes(app: FastifyInstance) {
  const view = () => {
    const st = webBrowser().status();
    return { ...webBrowserSettings(), obscura: st.obscura, chromium: { ...st.chromium, playwright: playwrightVersion() } };
  };

  app.get('/api/settings/web-browser', { preHandler: requireUser }, async () => view());

  app.put('/api/settings/web-browser', { preHandler: requireAdmin, bodyLimit: 4096 }, async (req, reply) => {
    const b = (req.body ?? {}) as { enabled?: unknown; engine?: unknown };
    const now = webBrowserSettings();
    if (b.engine !== undefined && !ENGINES.includes(b.engine as EngineChoice)) return reply.code(400).send({ error: 'engine must be auto, obscura or chromium' });
    const next = { enabled: typeof b.enabled === 'boolean' ? b.enabled : now.enabled, engine: (b.engine as EngineChoice | undefined) ?? now.engine };
    setSetting(SETTINGS_KEY, JSON.stringify(next));
    return view();
  });

  /** Try it: one page, in its own throwaway session, closed right after. */
  app.post('/api/settings/web-browser/try', { preHandler: requireAdmin, bodyLimit: 8192 }, async (req, reply) => {
    const b = (req.body ?? {}) as { url?: unknown; engine?: unknown };
    const url = typeof b.url === 'string' ? b.url.trim() : '';
    if (!url || url.length > 2000) return reply.code(400).send({ error: 'Give a web address' });
    const engine = ENGINES.includes(b.engine as EngineChoice) ? (b.engine as EngineChoice) : webBrowserSettings().engine;
    const session = `try:${req.user!.id}:${Date.now()}`;
    const t0 = Date.now();
    try {
      const [r] = await webBrowser().open(session, [url], { engine });
      return {
        ok: r.n !== undefined && !r.error,
        url: r.url,
        title: r.title,
        engine: r.engine ?? null,
        notes: r.notes,
        error: r.error ?? null,
        botWall: !!r.botWall,
        text: r.text.slice(0, 1500),
        things: r.targets.length,
        ms: Date.now() - t0,
      };
    } finally {
      await webBrowser().close(session);
    }
  });
}
