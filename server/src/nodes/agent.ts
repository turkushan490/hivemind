// H21: the Agent block — a character that uses tools in turns. The model answers with one JSON step at a time:
// {"tool": "...", "input": {...}} or {"answer": "..."}; HiveMind runs the tool (through the same blocks a workflow
// uses), shows the step on the run, and gives the result back, until it answers or runs out of steps or time.
import type { AgentStep, NodeType } from '@hivemind/shared';
import { BLOCKS } from '../builder/index.js';
import type { ChatMessage } from '../providers/types.js';
import type { JobInfo, NodeContext, NodeDefinition, NodeInput } from './index.js';
import { fill, NODES } from './index.js';

export const AGENT_TOOLS = ['readMemory', 'writeMemory', 'search', 'listProjects', 'createProject', 'readProject', 'writeFiles', 'shell', 'browser', 'workflow', 'runWorkflow', 'jobs', 'askCharacter', 'askTeam', 'models', 'sayNow', 'pause'] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

/** How each tool is called: what goes in "input", for the model. */
const TOOL_HELP: Record<AgentTool, string> = {
  readMemory: '{"paths": ["topics/food.md"], "index": true} — read memory files (index: also the list of all files)',
  writeMemory: '{"path": "topics/food.md", "text": "...", "mode": "replace" | "append"} — write a memory file',
  search: '{"query": "...", "read": 2} — search the web (DuckDuckGo); read = also read the best 1-3 pages',
  listProjects: '{} — the existing projects (name, last change), newest first: use it to find the one the owner means',
  createProject: '{"name": "JB Clicker"} — make a new project with that name (an existing one with the same name is returned); then write its files with writeFiles',
  readProject: '{"project": "name or id", "globs": "*.html, *.js"} — read a project\'s files',
  writeFiles: '{"project": "name or id", "path": "index.html"} followed by the whole file in a ``` code block after the JSON (one file per step) — or {"project", "files": [{"path", "content"}]} for small files',
  shell: '{"commands": "...", "project": "name (optional)", "shell": "bash" | "pwsh"} — run commands in a sandbox (go, dotnet, node, python, wine)',
  browser: '{"steps": "goto /index.html\\nclick Shop\\neval document.querySelector(\'#score\').textContent\\ntext #score\\nscreenshot\\nconsole", "project": "name (optional)"} or {"test": true, "project": "name"} — a headless browser. "eval <js>" returns a value; "text <selector>" returns one element\'s text.',
  workflow:
    '{"op": "list" | "models" | "create" | "update" | "run" | "delete", "id": "hivebot-ws-<you>-1", "name": "Cat breeds", "graph": {"nodes": [...], "edges": [...]}, "question": "...", "background": true, "ttlDays": 7} — your own workflows. "models" lists the exact model names you may use. "run" waits for the answer (or every failed block and its error); with "background": true it starts as a job of its own and returns its job id at once (then use jobs wait).',
  runWorkflow: '{"canvas": "id or name", "question": "...", "title": "short name"} — start another workflow as a background job (returns its job id)',
  jobs: '{"op": "list" | "status" | "wait" | "pause" | "resume" | "cancel", "id": "job_…", "children": true, "maxWait": 0} — the jobs you started: wait = until it is done (maxWait seconds, 0 = as long as it takes), its answer or the failed block and its error',
  askCharacter: '{"character": "jarvis", "question": "..."} — ask a teammate one question and get the answer',
  askTeam: '{"characters": ["jev", "jarvis", "ultron", "ghost"], "question": "..."} — ask several teammates the same question at the same time; you get all their answers',
  models: '{"op": "loaded" | "unload" | "freeComfy" | "list", "model": "name or all"} — what is in RAM/GPU now, unload a model (or all), give ComfyUI\'s GPU memory back, or every model name',
  sayNow: '{"text": "...", "urgent": true} — tell the owner something right away (urgent: even while the robot is talking)',
  pause: '{"question": "..."} — ask the owner and wait (do this before paying, ordering, sending or pushing to GitHub)',
};

