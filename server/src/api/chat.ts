import type { FastifyInstance, FastifyReply } from 'fastify';
import { CHAT_PRESETS } from '@hivemind/shared';
import { addArtifacts } from '../services/chatStore.js';
import { draftView, getDraft, saveDraft } from '../services/skillDrafts.js';
import { isUnlocked } from '../services/unlock.js';
import { draftSkill, saveDraftedSkill } from '../services/skillMaker.js';
import { requireUser } from './auth.js';

async function safe(reply: FastifyReply, fn: () => unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (!code) throw e;
    return reply.code(code).send({ error: (e as Error).message });
  }
}

/** Chat presets and the skill-maker draft→test→save flow. */
export function chatRoutes(app: FastifyInstance) {
  // A limited API token may only save a skill when its scope allows skills (same rule as the Skills API).
  const noTokens = async (req: { user?: { scope?: { skills?: boolean } } }, reply: FastifyReply) => {
    if (req.user?.scope && req.user.scope.skills !== true) return reply.code(403).send({ error: 'This API token may not change skills' });
  };

  /** The presets a new chat can start from (same data the web menu uses). */
  app.get('/api/chat/presets', { preHandler: requireUser }, async () => CHAT_PRESETS);

  /** R127: the card of a skill drafted in a chat. One from an unlocked chat only while unlocked. */
  const draftOf = (user: Parameters<typeof isUnlocked>[0], id: string) => {
    const d = getDraft(user.id, id);
    if (d.hidden && !isUnlocked(user)) throw Object.assign(new Error('Turn on unlock mode first'), { statusCode: 403 });
    return d;
  };
  app.get('/api/chat/skill-drafts/:id', { preHandler: [requireUser, noTokens] }, async (req, reply) => safe(reply, () => draftView(draftOf(req.user!, (req.params as { id: string }).id))));

  /** The Save button. Body: {force?: true} = also when the skill was changed after the draft was made (else 409). */
  app.post('/api/chat/skill-drafts/:id/save', { preHandler: [requireUser, noTokens] }, async (req, reply) =>
    safe(reply, () => {
      const d = draftOf(req.user!, (req.params as { id: string }).id);
      const r = saveDraft(req.user!, d.id, { force: (req.body as { force?: unknown } | undefined)?.force === true });
      // Only a NEW skill is something this chat made (offered for deletion with the chat); a changed one was there before.
      if (r.created && d.chatId) addArtifacts(req.user!.id, d.chatId, [{ kind: 'skill', id: r.skill.id, name: r.skill.name }]);
      return draftView(r.draft);
    }),
  );

  /**
   * Skill maker — step 1: DRAFT. Given {goal}, drafts a skill and runs a quick self-test on an example. Returns
   * {draft, test, saved: false}. Nothing is persisted: the user must confirm (step 2) to save.
   */
  app.post('/api/chat/skill-maker/draft', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const goal = (req.body as { goal?: unknown } | undefined)?.goal;
      if (typeof goal !== 'string') return reply.code(400).send({ error: 'Send {goal}' });
      return draftSkill(req.user!, goal);
    }),
  );

  /**
   * Skill maker — step 2: SAVE. Persists the drafted skill only when {confirm: true} is sent (the user's explicit OK).
   * Without confirm it saves nothing, so a draft is never auto-saved.
   */
  app.post('/api/chat/skill-maker/save', { preHandler: [requireUser, noTokens] }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { confirm?: unknown; name?: unknown; description?: unknown; body?: unknown };
      if (b.confirm !== true) return reply.code(400).send({ error: 'Not confirmed — send {confirm: true} to save the skill after the user says OK' });
      if (typeof b.name !== 'string' || typeof b.body !== 'string') return reply.code(400).send({ error: 'Send the drafted {name, body} (and optional description)' });
      const skill = saveDraftedSkill(req.user!, { name: b.name, description: typeof b.description === 'string' ? b.description : undefined, body: b.body });
      return { skill, saved: true };
    }),
  );
}
