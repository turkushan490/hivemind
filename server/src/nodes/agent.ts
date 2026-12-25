// H21: the Agent block — a character that uses tools in turns. The model answers with one JSON step at a time:
// {"tool": "...", "input": {...}} or {"answer": "..."}; HiveMind runs the tool (through the same blocks a workflow
// uses), shows the step on the run, and gives the result back, until it answers or runs out of steps or time.
import type { NodeType } from '@hivemind/shared';
import type { ChatMessage } from '../providers/types.js';
import type { NodeContext, NodeDefinition, NodeInput } from './index.js';
import { fill, NODES } from './index.js';
import { BLOCKS } from '../builder/index.js';
import { doingOf, jobGoing, jobText, modelLines } from './jobTools.js';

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
    '{"op": "list" | "models" | "blocks" | "create" | "update" | "run" | "delete", "id": "hivebot-ws-<you>-1", "name": "Cat breeds", "graph": {"nodes": [{"id": "in", "type": "input"}, {"id": "a", "type": "llm", "config": {"model": {"providerId": "...", "model": "..."}, "prompt": "... {{question}}"}}, {"id": "out", "type": "output"}], "edges": [{"source": "in", "target": "a"}, {"source": "a", "target": "out"}]}, "question": "...", "background": true} — your own workflows. models = the exact model names to use, blocks = every block type. run gives the answer, or each block that failed and why; with "background": true it is a job of its own (you get its job id at once; see the jobs tool)',
  runWorkflow: '{"canvas": "id or name", "question": "...", "title": "short name"} — start another workflow as a background job (you get its job id)',
  jobs: '{"op": "list" | "status" | "wait" | "pause" | "resume" | "cancel", "id": "job_...", "maxWait": 0} — the background jobs you started. wait = until it is done (at most maxWait seconds, 0 = as long as it takes): its answer, or the block that failed and why',
  askCharacter: '{"character": "jarvis", "question": "..."} — ask a teammate one question and get the answer',
  askTeam: '{"characters": ["jarvis", "ultron"], "question": "..."} — ask several teammates the same question at the same time; you get every answer',
  models: '{"op": "loaded" | "unload" | "freeComfy" | "list", "model": "name or all"} — what is in the memory now, unload a model (or all), give the GPU memory of ComfyUI back, or every model name',
  sayNow: '{"text": "...", "urgent": false} — tell the owner something right away (a progress line; urgent: even while something else is being said)',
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
  // H37.6: 0 = no limit (the owner can always pause or stop it, and a loop that is stuck ends by itself).
  check: (c) =>
    c.maxSteps !== undefined && !(c.maxSteps >= 0 && c.maxSteps <= 10_000)
      ? 'Agent: 0–10000 steps (0 = no limit)'
      : c.maxMinutes !== undefined && !(c.maxMinutes >= 0 && c.maxMinutes <= 20_160)
        ? 'Agent: 0–20160 minutes (0 = no limit)'
        : undefined,
  async execute(ctx) {
    const c = ctx.node.config;
    const allowed = (c.agentTools?.length ? c.agentTools : ['readMemory', 'search', 'sayNow']).filter((t): t is AgentTool => (AGENT_TOOLS as readonly string[]).includes(t));
    const maxSteps = c.maxSteps === 0 ? Infinity : Math.max(1, Math.round(c.maxSteps ?? 12));
    const minutes = c.maxMinutes ?? 20;
    // Its own clock stands still with the run's: paused, or waiting for the owner (H37.5).
    const now = () => Date.now() - (ctx.services.stoodStill?.() ?? 0);
    const deadline = minutes === 0 ? Infinity : now() + minutes * 60_000;
    const limited = Number.isFinite(maxSteps);
    /** H37.4: the step it is on, as a short line on the block and in the job. */
    const show = (n: number, tool: string, doing: string) => {
      const note = `step ${n}${limited ? `/${maxSteps}` : ''}: ${doing}`.slice(0, 200);
      if (ctx.agentStep) ctx.agentStep({ step: n, maxSteps: limited ? maxSteps : null, tool, doing: doing.slice(0, 160) }, note);
      else ctx.progress(note);
    };
    const input = ctx.inputs.map((i) => i.text).join('\n\n');
    const task = (c.prompt?.trim() ? fill(c.prompt, ctx, input) : input || ctx.question).trim();
    // R187: HiveBot's own agents (and blocks set to "everything the chat has") hand the task to the chat agent, in a HiveBot chat.
    if (ctx.services.chatAgent) {
      const done = await ctx.services.chatAgent({ ...(c.agentToolSet && { toolSet: c.agentToolSet }), task, ...(ctx.vars.character && { character: ctx.vars.character }), ...(ctx.signal && { signal: ctx.signal }), onStep: (n) => ctx.progress(n) });
      if (done !== undefined) return done;
    }
    const who = ctx.vars.character ? `You are ${ctx.vars.character}. ` : '';
    const system = [
      `${who}${c.system?.trim() ? fill(c.system, ctx, input) : 'You get a task and do it yourself with tools, one step at a time.'}`,
      'Each reply is ONLY one JSON object, nothing else (only writeFiles may add the file in one ``` code block after its JSON):',
      '  {"tool": "<name>", "input": {...}}  to use a tool (you get its result back), or',
      '  {"answer": "<text>"}  when the task is done (or cannot be done: say why).',
      'Tools:',
      ...allowed.map((t) => `- ${t}: ${TOOL_HELP[t]}`),
      `${limited ? `You have at most ${maxSteps} steps.` : 'Take the steps you need.'} Check your work (run it, open it, read it back) before you answer.`,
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
      // Without a step limit even the one-line steps pile up: only the newest ones that fit in a third of the memory.
      let room = budget / 3;
      const from = done.length - [...done].reverse().findIndex((l, k) => k > 0 && (room -= l.length) < 0);
      if (from <= done.length) done.splice(0, from, `(${from} older steps left out)`);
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
    // H37.6: the same call 6 times ends the loop: it is stuck. A new change to a file starts the count again (testing
    // after every fix is no loop).
    const calls = new Map<string, number>();
    const CHANGES = new Set(['writeFiles', 'writeMemory', 'createProject']);
    // H37.9: a tool that fails three times in a row is told to the owner (when this is a background job).
    const fails = new Map<string, number>();
    let ended = '';
    for (let n = 1; n <= maxSteps; n++) {
      if (ctx.signal?.aborted) throw new Error('Cancelled');
      // H37.5: paused by the owner: it waits here and goes on with this same step.
      await ctx.services.hold?.();
      if (ctx.signal?.aborted) throw new Error('Cancelled');
      if (now() > deadline) {
        ended = `the ${minutes} minutes were up`;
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
      // The same call three times in a row: tell the model to use what it has (H29).
      // Looking at a job again is no repeat: the job moves on.
      const looking = tool === 'jobs' && !['pause', 'resume', 'cancel'].includes(str(i.op));
      const key = `${tool} ${JSON.stringify(i)}`;
      repeats = key === lastKey && !looking ? repeats + 1 : 1;
      lastKey = key;
      const times = looking ? 0 : (calls.get(key) ?? 0) + 1;
      if (times === 1 && ((CHANGES.has(tool)) || (tool === 'workflow' && (i.op === 'create' || i.op === 'update')))) calls.clear();
      if (times) calls.set(key, times);
      if (times >= 6) {
        ended = `stuck: the same ${tool} step 6 times`;
        break;
      }
      if (repeats >= 3) {
        messages.push({ role: 'user', content: `You already did exactly this (${tool}) ${repeats - 1} times and got the same result. Do not repeat it: use what you have, try something different, or answer.` });
        show(n, tool, `the same ${tool} again, told to move on`);
        continue;
      }
      show(n, tool, doingOf(tool, i));
      let failed = '';
      try {
        if (!allowed.includes(tool)) throw new Error(`"${tool}" is not one of your tools (${allowed.join(', ')})`);
        switch (tool) {
          case 'readMemory':
            result = await asBlock(ctx, 'readMemory', { memoryPaths: Array.isArray(i.paths) ? i.paths.join('\n') : str(i.paths ?? i.path), memoryIndex: !!i.index }, '', n);
            break;
          case 'writeMemory': {
            // Only the files the block allows (e.g. the Prompt coach never touches the history it reads).
            const only = (c.agentWritePaths ?? '').split(/\r?\n|,/).map((x) => x.trim().replace(/^\/+/, '')).filter(Boolean);
            if (only.length) {
              const path = str(i.path).trim().replace(/^\/+/, '');
              if (!only.some((o) => (o.endsWith('/') ? path.startsWith(o) : path === o))) throw new Error(`You may only write: ${only.join(', ')}`);
              // Moves and deletes go by JSON in the text: not with a list of allowed files.
              if (/^\s*\{[\s\S]*"(from|to|delete)"\s*:/.test(str(i.text))) throw new Error('Moving or deleting files is not allowed here; write the whole text');
            }
            result = await asBlock(ctx, 'writeMemory', { memoryPath: str(i.path), memoryMode: i.mode === 'append' ? 'append' : 'replace', memoryBy: ctx.vars.character || 'agent' }, str(i.text), n);
            break;
          }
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
            if (i.op === 'blocks') {
              result = Object.entries(BLOCKS).map(([k, v]) => `- ${k}: ${v.length > 200 ? `${v.slice(0, 200)}…` : v}`).join('\n');
              break;
            }
            result = await asBlock(
              ctx,
              'workflow',
              {
                wfOp: str(i.op) || 'list',
                ...(i.id !== undefined && { canvas: str(i.id) }),
                ...(i.question !== undefined && { prompt: str(i.question) }),
                ...(i.background === true && { background: true }),
                ...(i.maxWait !== undefined && { maxWait: Math.max(0, Number(i.maxWait) || 0) }),
              },
              i.graph ? JSON.stringify({ graph: i.graph, ...(i.name !== undefined && { name: str(i.name) }) }) : '',
              n,
            );
            if (i.op === 'run') failed = /gave no answer \([a-z]+\)\./.exec(result) ? result : '';
            break;
          case 'runWorkflow':
            result = await asBlock(ctx, 'runWorkflow', { canvas: str(i.canvas), prompt: str(i.question), ...(i.title !== undefined && { jobTitle: str(i.title) }) }, '', n);
            break;
          case 'jobs': {
            const svc = ctx.services.jobs;
            if (!svc) throw new Error('Jobs are not available here');
            const op = str(i.op) || 'list';
            const id = str(i.id).trim();
            const none = `You started no job ${id}`;
            if (op === 'list') {
              result = (await svc.list()).map(jobText).join('\n') || 'You have not started any jobs.';
            } else if (!id) {
              throw new Error(`jobs ${op} needs "id" (the job id you got when you started it, or from list)`);
            } else if (op === 'status') {
              const j = await svc.status(id);
              result = j ? jobText(j) : none;
            } else if (op === 'wait') {
              const max = Math.max(0, Number(i.maxWait) || 0);
              const until = Math.min(max ? Date.now() + max * 1000 : Infinity, minutes ? Date.now() + deadline - now() : Infinity);
              let j = await svc.wait(id, 0);
              // In rounds of a minute, so the step says how far that job is.
              while (j && jobGoing(j.status) && Date.now() < until && !ctx.signal?.aborted) {
                const p = j.progress;
                show(n, 'jobs', `waiting for "${j.title ?? id}"${p.total ? ` (${p.done}/${p.total} blocks)` : ''}${p.agent ? `: ${p.agent.doing}` : ''}`);
                j = await svc.wait(id, Math.min(60, (until - Date.now()) / 1000), ctx.signal);
              }
              if (ctx.signal?.aborted) throw new Error('Cancelled');
              result = j ? jobText(j) : none;
              if (j?.status === 'failed') failed = `"${j.title ?? id}": ${j.error ?? 'failed'}`;
            } else if (op === 'pause' || op === 'resume' || op === 'cancel') {
              const ok = await svc[op](id, i.children !== false);
              result = ok ? `${{ pause: 'Paused', resume: 'Going on with', cancel: 'Cancelled' }[op]} ${id}` : `Could not ${op} ${id}: you did not start it, or it is not ${op === 'resume' ? 'paused' : 'running'}`;
            } else {
              throw new Error(`jobs: unknown op "${op}" (list, status, wait, pause, resume, cancel)`);
            }
            break;
          }
          case 'askTeam': {
            const ask = ctx.services.askCanvas;
            if (!ask) throw new Error('Asking the team is not available here');
            const me = (ctx.vars.character ?? '').toLowerCase();
            const mates = [...new Set((Array.isArray(i.characters) ? i.characters : []).map((x) => str(x).trim().toLowerCase()))].filter((m) => m && m !== me).slice(0, 8);
            if (!mates.length) throw new Error('askTeam needs "characters": the teammates to ask (not yourself)');
            // H37.7: at the same time, each in a run of its own with its own name, so each one answers as itself.
            const answers = await Promise.all(
              mates.map((m) =>
                ask({ canvas: c.agentAskCanvas?.trim() || 'hivebot', question: str(i.question), vars: { ...ctx.vars, character: m, from: ctx.vars.character ?? 'agent' }, signal: ctx.signal }).catch((e) => `(no answer: ${(e as Error).message})`),
              ),
            );
            if (ctx.signal?.aborted) throw new Error('Cancelled');
            result = mates.map((m, k) => `## ${m}\n${answers[k]}`).join('\n\n');
            break;
          }
          case 'models': {
            const svc = ctx.services.models;
            if (!svc) throw new Error('The models tool is not available here');
            const op = str(i.op) || 'loaded';
            if (op === 'loaded') {
              const gb = (b?: number) => (b === undefined ? '?' : `${(b / 1e9).toFixed(1)} GB`);
              result =
                (await svc.loaded()).map((s) => `${s.server}: ${s.models.map((m) => `${m.model} (${gb(m.sizeBytes)}, ${m.vramBytes ? `${gb(m.vramBytes)} on the GPU` : 'not on the GPU'})`).join(', ') || 'nothing loaded'}`).join('\n') ||
                'There are no local AI servers.';
            } else if (op === 'unload') {
              const name = str(i.model).trim();
              if (!name) throw new Error('models unload needs "model" (a name, or "all")');
              const r = await svc.unload(name);
              result = `${r.unloaded.length ? `Unloaded: ${r.unloaded.join(', ')}` : 'Nothing unloaded'}${r.failed.length ? `\nNot unloaded: ${r.failed.map((f) => `${f.model} (${f.error})`).join(', ')}` : ''}`;
            } else if (op === 'freeComfy') {
              result = await svc.freeComfy();
            } else if (op === 'list') {
              result = modelLines(await svc.list());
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
            ctx.say?.(str(i.text), { urgent: i.urgent === true });
            result = 'Said.';
            break;
          case 'pause': {
            if (!ctx.services.pause) throw new Error('Asking the owner is not available here');
            const r = await ctx.services.pause.wait({ nodeId: ctx.node.id, title: `${ctx.vars.character ?? 'Agent'} asks`, message: str(i.question), input: log.join('\n').slice(-20_000), anyAnswer: true }, ctx.signal);
            if (r.action === 'stop') throw new Error('Stopped');
            // Only a clear yes counts for paying, ordering, sending or pushing; other text is just an answer (H37.9).
            approved = r.action !== 'reject' && r.approved !== false;
            result = r.approved === false ? `The owner answered (this is not a yes to paying, ordering, sending or pushing): ${r.text ?? ''}` : r.action === 'reject' ? `The owner said no${r.comment ? `: ${r.comment}` : ''}` : `The owner said yes${r.text ? `: ${r.text}` : ''}${r.comment ? ` (${r.comment})` : ''}`;
            break;
          }
          default:
            throw new Error(`Unknown tool "${tool}"`);
        }
      } catch (e) {
        if ((e as Error).message === 'Cancelled' || (e as Error).message === 'Stopped') throw e;
        failed = (e as Error).message;
        result = `ERROR: ${failed}`;
        // A project that isn't found: show the ones that exist, so "doc counter" (misheard) finds "Dog Clicker" instead of
        // a new project being made (HiveBot, 2026-11-19).
        if (/Project ".*" not found/.test(result) && ctx.services.projects?.list) {
          const names = ctx.services.projects.list().slice(0, 15).map((p) => p.name);
          if (names.length) result += `\nExisting projects (newest first): ${names.join(', ')}. If the owner means one of these (speech to text mishears names), use that one; only make a new project when he asked for a new one.`;
        }
      }
      const inARow = failed ? (fails.get(tool) ?? 0) + 1 : 0;
      fails.set(tool, inARow);
      if (inARow === 3) ctx.services.failedThree?.(`${doingOf(tool, i)} failed three times: ${failed.replace(/\s+/g, ' ').slice(0, 300)}`);
      const short = result.length > 12_000 ? `${result.slice(0, 12_000)}\n…(cut)` : result;
      log.push(`${n}. ${tool} ${str(i).slice(0, 200)} → ${result.replace(/\s+/g, ' ').slice(0, 200)}`);
      messages.push({ role: 'user', content: `Result of ${tool}:\n${short}\n\nNext step (one JSON object).` });
    }
    // Out of steps or time, or stuck: ask for the best answer it has.
    ended ||= `after ${maxSteps} steps`;
    log.push(`(stopped: ${ended})`);
    messages.push({ role: 'user', content: 'Stop here, no more tools. Reply now with {"answer": "..."}: what you did and what is left.' });
    const last = parseStep(await ctx.callModel(messages));
    ctx.progress(`stopped: ${ended}`);
    const answer = last && 'answer' in last ? last.answer : `Stopped (${ended}) without a final answer.`;
    return c.agentLog ? `${answer}\n\n---\nSteps:\n${log.join('\n')}` : answer;
  },
};
