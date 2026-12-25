// R190 (spec hm28 §5): the owner's tool groups per HiveBot character (HiveBot page → "What each character may do").
// Only the owner on his own screen: tokens (robots, apps) are refused, here and by scope.ts.
import type { FastifyInstance } from 'fastify';
import { requireUser } from './auth.js';
import { defaultGroups, GROUP_IDS, groupsOf, isCustom, resetGroups, setGroups, TOOL_CHARACTERS, TOOL_GROUPS } from '../services/hivebotTools.js';

const view = (ownerId: string) => ({
  groups: TOOL_GROUPS.map((g) => ({ id: g.id, label: g.label, hint: g.hint })),
  characters: TOOL_CHARACTERS.map((c) => ({ name: c, groups: groupsOf(ownerId, c), defaults: defaultGroups(c), custom: isCustom(ownerId, c) })),
});

export function hivebotToolRoutes(app: FastifyInstance) {
  app.get('/api/hivebot/tools', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Only the owner can see this' });
    return view(req.user!.id);
  });
  /** {character, groups: string[]} sets the ticks; {character, reset: true} goes back to the default. */
  app.put('/api/hivebot/tools', { preHandler: requireUser, bodyLimit: 16 * 1024 }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Only the owner can change this' });
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const character = typeof b.character === 'string' ? b.character.trim().toLowerCase() : '';
    if (!TOOL_CHARACTERS.includes(character)) return reply.code(400).send({ error: `Send { character }: one of ${TOOL_CHARACTERS.join(', ')}` });
    if (b.reset === true) resetGroups(req.user!.id, character);
    else {
      if (!Array.isArray(b.groups) || b.groups.some((g) => typeof g !== 'string' || !GROUP_IDS.includes(g))) return reply.code(400).send({ error: `Send { groups }: a list of ${GROUP_IDS.join(', ')}` });
      setGroups(req.user!.id, character, b.groups as string[]);
    }
    return view(req.user!.id);
  });
}
