// R313: "Test HiveMind" (Model test page), admins only: the test user, a run, its reports, the optional night time.
import type { FastifyInstance } from 'fastify';
import { getHiveTest, makeHiveTestUser, removeHiveTestUser, setNight, startHiveTest, stopHiveTest } from '../agent/hiveTest.js';
import { nightNow, setNightOff } from '../services/nightOff.js';
import { requireAdmin } from './auth.js';

export function hiveTestRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireAdmin };
  /** R333: is night work on or near, or sent away for today? Body of PUT: {off: boolean}. */
  app.get('/api/night', admin, async () => nightNow());
  app.put('/api/night', admin, async (req) => setNightOff((req.body as { off?: unknown } | null)?.off === true));
  app.get('/api/test-hivemind', admin, async () => getHiveTest());
  app.post('/api/test-hivemind/user', admin, async (req) => (makeHiveTestUser(req.user!), getHiveTest()));
  app.delete('/api/test-hivemind/user', admin, async () => (removeHiveTestUser(), getHiveTest()));
  app.post('/api/test-hivemind/run', admin, async () => (startHiveTest(), getHiveTest()));
  app.post('/api/test-hivemind/stop', admin, async () => (stopHiveTest(), getHiveTest()));
  /** Body: {on?, time?: "HH:MM"}. */
  app.put('/api/test-hivemind/night', admin, async (req) => (setNight((req.body ?? {}) as { on?: unknown; time?: unknown }), getHiveTest()));
}
