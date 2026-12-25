// R187: one agent for all of HiveBot. An Agent block in one of HiveBot's own character workflows (or any Agent block set
// to "everything the chat has") does not run its own small JSON tool loop: its task goes to the chat agent, in the HiveBot
// chat of the device that asked (the robot's current chat, a browser tab's, or "workflow" for a run on the screen). So it
// has the full tool set of the chat (files, projects, sites + browser test, pictures, 3D, workflows, research, memory,
// home) minus the vault and hidden data (hivebotTurn.ts NEVER + agentChatOf), and every step is seen live in that chat.
//
// Returns undefined when it may not: a locked / guest talk, a locked robot, a hidden workflow, a limited API token, or a
// chat that is already answering (the agent block may be called from that very answer: waiting for it would never end).
// The block then runs its own tools as before.
import { db } from '../db/index.js';
import { protectedWorkflow } from '../agent/workflowTools.js';
import { chatForMessage } from './hivebotChatStore.js';
import { cleanDevice, robotLocked, type ChatKind } from './hivebotChats.js';
import { hivebotMessage, hivebotTurnRunning, stopHiveBotTurn } from './hivebotTurn.js';

export interface AgentBlockWork {
  ownerId: string;
  /** The robot whose token started the run. */
  robotId?: string;
  /** The run was started by a limited API token (not a robot's own). */
  limitedToken: boolean;
  canvasId?: string;
  /** A hidden workflow: HiveBot never sees hidden things. */
  hidden: boolean;
  vars: Record<string, string>;
  /** The block's setting (undefined = the default). */
  toolSet?: 'chat' | 'own';
  task: string;
  character?: string;
  signal?: AbortSignal;
  /** A short line on the block while the chat agent works. */
  onStep?: (note: string) => void;
}

/** HiveBot's own character workflows ("hivebot", "hivebot-…", not the characters' workspaces or talk workflows). */
export const characterWorkflow = (canvasId: string | undefined) => !!canvasId && protectedWorkflow(canvasId) && !canvasId.startsWith('hivebot-talk-');

/** Does this Agent block use the chat agent (before the lock checks)? */
export const usesChatTools = (toolSet: 'chat' | 'own' | undefined, canvasId: string | undefined) => toolSet === 'chat' || (toolSet === undefined && characterWorkflow(canvasId));

/** The session row of a HiveBot device (the /v1 hivemind_vars.session), if there is one. */
const sessionRow = (ownerId: string, id: string) =>
  db.prepare('SELECT kind, locked FROM hivebot_sessions WHERE owner_id = ? AND id = ?').get(ownerId, id) as { kind: string; locked: number } | undefined;

/** Why the chat agent may not do this block's work (undefined: it may). */
export function chatWorkRefused(o: Pick<AgentBlockWork, 'ownerId' | 'robotId' | 'limitedToken' | 'hidden' | 'vars'>): string | undefined {
  if (o.hidden) return 'a hidden workflow';
  if (o.limitedToken && !o.robotId) return 'a limited API token';
  if (o.vars.locked === 'true' || o.vars.guest === 'true') return 'a locked talk';
  if (o.robotId && robotLocked(o.robotId)) return 'the robot is locked';
  const session = o.vars.session ? sessionRow(o.ownerId, o.vars.session.slice(0, 80)) : undefined;
  if (session?.locked) return 'a locked talk';
  return undefined;
}

/** The device whose HiveBot chat gets the work, and its kind. */
function deviceOf(o: AgentBlockWork): { device: string; kind: ChatKind } {
  const session = o.vars.session ? cleanDevice(o.vars.session) : '';
  if (session) {
    const row = sessionRow(o.ownerId, session);
    return { device: session, kind: o.robotId || row?.kind === 'robot' ? 'robot' : row?.kind === 'browser' ? 'browser' : 'pc' };
  }
  if (o.robotId) return { device: `robot-${o.robotId}`, kind: 'robot' };
  return { device: 'workflow', kind: 'pc' };
}

/**
 * Does the block's task with the chat agent in the device's HiveBot chat (an unlocked one). The answer text, or undefined
 * when it may not (the block then uses its own tools). A failed turn throws, like a failed tool loop.
 */
export async function agentBlockWork(o: AgentBlockWork): Promise<string | undefined> {
  if (!usesChatTools(o.toolSet, o.canvasId) || !o.task.trim()) return undefined;
  const refused = chatWorkRefused(o);
  if (refused) {
    o.onStep?.(`own tools only (${refused})`);
    return undefined;
  }
  const { device, kind } = deviceOf(o);
  const character = o.character?.trim().toLowerCase().slice(0, 30) || undefined;
  const target = chatForMessage(o.ownerId, { device, kind, guest: false, character, firstText: o.task });
  if (hivebotTurnRunning(target.chat.id)) {
    o.onStep?.('own tools only (its HiveBot chat is answering already)');
    return undefined;
  }
  let answer: string | undefined;
  let failed = '';
  // The workflow run is cancelled: the chat's answer stops too (saved as stopped).
  const stop = () => stopHiveBotTurn(target.chat.id);
  o.signal?.addEventListener('abort', stop, { once: true });
  try {
    o.onStep?.(`working in the HiveBot chat "${target.chat.title}"`);
    await hivebotMessage({
      caller: { ownerId: o.ownerId, ...(o.robotId && { robotId: o.robotId }), locked: false },
      chat: target.chat,
      isNew: target.isNew,
      text: o.task.slice(0, 20_000),
      character,
      mode: 'agent',
      send: (e) => {
        if (e.type === 'done') answer = e.message.text;
        else if (e.type === 'error') failed = e.message;
        else if (e.type === 'tool' && e.status === 'start') o.onStep?.(`chat agent: ${e.asked || e.name}`.slice(0, 180));
        else if (e.type === 'say') o.onStep?.(`chat agent: ${e.text}`.slice(0, 180));
      },
    });
  } finally {
    o.signal?.removeEventListener('abort', stop);
  }
  if (o.signal?.aborted) throw new Error('Cancelled');
  if (!answer?.trim() && failed) throw new Error(failed);
  return answer ?? '';
}
