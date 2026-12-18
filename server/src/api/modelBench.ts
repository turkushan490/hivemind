// Model test API: GET the latest results/progress, POST to start a run (difficulty, benchmarks, models), POST to stop.
// See agent/modelBench.ts.
import type { FastifyInstance } from 'fastify';
import { requireAdmin, requireUser } from './auth.js';
import { benchGpus, continueBench, getBench, nightlyBenchOn, pauseBench, setNightlyBench, startBench, stopBench, type BenchOptions } from '../agent/modelBench.js';
import { comfyNodeReview, HOST_NET_CMD } from '../agent/modelPrivacy.js';
import { usableRows } from './providers.js';

export function modelBenchRoutes(app: FastifyInstance) {
  app.get('/api/models/bench', { preHandler: requireUser }, async () => ({ ...getBench(), nightlyOn: nightlyBenchOn(), gpus: await benchGpus() }));
  // R104: the nightly test of new / changed models, on or off.
  app.put('/api/models/bench/nightly', { preHandler: requireAdmin }, async (req) => {
    setNightlyBench(((req.body ?? {}) as { on?: unknown }).on === true);
    return { nightlyOn: nightlyBenchOn() };
  });
  app.post('/api/models/bench/run', { preHandler: requireUser }, async (req) => startBench(req.user!, (req.body ?? {}) as BenchOptions));
  // R88: ComfyUI custom node packs to review (not from the official registry / network-looking), per ComfyUI server,
  // plus the host command for other containers' connections (shown, never run).
  app.get('/api/models/bench/privacy', { preHandler: requireUser }, async (req) => {
    const comfy = await Promise.all(
      usableRows(req.user!)
        .filter((r) => r.kind === 'comfyui' && r.enabled && r.base_url)
        .map(async (r) => ({ id: r.id, name: r.name || r.id, ...(await comfyNodeReview(r.base_url.replace(/\/+$/, ''))) })),
    );
    return { comfy, hostCmd: HOST_NET_CMD };
  });
  // R105: pause after the current test; continue with the models left (also after a restart).
  app.post('/api/models/bench/pause', { preHandler: requireUser }, async () => pauseBench());
  app.post('/api/models/bench/continue', { preHandler: requireUser }, async (req) => continueBench(req.user!));
  app.post('/api/models/bench/stop', { preHandler: requireUser }, async () => stopBench());
}
