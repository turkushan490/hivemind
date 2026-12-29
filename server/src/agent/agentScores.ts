// R303: what other parts need of the agent test, without its running parts (agentEval.ts needs the chat, the chat needs this).
import type { AgentEvalRun, AgentEvalState } from '@hivemind/shared';
import { honestTry } from '@hivemind/shared';
import { getSetting, setSetting } from '../db/index.js';

export const AGENT_EVAL_KEY = 'agent.eval';

let read: { raw: string; runs: AgentEvalRun[] } | undefined;
/** The finished runs, as stored. */
export function getAgentRuns(): AgentEvalRun[] {
  const raw = getSetting(AGENT_EVAL_KEY) ?? '{}';
  if (read?.raw === raw) return read.runs;
  let runs: AgentEvalRun[] = [];
  try {
    runs = (JSON.parse(raw) as Partial<AgentEvalState>).runs ?? [];
    for (const r of runs) for (const [id, l] of Object.entries(r.tasks)) r.tasks[Number(id)] = l.map(honestTry);
  } catch {
    /* none */
  }
  read = { raw, runs };
  return runs;
}

/** "Use the best one": Auto takes the best tested model for each kind of work. R301 F: on, until this user switches it off. */
const bestKey = (userId: string) => `user:${userId}:agentBest`;
export const agentBestOn = (userId: string) => getSetting(bestKey(userId)) !== 'off';
export const setAgentBest = (userId: string, on: boolean) => setSetting(bestKey(userId), on ? 'on' : 'off');
