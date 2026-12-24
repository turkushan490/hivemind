// H37: what the Agent block and the workflow block share about background jobs and models: the services, and how a job,
// a step or a list of models reads as text.
import type { AgentStep } from '@hivemind/shared';

/** H37.1: the agent's jobs tool. Everything is limited to the jobs started from this run's own job (or this run). */
export interface JobServices {
  /** This run's own job id, when it is (part of) a job. */
  own(): string | undefined;
  list(): Promise<JobInfo[]>;
  status(id: string): Promise<JobInfo | undefined>;
  /** Until the job ends, or maxWaitSec; returns at once when the signal aborts. */
  wait(id: string, maxWaitSec: number, signal?: AbortSignal): Promise<JobInfo | undefined>;
  pause(id: string, children: boolean): Promise<boolean>;
  resume(id: string, children: boolean): Promise<boolean>;
  cancel(id: string, children: boolean): Promise<boolean>;
}

/** A job as a tool sees it (robotJobs.jobView, short). */
export interface JobInfo {
  jobId: string;
  title?: string;
  status: string;
  children?: string[];
  answer?: string;
  error?: string;
  failedLabel?: string;
  progress: { done: number; total: number; now?: string; agent?: AgentStep; waiting?: 'gpu' | 'owner' };
}

export interface ModelName {
  providerId: string;
  model: string;
  local?: boolean;
}

/** H37.8: the agent's models tool. */
export interface ModelServices {
  loaded(): Promise<{ server: string; models: { model: string; sizeBytes?: number; vramBytes?: number }[] }[]>;
  /** A model, or "all". What this run did not start itself keeps its models. */
  unload(model: string): Promise<{ unloaded: string[]; failed: { model: string; error: string }[] }>;
  freeComfy(): Promise<string>;
  /** Every model the owner can use, the local ones first. */
  list(): Promise<ModelName[]>;
}

/** Still going: a job in one of these states can end by itself. */
export const jobGoing = (status: string) => status === 'running' || status === 'queued' || status === 'paused';

/** The exact names to write in a workflow. */
export const modelLines = (all: ModelName[]) =>
  all.map((m) => `- {"providerId": "${m.providerId}", "model": "${m.model}"}${m.local ? ' (local)' : ''}`).join('\n') || 'No models here.';

/** A job for the agent: status, progress, answer, or the block that failed and its error. */
export function jobText(j: JobInfo): string {
  const p = j.progress;
  const lines = [`${j.jobId} "${j.title ?? ''}": ${j.status}${p.total ? ` (${p.done}/${p.total} blocks${p.now ? `, now: ${p.now}` : ''})` : ''}`];
  if (p.agent) lines.push(`  step ${p.agent.step}${p.agent.maxSteps ? `/${p.agent.maxSteps}` : ''}: ${p.agent.doing}`);
  if (p.waiting) lines.push(`  waiting for ${p.waiting === 'gpu' ? 'the GPU' : 'the owner'}`);
  if (j.children?.length) lines.push(`  started: ${j.children.join(', ')}`);
  if (j.error) lines.push(`  FAILED${j.failedLabel ? ` at "${j.failedLabel}"` : ''}: ${j.error}`);
  if (j.answer !== undefined) lines.push(`  answer:\n${j.answer.length > 8000 ? `${j.answer.slice(0, 8000)}\n…(cut)` : j.answer}`);
  return lines.join('\n');
}

const WORKFLOW_DOING: Record<string, string> = {
  list: 'listing my workflows',
  models: 'looking up the model names',
  blocks: 'looking up the blocks',
  create: 'making the workflow',
  update: 'fixing the workflow',
  run: 'running the workflow',
  delete: 'deleting the workflow',
};
const JOBS_DOING: Record<string, string> = { list: 'looking at my jobs', status: 'looking at job', wait: 'waiting for job', pause: 'pausing job', resume: 'going on with job', cancel: 'cancelling job' };

/** H37.4: a short readable line for what an agent's step does ("testing the site in the browser"). */
export function doingOf(tool: string, i: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v)).replace(/\s+/g, ' ').trim().slice(0, 80);
  const inProject = i.project ? ` in ${s(i.project)}` : '';
  switch (tool) {
    case 'readMemory':
      return `reading memory ${s(i.paths ?? i.path)}`.trim();
    case 'writeMemory':
      return `writing memory ${s(i.path)}`.trim();
    case 'search':
      return `searching the web for "${s(i.query)}"`;
    case 'listProjects':
      return 'looking at the projects';
    case 'createProject':
      return `making the project ${s(i.name)}`;
    case 'readProject':
      return `reading the project ${s(i.project)}`;
    case 'writeFiles': {
      const names = Array.isArray(i.files) ? s(i.files.map((f) => (f as { path?: unknown } | null)?.path).filter((p) => typeof p === 'string').join(', ')) : '';
      return `writing ${names || 'files'}${inProject}`;
    }
    case 'shell':
      return `running commands${inProject}`;
    case 'browser':
      return i.test ? `testing ${s(i.project) || 'the site'} in the browser` : 'using the browser';
    case 'workflow': {
      const op = s(i.op) || 'list';
      const what = op === 'run' && i.background ? 'starting the workflow' : (WORKFLOW_DOING[op] ?? `workflow ${op}`);
      return `${what}${i.name ? ` "${s(i.name)}"` : i.id ? ` ${s(i.id)}` : ''}`;
    }
    case 'runWorkflow':
      return `starting ${s(i.title) || s(i.canvas)}`;
    case 'jobs': {
      const op = s(i.op) || 'list';
      return `${JOBS_DOING[op] ?? `jobs ${op}`}${op !== 'list' && i.id ? ` ${s(i.id)}` : ''}`;
    }
    case 'askCharacter':
      return `asking ${s(i.character)}`;
    case 'askTeam':
      return `asking the team${Array.isArray(i.characters) ? ` (${s(i.characters.join(', '))})` : ''}`;
    case 'models':
      return `models: ${s(i.op) || 'loaded'}${i.model ? ` ${s(i.model)}` : ''}`;
    case 'sayNow':
      return 'telling the owner';
    case 'pause':
      return 'asking the owner';
    default:
      return tool;
  }
}
