// R313: "Test HiveMind" (Model test page), admins only: the test user, a run, its reports, the optional night time.
import type { FastifyInstance } from 'fastify';
import { getHiveTest, makeHiveTestUser, removeHiveTestUser, setNight, startHiveTest, stopHiveTest } from '../agent/hiveTest.js';
import { requireAdmin } from './auth.js';

export function hiveTestRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireAdmin };
  app.get('/api/test-hivemind', admin, async () => getHiveTest());
  app.post('/api/test-hivemind/user', admin, async (req) => (makeHiveTestUser(req.user!), getHiveTest()));
  app.delete('/api/test-hivemind/user', admin, async () => (removeHiveTestUser(), getHiveTest()));
  app.post('/api/test-hivemind/run', admin, async () => (startHiveTest(), getHiveTest()));
  app.post('/api/test-hivemind/stop', admin, async () => (stopHiveTest(), getHiveTest()));
  /** Body: {on?, time?: "HH:MM"}. */
  app.put('/api/test-hivemind/night', admin, async (req) => (setNight((req.body ?? {}) as { on?: unknown; time?: unknown }), getHiveTest()));
}
