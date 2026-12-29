// R301 D1: Settings: the Python parts of Code-Any-Shape (a helper for hard 3D shapes) installed, followed and removed.
import type { FastifyInstance } from 'fastify';
import { anyShapeStatus, deleteHalfModel, installParts, removeParts, stopInstall } from '../services/anyShape.js';
import { requireAdmin, requireUser } from './auth.js';

export function anyShapeRoutes(app: FastifyInstance) {
  app.get('/api/any-shape', { preHandler: requireUser }, async () => anyShapeStatus());
  app.post('/api/any-shape', { preHandler: requireAdmin }, async () => {
    void installParts();
    return anyShapeStatus();
  });
  app.post('/api/any-shape/stop', { preHandler: requireAdmin }, async () => {
    stopInstall();
    return anyShapeStatus();
  });
  /** The model file when it is not whole: only then. */
  app.delete('/api/any-shape/model', { preHandler: requireAdmin }, async (_req, reply) => (deleteHalfModel() ? anyShapeStatus() : reply.code(409).send({ error: 'There is no half model file' })));
  app.delete('/api/any-shape', { preHandler: requireAdmin }, async () => {
    removeParts();
    return anyShapeStatus();
  });
}
