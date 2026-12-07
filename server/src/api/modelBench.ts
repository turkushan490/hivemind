// Model benchmark API: GET the latest results/progress, POST to start a new full sweep. See agent/modelBench.ts.
import type { FastifyInstance } from 'fastify';
import { requireUser } from './auth.js';
import { getBench, startBench } from '../agent/modelBench.js';

export function modelBenchRoutes(app: FastifyInstance) {
  app.get('/api/models/bench', { preHandler: requireUser }, async () => getBench());
  app.post('/api/models/bench/run', { preHandler: requireUser }, async (req) => startBench(req.user!));
}