/** The model's step: a tool call or the answer. */
/** The first complete JSON object in a text (strings and escapes respected), or undefined. */
export function firstJsonObject(t: string): { json: string; end: number } | undefined {
  for (let start = t.indexOf('{'); start >= 0; start = t.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') {
        // A model that forgot the last "}" of a step: a new step starts at depth 1 ("}{\"tool\"").
        if (depth === 1 && i > start && /^\{\s*"(tool|answer)"/.test(t.slice(i, i + 12))) {
          const json = `${t.slice(start, i)}}`;
          try {
            JSON.parse(json);
            return { json, end: i };
          } catch {
            break;
          }
        }
        depth++;
      } else if (c === '}' && --depth === 0) {
        const json = t.slice(start, i + 1);
        try {
          JSON.parse(json);
          return { json, end: i + 1 };
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}

/**
 * The model's step: a tool call or the answer. A file may come as a code block after the JSON (big HTML with CSS
 * braces breaks inside JSON): {"tool": "writeFiles", "input": {"project": "x", "path": "index.html"}} then ```html…```.
 */
export function parseStep(reply: string): { tool: string; input: Record<string, unknown> } | { answer: string } | undefined {
  const t = reply.trim();
  const fencedJson = /```json[^\n]*\n([\s\S]*?)```/.exec(t)?.[1];
  const found = fencedJson ? { json: fencedJson, end: t.indexOf(fencedJson) + fencedJson.length } : firstJsonObject(t);
  if (!found) return undefined;
  let j: { tool?: unknown; input?: unknown; answer?: unknown };
  try {
    j = JSON.parse(found.json);
  } catch {
    return undefined;
  }
  if (typeof j.answer === 'string') return { answer: j.answer };
  if (typeof j.tool !== 'string') return undefined;
  const input = j.input && typeof j.input === 'object' ? { ...(j.input as Record<string, unknown>) } : {};
  // A code block after the JSON is the file's content (writeFiles with "path" and no "files").
  const after = t.slice(found.end);
  const block = /```[\w+#.-]*[^\n]*\n([\s\S]*?)\n```/.exec(after)?.[1];
  if (block !== undefined && j.tool === 'writeFiles' && !Array.isArray(input.files)) {
    input.files = [{ path: typeof input.path === 'string' && input.path ? input.path : 'index.html', content: block }];
  }
  // {"path", "content"} without "files": one file.
  if (j.tool === 'writeFiles' && !Array.isArray(input.files) && typeof input.content === 'string') {
    input.files = [{ path: typeof input.path === 'string' && input.path ? input.path : 'index.html', content: input.content }];
  }
  return { tool: j.tool, input };
}

/** H37.2: how a workflow graph is written, and every block type (for the workflow tool). */
const graphHelp = () => [
  'How a workflow graph is written: {"nodes": [{"id": "in", "type": "input"}, {"id": "a", "type": "llm", "label": "Writes the list", "config": {"model": {"providerId": "...", "model": "..."}, "prompt": "... {{question}} ..."}}, {"id": "out", "type": "output"}], "edges": [{"source": "in", "target": "a"}, {"source": "a", "target": "out"}]}',
  'Use only model names from {"op": "models"} (exactly as listed). Block types and their config:',
  ...Object.entries(BLOCKS).map(([k, v]) => `  ${k}: ${v.length > 240 ? `${v.slice(0, 240)}…` : v}`),
].join('\n');

/** H37.4: a short readable line for what a step does ("testing the site in the browser"). */
export function doingOf(tool: string, i: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, 80);
  switch (tool) {
    case 'readMemory':
      return `reading memory ${s(i.paths ?? i.path)}`.trim();
    case 'writeMemory':
      return `writing memory ${s(i.path)}`;
    case 'search':
      return `searching the web for "${s(i.query)}"`;
    case 'listProjects':
      return 'looking at the projects';
    case 'createProject':
      return `making the project ${s(i.name)}`;
    case 'readProject':
      return `reading the project ${s(i.project)}`;
    case 'writeFiles':
      return `writing ${Array.isArray(i.files) ? i.files.map((f) => (f as { path?: string }).path).filter(Boolean).join(', ').slice(0, 80) || 'files' : 'files'}${i.project ? ` in ${s(i.project)}` : ''}`;
    case 'shell':
      return `running commands${i.project ? ` in ${s(i.project)}` : ''}`;
    case 'browser':
      return i.test ? `testing ${s(i.project) || 'the site'} in the browser` : 'using the browser';
    case 'workflow':
      return `${{ list: 'listing my workflows', models: 'looking up the model names', create: 'making the workflow', update: 'fixing the workflow', run: i.background ? 'starting the workflow' : 'running the workflow', delete: 'deleting the workflow' }[s(i.op) || 'list'] ?? `workflow ${s(i.op)}`}${i.name ? ` "${s(i.name)}"` : i.id ? ` ${s(i.id)}` : ''}`;
    case 'runWorkflow':
      return `starting ${s(i.title) || s(i.canvas)}`;
    case 'jobs':
      return `${s(i.op) || 'list'} job${i.id ? ` ${s(i.id)}` : 's'}`;
    case 'askCharacter':
      return `asking ${s(i.character)}`;
    case 'askTeam':
      return `asking the team (${(Array.isArray(i.characters) ? i.characters : TEAM).join(', ')})`;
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

/** askTeam without characters: the four (Vision asks them to review his workflow). */
const TEAM = ['jev', 'jarvis', 'ultron', 'ghost'];

/** A job for the agent: status, progress, answer or the failed block and its error. */
export function jobText(j: JobInfo): string {
  const p = j.progress;
  const lines = [`${j.jobId} "${j.title ?? ''}": ${j.status}${p.total ? ` (${p.done}/${p.total} blocks${p.now ? `, now: ${p.now}` : ''})` : ''}`];
  if (p.agent) lines.push(`  step ${p.agent.step}${p.agent.maxSteps ? `/${p.agent.maxSteps}` : ''}: ${p.agent.doing}`);
  if (p.waiting) lines.push(`  waiting for ${p.waiting === 'gpu' ? 'the GPU' : 'the owner'}`);
  if (j.children?.length) lines.push(`  started: ${j.children.join(', ')}`);
  if (j.error) lines.push(`  FAILED at "${j.failedLabel ?? '?'}": ${j.error}`);
  if (j.answer !== undefined) lines.push(`  answer:\n${j.answer.length > 8000 ? `${j.answer.slice(0, 8000)}\n…(cut)` : j.answer}`);
  return lines.join('\n');
}

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

/** Runs one block as a tool: the agent's run context, with this block's config and the text as its input. */
async function asBlock(ctx: NodeContext, type: NodeType, config: Record<string, unknown>, text: string, n: number, fromType: NodeType = 'llm'): Promise<string> {
  const def = NODES[type];
  // fromType 'pause': the owner approved in this run (the Browser block then may press pay/order buttons).
  const input: NodeInput[] = text || fromType === 'pause' ? [{ nodeId: `${ctx.node.id}~in`, type: fromType, label: 'agent', text }] : [];
  const sub: NodeContext = {
    ...ctx,
    node: { ...ctx.node, id: `${ctx.node.id}~${n}`, type, config: { ...config } as NodeContext['node']['config'] },
    inputs: input,
    outgoing: [],
    choose: () => {},
    progress: (note) => ctx.progress(`step ${n} · ${type}: ${note}`.slice(0, 200)),
  };
  return def.execute(sub);
}

export const AGENT_NODE: NodeDefinition = {
  usesModel: true,
  // H37.6: 0 steps / 0 minutes = no limit (the owner can always pause or stop it).
  check: (c) =>
    c.maxSteps !== undefined && (c.maxSteps < 0 || c.maxSteps > 10_000)
      ? 'Agent: 0–10000 steps (0 = no limit)'
      : c.maxMinutes !== undefined && (c.maxMinutes < 0 || c.maxMinutes > 100_000)
        ? 'Agent: 0–100000 minutes (0 = no limit)'
        : undefined,
  async execute(ctx) {
    const c = ctx.node.config;
    const allowed = (c.agentTools?.length ? c.agentTools : ['readMemory', 'search', 'sayNow']).filter((t): t is AgentTool => (AGENT_TOOLS as readonly string[]).includes(t));
    const maxSteps = c.maxSteps === 0 ? Infinity : Math.max(1, c.maxSteps ?? 12);
    const minutes = c.maxMinutes ?? 20;
    const deadline = minutes === 0 ? Infinity : Date.now() + Math.max(1, minutes) * 60_000;
    const stepOf = (n: number, tool: string, doing: string): AgentStep => ({ step: n, maxSteps: Number.isFinite(maxSteps) ? maxSteps : null, tool, doing });
    const show = (n: number, tool: string, doing: string, note?: string) => {
      const line = note ?? `step ${n}${Number.isFinite(maxSteps) ? `/${maxSteps}` : ''}: ${doing}`;
      if (ctx.agentStep) ctx.agentStep(stepOf(n, tool, doing), line.slice(0, 200));
      else ctx.progress(line.slice(0, 200));
    };
    const input = ctx.inputs.map((i) => i.text).join('\n\n');
    const task = (c.prompt?.trim() ? fill(c.prompt, ctx, input) : input || ctx.question).trim();
    const who = ctx.vars.character ? `You are ${ctx.vars.character}. ` : '';
    const system = [
      `${who}${c.system?.trim() ? fill(c.system, ctx, input) : 'You get a task and do it yourself with tools, one step at a time.'}`,
      'Each reply is ONLY one JSON object, nothing else (only writeFiles may add the file in one ``` code block after its JSON):',
      '  {"tool": "<name>", "input": {...}}  to use a tool (you get its result back), or',
      '  {"answer": "<text>"}  when the task is done (or cannot be done: say why).',
      'Tools:',
      ...allowed.map((t) => `- ${t}: ${TOOL_HELP[t]}`),
      ...(allowed.includes('workflow') ? [graphHelp()] : []),
      Number.isFinite(maxSteps) ? `You have at most ${maxSteps} steps. Check your work (run it, open it, read it back) before you answer.` : 'Take as many steps as you need. Check your work (run it, open it, read it back) before you answer.',
      'Never say something is done unless a tool result said so: a failed or missing writeFiles means the site is NOT ready.',
      'Never pay, order, send messages or push to GitHub without a pause step the owner approved, unless the task says so.',
    ].join('\n');
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: task },
    ];
    let approved = false;
    const log: string[] = [];
    // Context: every step adds the model's reply (whole files for writeFiles) and the tool's result. On a big project that
    // is more than the model's context, and the model then loses the start: the owner's task and these rules (HiveBot,
    // 2026-11-19: "it fails to listen to me"). So when the conversation nears ~70% of the context, the older steps are
    // replaced by one short line each (the log); the task, the rules and the last steps stay whole. Files and memory are
    // saved, so the agent can read them again.
    const budget = Math.floor((c.numCtx ?? 32_768) * 3 * 0.7); // ~3 characters per token
    const size = () => messages.reduce((a, m) => a + String(m.content ?? '').length, 0);
    const compact = () => {
      if (size() <= budget || messages.length <= 6) return;
      const head = messages.slice(0, 2);
      const tail = messages.slice(-4);
      const done = log.slice(0, Math.max(0, log.length - 2));
      messages.splice(0, messages.length, ...head, {
        role: 'user',
        content: `Earlier steps, shortened to fit your memory (what you wrote is saved: read files or memory again when you need the details):\n${done.join('\n')}`,
      }, ...tail);
      // still too big (huge files in the last steps): cut the long ones
      for (const m of messages.slice(3)) if (size() > budget && String(m.content).length > 6000) m.content = `${String(m.content).slice(0, 6000)}\n…(cut to fit)`;
      ctx.progress(`memory compressed: ${done.length} earlier steps shortened`);
    };
    let lastKey = '';
    let repeats = 0;
    // H37.6: with no step limit, the same call 6 times (anywhere) ends the loop: it is stuck.
    const calls = new Map<string, number>();
    for (let n = 1; n <= maxSteps; n++) {
      if (ctx.signal?.aborted) throw new Error('Cancelled');
      // H37.5: paused by the owner: wait here, then go on at this same step.
      if (ctx.services.hold) {
        await ctx.services.hold(ctx.signal);
        if (ctx.signal?.aborted) throw new Error('Cancelled');
      }
      if (Date.now() > deadline) {
        log.push(`(stopped: the ${c.maxMinutes ?? 20} minutes were up)`);
        break;
      }
      compact();
      const reply = await ctx.callModel(messages);
      const step = parseStep(reply);
      messages.push({ role: 'assistant', content: reply });
      if (!step) {
        messages.push({ role: 'user', content: 'That was not one JSON object. Reply with {"tool": ..., "input": {...}} or {"answer": "..."} only.' });
        ctx.progress(`step ${n}: not JSON, asked again`);
        continue;
      }
      if ('answer' in step) {
        ctx.progress(`done after ${n - 1} tool step${n === 2 ? '' : 's'}`);
        return c.agentLog ? `${step.answer}\n\n---\nSteps:\n${log.join('\n')}` : step.answer;
      }
      const tool = step.tool as AgentTool;
      const i = step.input;
      let result: string;
      // The same call three times in a row: tell the model to use what it has (H29). Waiting on or looking at a job
      // again is not a repeat: the job moves on.
      const key = `${tool} ${JSON.stringify(i)}`;
      const looking = tool === 'jobs' && ['wait', 'status', 'list', undefined, ''].includes(i.op as string | undefined);
      repeats = key === lastKey && !looking ? repeats + 1 : 1;
      lastKey = key;
      if (!looking) calls.set(key, (calls.get(key) ?? 0) + 1);
      if ((calls.get(key) ?? 0) >= 6) {
        log.push(`(stopped: the same ${tool} call 6 times)`);
        show(n, tool, 'stuck: the same step 6 times, stopping', `step ${n}: the same ${tool} 6 times, stopped`);
        break;
      }
      if (repeats >= 3) {
        messages.push({ role: 'user', content: `You already did exactly this (${tool}) ${repeats - 1} times and got the same result. Do not repeat it: use what you have, try something different, or answer.` });
        show(n, tool, `the same ${tool} again, told to move on`);
        continue;
      }
      show(n, tool, doingOf(tool, i));
      try {
        if (!allowed.includes(tool)) throw new Error(`"${tool}" is not one of your tools (${allowed.join(', ')})`);
        switch (tool) {
          case 'readMemory':
            result = await asBlock(ctx, 'readMemory', { memoryPaths: Array.isArray(i.paths) ? i.paths.join('\n') : str(i.paths ?? i.path), memoryIndex: !!i.index }, '', n);
            break;
          case 'writeMemory':
            result = await asBlock(ctx, 'writeMemory', { memoryPath: str(i.path), memoryMode: i.mode === 'append' ? 'append' : 'replace', memoryBy: ctx.vars.character || 'agent' }, str(i.text), n);
            break;
          case 'search':
            // The web, not Wikipedia (H29): DuckDuckGo unless the model names a source; optionally read the best pages.
            result = await asBlock(ctx, 'search', { source: typeof i.source === 'string' && i.source ? i.source : 'duckduckgo', ...(i.read !== undefined && { readPages: Math.max(0, Math.min(3, Number(i.read) || 0)) }) }, str(i.query), n);
            break;
          case 'listProjects': {
            const svc = ctx.services.projects;
            if (!svc?.list) throw new Error('Listing projects is not available here');
            const ps = svc.list();
            result = ps.length ? ps.map((p) => `- ${p.name} (changed ${p.updated})`).join('\n') : '(no projects yet)';
            break;
          }
          case 'createProject': {
            // H27 (owner, 2026-11-19: a project is made the moment he asks, no confirm)
            const svc = ctx.services.projects;
            if (!svc?.create) throw new Error('Making projects is not available here');
            const name = str(i.name).trim();
            if (!name) throw new Error('createProject needs "name"');
            const p = svc.create(name);
            result = p.existed
              ? `A project "${p.name}" already exists (id ${p.id}): use it.`
              : `Made the new project "${p.name}" (id ${p.id}). Write its files with writeFiles {"project": "${p.name}", ...}.`;
            break;
          }
          case 'readProject':
            result = await asBlock(ctx, 'readProject', { project: str(i.project), ...(i.globs !== undefined && { globs: str(i.globs) }) }, '', n);
            break;
          case 'writeFiles': {
            result = await asBlock(ctx, 'writeFiles', { project: str(i.project) }, JSON.stringify({ files: Array.isArray(i.files) ? i.files : [] }), n);
            break;
          }
          case 'shell':
            result = await asBlock(ctx, 'shell', { commands: str(i.commands), ...(i.project !== undefined && { project: str(i.project) }), shellKind: i.shell === 'pwsh' ? 'pwsh' : 'bash' }, '', n);
            break;
          case 'browser':
            result = await asBlock(
              ctx,
              'browser',
              { commands: str(i.steps), browserTest: !!i.test, internet: !!c.agentInternet, ...(i.project !== undefined && { project: str(i.project) }) },
              '',
              n,
              approved ? 'pause' : 'llm',
            );
            break;
          case 'workflow':
            result = await asBlock(
              ctx,
              'workflow',
              {
                wfOp: str(i.op) || 'list',
                ...(i.id !== undefined && { canvas: str(i.id) }),
                ...(i.question !== undefined && { prompt: str(i.question) }),
                ...(i.background !== undefined && { background: !!i.background }),
                ...(i.maxWait !== undefined && { maxWait: Math.max(0, Number(i.maxWait) || 0) }),
                ...(i.ttlDays !== undefined && { ttlDays: Number(i.ttlDays) || undefined }),
              },
              i.graph ? JSON.stringify({ graph: i.graph, ...(i.name !== undefined && { name: str(i.name) }) }) : '',
              n,
            );
            break;
          case 'runWorkflow':
            result = await asBlock(ctx, 'runWorkflow', { canvas: str(i.canvas), prompt: str(i.question), ...(i.title !== undefined && { jobTitle: str(i.title) }) }, '', n);
            break;
          case 'jobs': {
            const svc = ctx.services.jobs;
            if (!svc) throw new Error('Jobs are not available here');
            const op = str(i.op) || 'list';
            const jid = str(i.id).trim();
            const children = i.children !== false;
            if (op === 'list') {
              const all = await svc.list();
              result = all.length ? all.map(jobText).join('\n') : 'You have not started any jobs.';
            } else if (!jid) {
              throw new Error(`jobs ${op} needs "id" (a job id from list, or from what you started)`);
            } else if (op === 'status') {
              const j = await svc.status(jid);
              result = j ? jobText(j) : `There is no job ${jid} of yours`;
            } else if (op === 'wait') {
              // In rounds of a minute, so "how far?" shows what it waits for.
              const max = Math.max(0, Number(i.maxWait) || 0);
              const until = max ? Date.now() + max * 1000 : Infinity;
              let j = await svc.status(jid);
              while (j && ['running', 'queued', 'paused'].includes(j.status) && Date.now() < until && !ctx.signal?.aborted) {
                show(n, 'jobs', `waiting for "${j.title ?? jid}"${j.progress.total ? ` (${j.progress.done}/${j.progress.total} blocks)` : ''}${j.progress.agent ? ` (step ${j.progress.agent.step}: ${j.progress.agent.doing})` : ''}`);
                await ctx.services.hold?.(ctx.signal);
                j = await svc.wait(jid, Math.max(1, Math.min(60, (until - Date.now()) / 1000)), ctx.signal);
              }
              if (ctx.signal?.aborted) throw new Error('Cancelled');
              result = j ? jobText(j) : `There is no job ${jid} of yours`;
            } else if (op === 'pause' || op === 'resume' || op === 'cancel') {
              const ok = await svc[op](jid, children);
              result = ok ? `${op === 'pause' ? 'Paused' : op === 'resume' ? 'Going on with' : 'Cancelled'} ${jid}${children ? ' and the jobs it started' : ''}` : `Could not ${op} ${jid} (not yours, or not running)`;
            } else {
              throw new Error(`jobs: unknown op "${op}" (list, status, wait, pause, resume, cancel)`);
            }
            break;
          }
          case 'askTeam': {
            if (!ctx.services.askCanvas) throw new Error('Asking the team is not available here');
            const me = (ctx.vars.character ?? '').toLowerCase();
            const mates = (Array.isArray(i.characters) && i.characters.length ? i.characters.map((x) => str(x).trim().toLowerCase()) : TEAM).filter((m) => m && m !== me);
            if (!mates.length) throw new Error('askTeam needs "characters"');
            const question = str(i.question);
            // At the same time (H37.7): each one answers through the front desk as itself.
            const answers = await Promise.allSettled(
              mates.map((m) => ctx.services.askCanvas!({ canvas: c.agentAskCanvas?.trim() || 'hivebot', question, vars: { ...ctx.vars, character: m, from: ctx.vars.character ?? 'agent' }, signal: ctx.signal })),
            );
            if (ctx.signal?.aborted) throw new Error('Cancelled');
            result = mates.map((m, k) => `## ${m}\n${answers[k].status === 'fulfilled' ? (answers[k] as PromiseFulfilledResult<string>).value : `(no answer: ${((answers[k] as PromiseRejectedResult).reason as Error).message})`}`).join('\n\n');
            break;
          }
          case 'models': {
            const svc = ctx.services.models;
            if (!svc) throw new Error('Models are not available here');
            const op = str(i.op) || 'loaded';
            if (op === 'loaded') {
              const all = await svc.loaded();
              const gb = (b?: number) => (b ? `${(b / 1e9).toFixed(1)} GB` : '?');
              result = all.map((s) => `${s.server}: ${s.models.length ? s.models.map((m) => `${m.model} (${gb(m.sizeBytes)}, ${m.vramBytes ? `${gb(m.vramBytes)} on the GPU` : 'RAM'})`).join(', ') : 'nothing loaded'}`).join('\n') || 'No local AI servers.';
            } else if (op === 'unload') {
              const r = await svc.unload(str(i.model).trim() || 'all');
              result = `${r.unloaded.length ? `Unloaded: ${r.unloaded.join(', ')}` : 'Nothing unloaded'}${r.failed.length ? `\nNot unloaded: ${r.failed.map((f) => `${f.model} (${f.error})`).join(', ')}` : ''}`;
            } else if (op === 'freeComfy') {
              result = await svc.freeComfy();
            } else if (op === 'list') {
              const all = await svc.list();
              result = all.map((m) => `- {"providerId": "${m.providerId}", "model": "${m.model}"}${m.local ? ' (local)' : ''}`).join('\n') || 'No models.';
            } else {
              throw new Error(`models: unknown op "${op}" (loaded, unload, freeComfy, list)`);
            }
            break;
          }
          case 'askCharacter': {
            if (!ctx.services.askCanvas) throw new Error('Asking a teammate is not available here');
            const mate = str(i.character).trim().toLowerCase();
            if (!mate) throw new Error('askCharacter needs "character"');
            result = await ctx.services.askCanvas({ canvas: c.agentAskCanvas?.trim() || 'hivebot', question: str(i.question), vars: { ...ctx.vars, character: mate, from: ctx.vars.character ?? 'agent' }, signal: ctx.signal });
            break;
          }
          case 'sayNow':
            ctx.say?.(str(i.text), { urgent: !!i.urgent });
            result = 'Said.';
            break;
          case 'pause': {
            if (!ctx.services.pause) throw new Error('Asking the owner is not available here');
            const r = await ctx.services.pause.wait({ nodeId: ctx.node.id, title: `${ctx.vars.character ?? 'Agent'} asks`, message: str(i.question), input: log.join('\n').slice(-20_000) }, ctx.signal);
            if (r.action === 'stop') throw new Error('Stopped');
            approved = r.action !== 'reject';
            result = r.action === 'reject' ? `The owner said no${r.comment ? `: ${r.comment}` : ''}` : `The owner said yes${r.text ? `: ${r.text}` : ''}${r.comment ? ` (${r.comment})` : ''}`;
            break;
          }
          default:
            throw new Error(`Unknown tool "${tool}"`);
        }
      } catch (e) {
        if ((e as Error).message === 'Cancelled' || (e as Error).message === 'Stopped') throw e;
        result = `ERROR: ${(e as Error).message}`;
        // A project that isn't found: show the ones that exist, so "doc counter" (misheard) finds "Dog Clicker" instead of
        // a new project being made (HiveBot, 2026-11-19).
        if (/Project ".*" not found/.test(result) && ctx.services.projects?.list) {
          const names = ctx.services.projects.list().slice(0, 15).map((p) => p.name);
          if (names.length) result += `\nExisting projects (newest first): ${names.join(', ')}. If the owner means one of these (speech to text mishears names), use that one; only make a new project when he asked for a new one.`;
        }
      }
      const short = result.length > 12_000 ? `${result.slice(0, 12_000)}\n…(cut)` : result;
      log.push(`${n}. ${tool} ${str(i).slice(0, 200)} → ${result.replace(/\s+/g, ' ').slice(0, 200)}`);
      messages.push({ role: 'user', content: `Result of ${tool}:\n${short}\n\nNext step (one JSON object).` });
    }
    // Out of steps: ask for the best answer it has.
    messages.push({ role: 'user', content: 'Stop here. Reply now with {"answer": "..."}: what you did and what is left.' });
    const last = parseStep(await ctx.callModel(messages));
    const steps = Number.isFinite(maxSteps) ? `${maxSteps} steps` : 'it got stuck';
    ctx.progress(`stopped: ${steps}`);
    const answer = last && 'answer' in last ? last.answer : `Stopped (${steps}) without a final answer.`;
    return c.agentLog ? `${answer}\n\n---\nSteps:\n${log.join('\n')}` : answer;
  },
};
