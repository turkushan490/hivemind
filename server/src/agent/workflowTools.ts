// R181 (C3): the chat agent controls workflows: find them, run them (long ones as a background job the chat follows),
// see how a job is doing, pause / resume / stop / answer it, and change a workflow (asked first, with a backup and undo).
// Also `home` (Home Assistant), only in an unlocked chat. For the normal Chat page and for HiveBot chats.
//
// What a chat may see: a HiveBot chat never sees hidden workflows (not listed, not by id, not in errors). A normal
// chat sees them only when the chat itself is unlocked AND the owner's unlock mode is on (the same rule as everywhere).
// HiveBot's own workflows (`hivebot`, `hivebot-*`) may be run but not changed, except its workspaces (`hivebot-ws-*`).
import type { CanvasGraph, ChatEvent } from '@hivemind/shared';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { canvasAllowed } from '../api/scope.js';
import { seesCanvas } from '../services/unlock.js';
import type { AgentTool, WorkflowDesign } from './chatAgent.js';

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

export interface WorkflowRow {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  graph: string;
  shared: number;
  folder: string | null;
  hidden: number;
  managed_by: string | null;
}

/** Blocks that send, post, buy, delete or act outside HiveMind: a run of a workflow with one is asked first. */
export const ACTING_BLOCKS = new Set(['homeassistant', 'haDirect', 'webhook', 'discord', 'git', 'deploy', 'shell', 'browser', 'agent', 'workflow']);
/** Home Assistant domains whose services are asked first (doors, alarms, garage doors). */
const ASK_DOMAINS = new Set(['lock', 'alarm_control_panel', 'cover', 'valve', 'siren', 'script', 'automation', 'shell_command', 'rest_command', 'notify']);
/** What a service acts on may only be said in entity_id, where it is checked. */
const TARGETS = ['entity_id', 'device_id', 'area_id', 'floor_id', 'label_id', 'target'];

/** The variables a workflow reads ({{vars.name}}), so the agent knows what to give it. */
export function varsOf(graph: CanvasGraph): string[] {
  const seen = new Set<string>();
  for (const m of JSON.stringify(graph).matchAll(/\{\{\s*vars\.([A-Za-z_][\w-]*)\s*\}\}/g)) seen.add(m[1]);
  return [...seen].slice(0, 20);
}

/**
 * The blocks of a graph that act outside HiveMind (their labels or types). A block that runs another workflow counts
 * when that workflow acts, or when it can't be looked up (a name filled in during the run, or one that isn't there).
 */
export function actingBlocks(graph: CanvasGraph, other: (canvas: string) => { id: string; graph: CanvasGraph } | undefined = () => undefined, seen = new Set<string>()): string[] {
  return graph.nodes
    .filter((n) => {
      if (ACTING_BLOCKS.has(n.type)) return true;
      if (n.type !== 'runWorkflow' && n.type !== 'callWorkflow') return false;
      const inner = other(String((n.config as { canvas?: unknown } | undefined)?.canvas ?? '').trim());
      if (!inner) return true;
      if (seen.has(inner.id)) return false;
      return actingBlocks(inner.graph, other, new Set([...seen, inner.id])).length > 0;
    })
    .map((n) => n.label || n.type);
}

/** HiveBot's own workflows may run but are never changed from a chat; its workspaces may. */
export const protectedWorkflow = (id: string) => (id === 'hivebot' || id.startsWith('hivebot-')) && !id.startsWith('hivebot-ws-');

