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
/** Per model the score of its newest finished run in which something ran. */
export function agentScores(runs: AgentEvalRun[]): Record<string, AgentScore> {
  const out: Record<string, AgentScore> = {};
  for (const r of runs) {
    const s = agentScore(r);
    if (s && (!out[r.model] || s.at > out[r.model].at)) out[r.model] = s;
  }
  return out;
}
