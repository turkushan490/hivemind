// Model test API: GET the latest results/progress, POST to start a run (difficulty, benchmarks, models), POST to stop.
// See agent/modelBench.ts.
import type { FastifyInstance } from 'fastify';
import { requireUser } from './auth.js';
import { getBench, startBench, stopBench, type BenchOptions } from '../agent/modelBench.js';

export function modelBenchRoutes(app: FastifyInstance) {
  app.get('/api/models/bench', { preHandler: requireUser }, async () => getBench());
  app.post('/api/models/bench/run', { preHandler: requireUser }, async (req) => startBench(req.user!, (req.body ?? {}) as BenchOptions));
  app.post('/api/models/bench/stop', { preHandler: requireUser }, async () => stopBench());
}