/** What changed between two graphs, as short lines for the owner. */
export function graphDiff(a: CanvasGraph, b: CanvasGraph): string[] {
  const name = (n: CanvasGraph['nodes'][number]) => `${n.label || n.type} (${n.type})`;
  const before = new Map(a.nodes.map((n) => [n.id, n]));
  const after = new Map(b.nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  for (const n of b.nodes) if (!before.has(n.id)) out.push(`+ new block ${name(n)}`);
  for (const n of a.nodes) if (!after.has(n.id)) out.push(`- removed block ${name(n)}`);
  for (const n of b.nodes) {
    const o = before.get(n.id);
    if (!o) continue;
    const oc = (o.config ?? {}) as Record<string, unknown>;
    const nc = (n.config ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(oc), ...Object.keys(nc)])].filter((k) => JSON.stringify(oc[k]) !== JSON.stringify(nc[k]));
    if (o.label !== n.label) keys.unshift('label');
    if (o.type !== n.type) keys.unshift('type');
    if (keys.length) out.push(`~ ${name(n)}: ${keys.slice(0, 6).join(', ')} changed`);
  }
  const edge = (e: CanvasGraph['edges'][number]) => `${e.source}>${e.target}`;
  const ea = new Set(a.edges.map(edge));
  const eb = new Set(b.edges.map(edge));
  const added = [...eb].filter((x) => !ea.has(x)).length;
  const removed = [...ea].filter((x) => !eb.has(x)).length;
  if (added || removed) out.push(`connections: ${added} new, ${removed} removed`);
  return out.length ? out : ['nothing changes'];
}

// ---- confirmations: an ask card with buttons; the owner's next message is the button text ------------------------
interface Pending {
  yes: string;
  until: number;
  data?: unknown;
}
const pending = new Map<string, Pending>();
const pendKey = (chatId: string, key: string) => `${chatId}\u0000${key}`;

/** Did the owner press this exact "yes" button in the message that started this turn? Used up by this call. */
function confirmed(chatId: string, key: string, now: string | undefined): Pending | undefined {
  const k = pendKey(chatId, key);
  const p = pending.get(k);
  if (!p || p.until < Date.now() || !now || now.trim() !== p.yes) return undefined;
  pending.delete(k);
  return p;
}

function askFirst(chatId: string, key: string, question: string, yes: string, no: string, data?: unknown): { text: string; event: ChatEvent } {
  pending.set(pendKey(chatId, key), { yes, until: Date.now() + 60 * 60_000, data });
  return {
    text: `The owner is asked first: "${question.split('\n')[0]}". Stop now: he answers with a button, and his next message tells you to go on (call the same tool again then).`,
    event: { type: 'ask', question, buttons: [yes, no] },
  };
}

/** For the tests: forget the open questions. */
export const clearPending = () => pending.clear();

// ---- the jobs a chat started ---------------------------------------------------------------------------------------
export function linkChatJob(o: { chatId: string; jobId: string; ownerId: string; kind: 'chat' | 'hivebot'; hidden: boolean }) {
  db.prepare('INSERT OR IGNORE INTO chat_jobs (chat_id, job_id, owner_id, kind, hidden) VALUES (?, ?, ?, ?, ?)').run(o.chatId, o.jobId, o.ownerId, o.kind, o.hidden ? 1 : 0);
}

/** The jobs this chat started, newest first. Hidden ones only when the caller may see them. */
export function chatJobIds(ownerId: string, chatId: string, kind: 'chat' | 'hivebot', withHidden: boolean): string[] {
  return (
    db
      .prepare(`SELECT job_id FROM chat_jobs WHERE owner_id = ? AND chat_id = ? AND kind = ?${withHidden ? '' : ' AND hidden = 0'} ORDER BY created_at DESC, rowid DESC LIMIT 50`)
      .all(ownerId, chatId, kind) as { job_id: string }[]
  ).map((r) => r.job_id);
}

export interface WorkflowToolDeps {
  /** Starts a saved workflow as a background job (the real one starts a run and a robot job). */
  startJob?(o: { user: User; row: WorkflowRow; question: string; vars: Record<string, string> }): Promise<{ jobId: string; runId: string }>;
  /** The Home Assistant REST call (fake in tests). */
  homeCall?(o: { method: 'GET' | 'POST'; path: string; body?: unknown; signal: AbortSignal }): Promise<unknown>;
  /** How long run_workflow waits for a short job to finish before it answers "it runs in the background". */
  waitMs?: number;
}

