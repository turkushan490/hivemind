// The agent test's results (server/src/agent/agentEval.ts), shared with the Model test page's "Agent" tab.

/** One try of one task. */
export interface AgentEvalTry {
  ok: boolean;
  /** Why it failed, or was not run. */
  why?: string;
  notRun?: true;
  /** Calls to a model. */
  calls: number;
  promptTokens: number;
  /** Until the first words of the answer. */
  firstMs?: number;
  ms: number;
  /** Lines the person sees. */
  lines: number;
  /** Tool calls the model wrote, and how many of them were not well-formed. */
  toolCalls: number;
  badCalls: number;
  /** R303: the most tools HiveMind offered it in one step (0 = it never got any). */
  offered?: number;
  /** R303: what it did instead of calling a tool: wrote the call as text, asked the person something, or only talked. */
  instead?: 'text' | 'asked' | 'talked';
  /** R303: the start of its answer, for a job that failed. */
  said?: string;
}

/** R303: an error of the server or the settings, not of the model's work: such a job was not run. */
const SERVER_ERROR = /HTTP [45]\d\d|does not support (?:thinking|tools)|fetch failed|ECONN|ETIMEDOUT|socket hang up|not reachable|has no model "|out of memory/i;
/** A call the model wrote wrong also comes back as an HTTP error: that is the model's own. */
const OWN_FAULT = /invalid tool call|unexpected end of JSON|tool call arguments/i;
export const serverError = (why: string | undefined): boolean => !!why && SERVER_ERROR.test(why) && !OWN_FAULT.test(why);
/** Older tries that broke off on a server error (R303) or ran out of time (R316) count as not run too. */
export const honestTry = (t: AgentEvalTry): AgentEvalTry => (t && !t.ok && !t.notRun && (/^it took more than \d+ minutes/.test(t.why ?? '') || (/^it broke off:/.test(t.why ?? '') && serverError(t.why))) ? { ...t, notRun: true } : t);

/** Why a try failed, in words a person can follow. Undefined for a try that passed. */
export function plainWhy(t: AgentEvalTry | undefined): string | undefined {
  if (!t || t.ok) return undefined;
  const why = t.why ?? 'no reason was kept';
  if (t.notRun) return /does not support thinking/i.test(why) ? 'Not run: the server refused the question (this model cannot "think"); HiveMind now asks without that' : `Not run: ${why.replace(/^it broke off: /, '')}`;
  const how =
    t.offered === 0 && !t.toolCalls ? 'HiveMind gave it no tools in this job'
    : t.instead === 'text' ? 'it wrote the tool call as text, so nothing ran'
    : t.instead === 'asked' ? 'it asked you something instead of doing it'
    : t.instead === 'talked' ? 'it only talked about it and used no tool'
    : '';
  return `${why.charAt(0).toUpperCase()}${why.slice(1)}${how ? `: ${how}` : ''}`;
}
export interface AgentEvalRun {
  model: string;
  version: string;
  startedAt: string;
  finishedAt?: string;
  /** Per task number: its tries. */
  tasks: Record<number, AgentEvalTry[]>;
  /** Against the last finished run of this model: "task 4: pass -> fail". */
  changes?: string[];
  /** R176: the time it really ran (all nights together), in ms: the next night keeps this plus 20% free for it. */
  activeMs?: number;
}
export interface AgentEvalState {
  status: 'idle' | 'running' | 'paused';
  phase: string;
  /** The run going on, or paused until the next night. */
  current?: AgentEvalRun;
  timed?: boolean;
  /** Why the last run could not go on. */
  error?: string;
  /** Finished runs, newest first per model. */
  runs: AgentEvalRun[];
}

/** pass = every try passed. */
export function agentEvalMark(tries: AgentEvalTry[] | undefined): string {
  const ran = (tries ?? []).filter((t) => t && !t.notRun);
  if (!ran.length) return 'not run';
  const ok = ran.filter((t) => t.ok).length;
  return ok === ran.length ? 'pass' : ok ? `${ok} of ${ran.length}` : 'fail';
}

/** R303: a run as one number: per job the share of its tries that passed, over the jobs that ran. Undefined = none ran. */
export interface AgentScore {
  pct: number;
  /** Jobs passed in every try, jobs that ran, jobs that exist in this run. */
  passed: number;
  asked: number;
  at: string;
}
export function agentScore(run: AgentEvalRun): AgentScore | undefined {
  const shares: number[] = [];
  let passed = 0;
  for (const tries of Object.values(run.tasks)) {
    const ran = tries.filter((t) => t && !t.notRun);
    if (!ran.length) continue;
    const ok = ran.filter((t) => t.ok).length;
    shares.push(ok / ran.length);
    if (ok === ran.length) passed++;
  }
  if (!shares.length) return undefined;
  return { pct: Math.round((shares.reduce((a, b) => a + b, 0) / shares.length) * 100), passed, asked: shares.length, at: run.finishedAt ?? run.startedAt };
}
/** Fewer jobs than this say little about a model. */
export const AGENT_MIN = 10;
/**
 * The rating with the real work in it: the questions of the Model test and the jobs of the agent test count the same.
 * A model that was never tested as agent is held back (a small one can answer questions well and still do no job right).
 */
export const fullRating = (rating: number, agent: AgentScore | undefined): number => Math.round(agent ? (rating + agent.pct) / 2 : rating * 0.8);
/** Not tested as agent, or on few jobs: never quite "sure". */
export const fullSure = <T extends 'low' | 'medium' | 'high' | undefined>(sure: T, agent: AgentScore | undefined): T | 'medium' => (sure === 'high' && (agent?.asked ?? 0) < AGENT_MIN ? 'medium' : sure);

/** Per model the score of its newest finished run in which something ran. */
export function agentScores(runs: AgentEvalRun[]): Record<string, AgentScore> {
  const out: Record<string, AgentScore> = {};
  for (const r of runs) {
    const s = agentScore(r);
    if (s && (!out[r.model] || s.at > out[r.model].at)) out[r.model] = s;
  }
  return out;
}