export function workflowTools(
  o: {
    user: User;
    chatId: string;
    /** 'chat' = the Chat page; 'hivebot' = a HiveBot chat. */
    kind: 'chat' | 'hivebot';
    /** Is this chat unlocked right now? Asked again at every call (HiveBot can be locked halfway). */
    unlocked: () => boolean;
    /** The owner's own message that started this turn (a pressed button arrives as its text). */
    now?: string;
    model?: string;
    designWorkflow?: (x: { ownerId: string; modelId: string; message: string; current?: CanvasGraph; signal: AbortSignal }) => Promise<WorkflowDesign>;
  },
  deps: WorkflowToolDeps = {},
): AgentTool[] {
  const { user } = o;
  // Hidden workflows: never in a HiveBot chat; in a normal chat only while the chat is unlocked and unlock mode is on.
  const sees = (r: Pick<WorkflowRow, 'id' | 'owner_id' | 'hidden'>) => canvasAllowed(user, r.id) && (!r.hidden || (o.kind === 'chat' && o.unlocked() && seesCanvas(user, r)));
  const rows = () =>
    (db.prepare('SELECT id, owner_id, name, description, graph, shared, folder, hidden, managed_by FROM canvases WHERE owner_id = ? OR shared = 1 ORDER BY updated_at DESC').all(user.id) as unknown as WorkflowRow[]).filter(sees);
  /** A workflow that a block names (id or name), for the "does it act outside" check. */
  const inner = (canvas: string) => {
    const r = db.prepare('SELECT id, graph FROM canvases WHERE (owner_id = ? OR shared = 1) AND (id = ? OR lower(name) = lower(?)) ORDER BY id = ? DESC').get(user.id, canvas, canvas, canvas) as { id: string; graph: string } | undefined;
    return canvas && r ? { id: r.id, graph: JSON.parse(r.graph) as CanvasGraph } : undefined;
  };
  const notFound = (raw: string) => new Error(`No workflow "${raw.slice(0, 80)}". Use list_workflows to find the right one.`);
  /** By id, else by exact name, else by a single name that contains the words. Hidden ones the chat may not see don't exist. */
  const find = (v: unknown): WorkflowRow => {
    const raw = typeof v === 'string' ? v.trim() : '';
    if (!raw) throw new Error('Give the workflow (its name or id)');
    const all = rows();
    const low = raw.toLowerCase();
    const hit = all.find((r) => r.id === raw) ?? all.find((r) => r.name.toLowerCase() === low);
    if (hit) return hit;
    const some = all.filter((r) => r.name.toLowerCase().includes(low));
    if (some.length === 1) return some[0];
    if (some.length > 1) throw new Error(`Several workflows match "${raw.slice(0, 80)}": ${some.slice(0, 8).map((r) => `${r.name} (id ${r.id})`).join(', ')}. Say which one.`);
    throw notFound(raw);
  };
  const mayChange = (r: WorkflowRow) => {
    if (r.owner_id !== user.id) throw new Error(`"${r.name}" belongs to someone else and is only shared: it can be run, not changed.`);
    if (protectedWorkflow(r.id)) throw new Error(`"${r.name}" is one of HiveBot's own workflows: it can be run, not changed from a chat.`);
  };
  /** A job of this owner the chat may see: its workflow is not hidden from this chat, nor was it started by an unlocked chat. */
  const jobFor = async (v: unknown) => {
    const id = typeof v === 'string' ? v.trim() : '';
    const { getJob } = await import('../services/robotJobs.js');
    const j = id ? getJob(user.id, id) : undefined;
    if (!j) return undefined;
    if (j.canvas_id) {
      const row = db.prepare('SELECT id, owner_id, hidden FROM canvases WHERE id = ?').get(j.canvas_id) as { id: string; owner_id: string; hidden: number } | undefined;
      if (row && !sees(row)) return undefined;
    }
    const link = db.prepare('SELECT MAX(hidden) AS hidden FROM chat_jobs WHERE job_id = ?').get(j.id) as { hidden: number | null } | undefined;
    if (link?.hidden && !(o.kind === 'chat' && o.unlocked())) return undefined;
    return j;
  };
  const noJob = (v: unknown) => `No job "${String(v ?? '').slice(0, 60)}". workflow_status without a job lists the ones this chat started.`;

  const tools: AgentTool[] = [
    {
      def: fn(
        'list_workflows',
        "Find the owner's saved workflows by name or description. Shows each one's id, folder, what it does, the values it reads ({{vars.…}}) and whether it acts outside HiveMind (sends, posts, deletes: then running it is asked first).",
        { query: { type: 'string', description: 'Words from the name or description (empty = the newest)' } },
        [],
      ),
      label: (a) => (a.query ? `Looking for workflows about ${String(a.query).slice(0, 60)}` : 'Listing workflows'),
      run: async (a) => {
        const q = typeof a.query === 'string' ? a.query.trim().toLowerCase() : '';
        const words = q.split(/\s+/).filter((w) => w.length > 1);
        const all = rows();
        const hits = words.length ? all.filter((r) => words.every((w) => `${r.name} ${r.description ?? ''} ${r.folder ?? ''}`.toLowerCase().includes(w))) : all;
        if (!hits.length) return { text: q ? `No workflow matches "${q}" (${all.length} workflows in total).` : 'There are no saved workflows.' };
        const line = (r: WorkflowRow) => {
          const g = JSON.parse(r.graph) as CanvasGraph;
          const vars = varsOf(g);
          const acts = actingBlocks(g, inner, new Set([r.id]));
          return `- ${r.name} (id ${r.id}${r.folder ? `, folder ${r.folder}` : ''}${r.owner_id !== user.id ? ', shared by someone else' : ''})${r.description ? `: ${r.description.slice(0, 200)}` : ''}${vars.length ? `\n  values: ${vars.join(', ')}` : ''}${acts.length ? `\n  acts outside HiveMind: ${acts.slice(0, 5).join(', ')}` : ''}`;
        };
        return { text: `Workflows${q ? ` for "${q}"` : ''} (${hits.length}${hits.length > 20 ? ', the first 20' : ''}):\n${hits.slice(0, 20).map(line).join('\n')}` };
      },
    },
    {
      def: fn(
        'run_workflow',
        'Run a saved workflow with a question and values. It runs as a background job: a short one answers here, a long one goes on and this chat follows it (workflow_status). A workflow that sends, posts, buys or deletes is asked first.',
        {
          workflow: { type: 'string', description: 'Its name or id (list_workflows)' },
          question: { type: 'string', description: 'What it gets as its question / input' },
          values: { type: 'object', description: 'Values for its {{vars.…}}, e.g. {"city": "Paris"}', additionalProperties: { type: 'string' } },
        },
        ['workflow', 'question'],
      ),
      label: (a) => `Running workflow ${String(a.workflow ?? '').slice(0, 60)}`,
      run: async (a, signal) => {
        const r = find(a.workflow);
        let question = typeof a.question === 'string' && a.question.trim() ? a.question.trim().slice(0, 20_000) : 'Go';
        let vars: Record<string, string> = {};
        if (a.values && typeof a.values === 'object' && !Array.isArray(a.values))
          for (const [k, v] of Object.entries(a.values as Record<string, unknown>).slice(0, 30)) if (/^[A-Za-z_][\w-]{0,40}$/.test(k) && v !== undefined && v !== null) vars[k] = String(v).slice(0, 4000);
        const graph = JSON.parse(r.graph) as CanvasGraph;
        const acts = actingBlocks(graph, inner, new Set([r.id]));
        const key = `run:${r.id}`;
        if (acts.length) {
          const ok = confirmed(o.chatId, key, o.now);
          const values = Object.entries(vars).map(([k, v]) => `${k}: ${v.slice(0, 200)}`);
          if (!ok)
            return askFirst(
              o.chatId,
              key,
              `Run the workflow "${r.name}"? It acts outside HiveMind (${acts.slice(0, 5).join(', ')}).\nQuestion: ${question.slice(0, 1000)}${question.length > 1000 ? '…' : ''}${values.length ? `\nValues: ${values.join(', ')}` : ''}`,
              `Run ${r.name}`.slice(0, 80),
              "Don't run it",
              { question, vars },
            );
          // Exactly what the owner said yes to, whatever the model writes now.
          ({ question, vars } = ok.data as { question: string; vars: Record<string, string> });
        }
        const start = deps.startJob ?? startJobReal;
        const { jobId } = await start({ user, row: r, question, vars });
        linkChatJob({ chatId: o.chatId, jobId, ownerId: user.id, kind: o.kind, hidden: !!r.hidden || (o.kind === 'chat' && o.unlocked()) });
        // A short job answers here; a long one goes on by itself.
        const { getJob, jobView } = await import('../services/robotJobs.js');
        const until = Date.now() + (deps.waitMs ?? 45_000);
        // R189: the live workflow card in this message (stored with it: opened tomorrow it shows the finished run).
        const card = (status: 'running' | 'done' | 'error'): ChatEvent => ({ type: 'workflow', id: jobId, name: r.name, status, runId: getJob(user.id, jobId)?.run_id });
        for (;;) {
          const j = getJob(user.id, jobId);
          const v = j && jobView(j);
          if (v && (v.status === 'done' || v.status === 'failed' || v.status === 'cancelled' || v.question))
            return { text: `Job ${jobId} (${r.name}):\n${statusText(v)}`, failed: v.status !== 'done' && !v.question, event: card(v.question ? 'running' : v.status === 'done' ? 'done' : 'error') };
          if (Date.now() >= until || signal.aborted)
            return {
              text: `"${r.name}" runs as background job ${jobId}${v ? ` (${v.status}${v.progress.now ? `, now: ${v.progress.now}` : ''})` : ''}. It goes on by itself and this chat follows it; workflow_status with this job id says how it is doing.`,
              event: card('running'),
            };
          await new Promise((res) => setTimeout(res, 500));
        }
      },
    },
    {
      def: fn(
        'workflow_status',
        'How a workflow job is doing: its status, the step it is on, its question, the result or the real error. Without a job: the jobs this chat started.',
        { job: { type: 'string', description: 'The job id (job_…); empty = the jobs of this chat' } },
        [],
      ),
      label: () => 'Checking the workflow jobs',
      run: async (a) => {
        const { getJob, jobView } = await import('../services/robotJobs.js');
        if (typeof a.job === 'string' && a.job.trim()) {
          const j = await jobFor(a.job);
          if (!j) return { text: noJob(a.job), failed: true };
          return { text: `Job ${j.id}${j.title ? ` (${j.title})` : ''}:\n${statusText(jobView(j, true))}` };
        }
        const ids = chatJobIds(user.id, o.chatId, o.kind, o.kind === 'chat' && o.unlocked());
        const views = ids.map((id) => getJob(user.id, id)).filter((j): j is NonNullable<typeof j> => !!j).map((j) => jobView(j));
        if (!views.length) return { text: 'This chat has not started any workflow jobs.' };
        return {
          text: `The jobs this chat started (newest first):\n${views
            .slice(0, 15)
            .map((v) => `- ${v.jobId}${v.title ? ` ${v.title}` : ''}: ${v.status}${v.progress.now ? `, now: ${v.progress.now}` : ''}${v.question ? `, asks: ${v.question.text.slice(0, 120)}` : ''}`)
            .join('\n')}`,
        };
      },
    },
    {
      def: fn(
        'control_workflow',
        'Steer a running workflow job: pause (the step that runs finishes, nothing new starts), resume, stop, or answer its question.',
        {
          job: { type: 'string', description: 'The job id (job_…)' },
          action: { type: 'string', enum: ['pause', 'resume', 'stop', 'answer'] },
          answer: { type: 'string', description: 'answer: the answer to its question (yes / no / text)' },
        },
        ['job', 'action'],
      ),
      label: (a) => `${String(a.action ?? 'Steering')} job ${String(a.job ?? '')}`.slice(0, 80),
      run: async (a) => {
        const j = await jobFor(a.job);
        if (!j) return { text: noJob(a.job), failed: true };
        const jobs = await import('../services/robotJobs.js');
        const action = String(a.action ?? '');
        if (action === 'pause') {
          const n = jobs.pauseJob(user.id, j.id, true);
          return n.length ? { text: `Paused ${n.join(', ')}: the step that runs finishes first.` } : { text: 'The job is not running, so it was not paused.', failed: true };
        }
        if (action === 'resume') {
          const n = jobs.resumeJob(user.id, j.id, true);
          return n.length ? { text: `Going on with ${n.join(', ')}.` } : { text: 'The job is not paused.', failed: true };
        }
        if (action === 'stop') {
          const n = jobs.cancelJob(user.id, j.id, true, 'Stopped from the chat');
          return n.length ? { text: `Stopped ${n.join(', ')}.` } : { text: 'The job had already ended.', failed: true };
        }
        if (action === 'answer') {
          const answer = typeof a.answer === 'string' ? a.answer.trim().slice(0, 4000) : '';
          if (!answer) throw new Error('Give the answer');
          const { answerNotice, openQuestionOf } = await import('../services/jobNotices.js');
          const q = openQuestionOf(user.id, j.id);
          if (!q) return { text: 'This job has no open question.', failed: true };
          const r = answerNotice(user.id, q.id, answer);
          return r === 'ok' ? { text: `Answered "${q.text.slice(0, 120)}" with "${answer.slice(0, 120)}".` } : r === 'unclear' ? { text: 'The job wants yes or no.', failed: true } : { text: 'The question was already closed.', failed: true };
        }
        throw new Error('action is pause, resume, stop or answer');
      },
    },
  ];

  if (o.designWorkflow && o.model) {
    const design = o.designWorkflow;
    const model = o.model;
    tools.push({
      def: fn(
        'change_workflow',
        "Change an existing workflow of the owner. It shows what changes and asks the owner first; the old version is kept as a backup. action 'undo' puts the last backup back (also asked first).",
        {
          workflow: { type: 'string', description: 'Its name or id' },
          change: { type: 'string', description: 'What to change, in plain words' },
          action: { type: 'string', enum: ['change', 'undo'] },
        },
        ['workflow'],
      ),
      label: (a) => `${a.action === 'undo' ? 'Undoing a change to' : 'Changing'} workflow ${String(a.workflow ?? '').slice(0, 60)}`,
      run: async (a, signal) => {
        const r = find(a.workflow);
        mayChange(r);
        const current = JSON.parse(r.graph) as CanvasGraph;
        if (a.action === 'undo') {
          const b = db.prepare('SELECT id, graph, created_at FROM canvas_backups WHERE canvas_id = ? AND owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(r.id, user.id) as
            | { id: string; graph: string; created_at: string }
            | undefined;
          if (!b) return { text: `"${r.name}" has no backup to go back to.`, failed: true };
          const key = `undo:${r.id}:${b.id}`;
          if (!confirmed(o.chatId, key, o.now))
            return askFirst(o.chatId, key, `Put "${r.name}" back as it was on ${b.created_at}?\n${graphDiff(current, JSON.parse(b.graph) as CanvasGraph).join('\n')}`, `Undo ${r.name}`.slice(0, 80), 'Keep it as it is');
          db.prepare('DELETE FROM canvas_backups WHERE id = ?').run(b.id);
          saveGraph(r, JSON.parse(b.graph) as CanvasGraph, user.id);
          return { text: `"${r.name}" is back as it was on ${b.created_at} (the version before the undo is kept as a backup).`, link: '/?tab=canvas', artifact: { kind: 'workflow', id: r.id, name: r.name } };
        }
        const key = `change:${r.id}`;
        const ok = confirmed(o.chatId, key, o.now);
        if (ok) {
          const d = ok.data as { graph: CanvasGraph; base: string };
          // Changed by someone else since it was shown: ask again with the new difference.
          if (d.base !== r.graph) return { text: `"${r.name}" was changed in the meantime: describe the change again so the owner sees the new difference.`, failed: true };
          saveGraph(r, d.graph, user.id);
          return { text: `Saved the change to "${r.name}". The old version is kept: change_workflow with action "undo" puts it back.`, link: '/?tab=canvas', artifact: { kind: 'workflow', id: r.id, name: r.name } };
        }
        const change = typeof a.change === 'string' ? a.change.trim() : '';
        if (!change) throw new Error('Say what to change');
        const d = await design({ ownerId: user.id, modelId: model, message: change.slice(0, 4000), current, signal });
        if (!d.graph) return { text: `Could not make the change: ${d.reply}`, failed: true };
        const next = d.graph as CanvasGraph;
        return askFirst(
          o.chatId,
          key,
          `Change the workflow "${r.name}" like this?\n${graphDiff(current, next).slice(0, 15).join('\n')}${d.ok ? '' : `\n(warnings: ${d.note})`}`,
          `Save the change to ${r.name}`.slice(0, 80),
          'Keep it as it is',
          { graph: next, base: r.graph },
        );
      },
    });
  }

  // Home Assistant: only for the owner (an admin, no token), only in an unlocked chat, checked again at every call.
  if (user.role === 'admin' && !user.scope && !user.tokenId && o.unlocked()) {
    const call = deps.homeCall ?? homeCallReal;
    tools.push({
      def: fn(
        'home',
        'Home Assistant: list devices (with their state), or switch one (a service like light.turn_on). Doors, locks, alarms and covers are asked first.',
        {
          action: { type: 'string', enum: ['list', 'call'] },
          query: { type: 'string', description: 'list: words in the name or entity id, e.g. "kitchen light"' },
          service: { type: 'string', description: 'call: domain.service, e.g. light.turn_on' },
          entity_id: { type: 'string', description: 'call: e.g. light.kitchen' },
          data: { type: 'object', description: 'call: extra service data, e.g. {"brightness_pct": 50}' },
        },
        ['action'],
      ),
      label: (a) => (a.action === 'call' ? `Home: ${String(a.service ?? '')} ${String(a.entity_id ?? '')}`.slice(0, 80) : 'Looking at the home devices'),
      run: async (a, signal) => {
        if (!o.unlocked()) return { text: 'This chat is locked now: Home Assistant is only for an unlocked chat.', failed: true };
        if (a.action === 'call') {
          const service = String(a.service ?? '').trim();
          const entity = String(a.entity_id ?? '').trim();
          const m = /^([a-z_]+)\.([a-z0-9_]+)$/.exec(service);
          if (!m) throw new Error('service is domain.service, e.g. light.turn_on');
          if (entity && !/^[a-z_]+\.[a-z0-9_]+$/.test(entity)) throw new Error('entity_id looks like light.kitchen');
          const key = `home:${service}:${entity}`;
          let data = a.data && typeof a.data === 'object' && !Array.isArray(a.data) ? (a.data as Record<string, unknown>) : {};
          if (TARGETS.some((k) => k in data)) throw new Error('Name the device in entity_id, not in data (one call per device)');
          // Without a device a service can reach anything (a script, a restart, every light): asked first too.
          if (!entity || ASK_DOMAINS.has(m[1]) || ASK_DOMAINS.has(entity.split('.')[0])) {
            const ok = confirmed(o.chatId, key, o.now);
            const extra = Object.keys(data).length ? `\nWith: ${JSON.stringify(data).slice(0, 500)}` : '';
            if (!ok) return askFirst(o.chatId, key, `${service} on ${entity || 'Home Assistant'}?${extra}`, `Yes, ${service} ${entity}`.trim().slice(0, 80), 'No', data);
            data = ok.data as Record<string, unknown>;
          }
          await call({ method: 'POST', path: `/api/services/${m[1]}/${m[2]}`, body: { ...data, ...(entity && { entity_id: entity }) }, signal });
          return { text: `Done: ${service}${entity ? ` on ${entity}` : ''}.` };
        }
        const states = (await call({ method: 'GET', path: '/api/states', signal })) as { entity_id: string; state: string; attributes?: { friendly_name?: string } }[];
        const words = String(a.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = (Array.isArray(states) ? states : []).filter((s) => words.every((w) => `${s.entity_id} ${s.attributes?.friendly_name ?? ''}`.toLowerCase().includes(w)));
        if (!hits.length) return { text: 'No device matches.' };
        return { text: hits.slice(0, 40).map((s) => `- ${s.attributes?.friendly_name ?? s.entity_id} (${s.entity_id}): ${s.state}`).join('\n') + (hits.length > 40 ? `\n… ${hits.length - 40} more: say more words` : '') };
      },
    });
  }
  return tools;
}

/** A job's status as plain lines for the model. */
type View = ReturnType<typeof import('../services/robotJobs.js').jobView>;
function statusText(v: View): string {
  const lines = [`status: ${v.status}`, `steps: ${v.progress.done} of ${v.progress.total} done${v.progress.now ? `, now: ${v.progress.now}` : ''}`];
  if (v.progress.waiting) lines.push(`waiting for: ${v.progress.waiting}`);
  if (v.question) lines.push(`it asks: ${v.question.text}`);
  if (v.status === 'done' && 'answer' in v && v.answer !== undefined) lines.push(`result:\n${String(v.answer).slice(0, 6000)}`);
  if (v.status === 'failed' && 'error' in v && v.error) lines.push(`error${'failedLabel' in v && v.failedLabel ? ` in ${v.failedLabel}` : ''}: ${v.error}`);
  if (v.files.length) lines.push(`files: ${v.files.slice(0, 10).map((f) => f.url).join(', ')}`);
  return lines.join('\n');
}

/** Keeps the old version as a backup (the last 20 per workflow), then saves the new graph. */
function saveGraph(r: WorkflowRow, next: CanvasGraph, ownerId: string) {
  db.prepare('INSERT INTO canvas_backups (id, canvas_id, owner_id, graph) VALUES (?, ?, ?, ?)').run(newId(), r.id, ownerId, r.graph);
  db.prepare(
    'DELETE FROM canvas_backups WHERE canvas_id = ? AND owner_id = ? AND id NOT IN (SELECT id FROM canvas_backups WHERE canvas_id = ? AND owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20)',
  ).run(r.id, ownerId, r.id, ownerId);
  db.prepare("UPDATE canvases SET graph = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?").run(JSON.stringify({ nodes: next.nodes, edges: next.edges }), r.id, ownerId);
}

async function startJobReal(o: { user: User; row: WorkflowRow; question: string; vars: Record<string, string> }) {
  const { startRun } = await import('../events/runs.js');
  const { resolverFor, gpuFreerFor, trainingFor } = await import('../api/providers.js');
  const { createJob, jobLimitOf } = await import('../services/robotJobs.js');
  const { runSetup } = await import('../api/runs.js');
  const { validateGraph } = await import('../engine/graph.js');
  const { graph, providerUser } = runSetup(o.user, { ...o.row, description: o.row.description, updated_at: '' }, undefined);
  if (!graph) throw new Error('This workflow cannot be run');
  validateGraph(graph);
  const runId = startRun({
    ownerId: o.user.id,
    user: o.user,
    canvasId: o.row.id,
    graph,
    question: o.question,
    vars: o.vars,
    resolve: resolverFor(providerUser),
    freeGpu: gpuFreerFor(providerUser),
    training: trainingFor(o.user),
    source: 'Chat',
    priority: 150,
    timeLimitMin: jobLimitOf(graph),
    resumable: { userId: o.user.id, providerUserId: providerUser.id },
  });
  const jobId = createJob({ runId, ownerId: o.user.id, canvasId: o.row.id, title: `${o.row.name}: ${o.question}`.slice(0, 120) });
  return { jobId, runId };
}

async function homeCallReal(o: { method: 'GET' | 'POST'; path: string; body?: unknown; signal: AbortSignal }): Promise<unknown> {
  const { homeAssistantConnection } = await import('../services/homeassistant.js');
  const c = homeAssistantConnection();
  if (!c) throw new Error('Home Assistant is not set up (Settings → Home Assistant)');
  const res = await fetch(`${c.url}${o.path}`, {
    method: o.method,
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
    signal: AbortSignal.any([o.signal, AbortSignal.timeout(15_000)]),
  });
  if (!res.ok) throw new Error(`Home Assistant answered HTTP ${res.status}`);
  return res.json();
}
