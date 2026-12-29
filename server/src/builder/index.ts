import { DECISION_TYPES, HTTP_METHODS, NODE_TYPES, SEARCH_SOURCES, type CanvasGraph, type DecideQuestion, type CanvasNode, type ModelInfo, type ModelRef, type NodeConfig, type NodeType } from '@hivemind/shared';
import { validateGraph } from '../engine/graph.js';
import { NODES } from '../nodes/index.js';

/**
 * The Builder: a model turns "I want X" into a canvas. It gets a compact description of every block,
 * the models that really exist, and the current canvas; it answers with a small JSON shape that is
 * checked, repaired and laid out here, so small local models can do it too.
 */

/** The shape the model writes: short ids, edges as pairs, models as "provider|model" strings. */
export interface BuilderCanvas {
  nodes: {
    id: string;
    type: string;
    label?: string;
    model?: string;
    models?: string[];
    rounds?: number;
    prompt?: string;
    system?: string;
    source?: string;
    searchFor?: string;
    count?: number;
    key?: string;
    mode?: string;
    query?: string;
    questions?: DecideQuestion[];
    threshold?: number;
    auto?: Record<string, string>;
    format?: string;
    fileName?: string;
    haOp?: string;
    entities?: string;
    service?: string;
    url?: string;
    method?: string;
    body?: string;
    canvas?: string;
    conditionText?: string;
    conditionNot?: boolean;
    /** R297: thinking models: false = answer straight away, true = think first. Unset = the model's own default. */
    think?: boolean | 'high';
    /** R298: the kind of work, so the right model is picked for it (see agent/workflowModels.ts). */
    work?: string;
  }[];
  edges: [string, string][];
}

export interface BuilderReply {
  reply: string;
  canvas: BuilderCanvas | null;
  /** R298: with a current canvas: the ids of the blocks that were added, changed or removed; and whether other models were asked for. */
  changed?: string[];
  newModels?: boolean;
  /** Ask-first: 1-4 short clarifying questions when the request is too vague to build yet (canvas is null then). */
  questions?: string[];
}

export const BLOCKS: Record<NodeType, string> = {
  input: 'the question comes in here. Exactly one per canvas.',
  llm: 'one model answers. Needs "model". Optional "prompt" with {{question}} (what the user asked) and {{inputs}} (what the blocks before it made; no other names exist), optional "system". Or, when decision models exist, "auto": {"small": model, "medium": model, "large": model} (no "model"): a decision model picks the size per question ("smart router").',
  review: 'one model critiques and ranks the answers wired into it (anonymously). Needs "model".',
  judge: 'one model merges all incoming answers/reviews into one final answer. Needs "model". Usually the strongest model.',
  output: 'the final answer of the canvas. Exactly one per canvas, at the end.',
  router: 'a model picks ONE of the blocks wired after it (by their labels) to handle the question; the others are skipped. Needs "model". Give the blocks after it clear labels. With "routeBy" (e.g. "{{vars.character}}") no model: the branch whose label is that value runs (else one labelled "else").',
  debate: 'several models answer, read each other and improve over "rounds" (1-4). Needs "models" (2 or more).',
  vote: 'models vote for the best of the answers wired into it; only the winner is passed on. Needs "models" (1 or more).',
  template: 'fixed text in "prompt" with {{question}} and {{inputs}} filled in.',
  file: 'text from a file the user loads later. No inputs. Leave its content empty.',
  search: `web search for the question (or the text of the block before it). Optional "source": ${SEARCH_SOURCES.join(' | ')}, "count" 1-10. To LOOK AT pictures: "searchFor": "pictures" finds pictures on the web (or takes the ones sent in with the question) and passes them on, with "query" = short search words ("{{question}}" or fixed words); wire it into an "llm" block whose model sees pictures ("work": "vision") that writes what is on them, and pass that text on. One model block sees at most 4 pictures: for more, or for one text per picture, put a For each before it and a Collect after it. This never draws anything: "image" is only for making new pictures.`,
  memory: '"mode": "recall" brings back what was saved under "key"; "mode": "search" finds the best matching entries under "key" for "query" (default: the text wired in), e.g. rules from a rulebook; "mode": "save" remembers what flows through it under "key".',
  shell: 'Runs commands in a sandbox folder (bash, or "shellKind": "pwsh" for PowerShell): "commands" ({{inputs}} filled; empty = the commands the block before wrote, a ```bash block is fine), "project" copies a project in and copies dist/ back, "timeoutSec" (default 120). Has git, node/npm, python3, go, dotnet 8, gcc, wine + xvfb-run. Output: exit code + the last 20 KB of output.',
  browser: 'Headless browser: "commands" = steps, one per line: goto <url or /page.html>, click <text or #selector>, type <#field> <text>, press Enter, wait <ms or selector>, screenshot <name>, text, console, links. Or "browserTest": true with "project" = open every page, click every button, report console errors and broken links + screenshots. Never clicks pay/order/buy unless a Pause right before it was approved. "internet": true to open other sites.',
  workflow: 'A HiveBot character makes, changes, runs and deletes its own workflows: "wfOp" list | models | create | update | run | delete (run with "background": true starts it as a background job), "canvas" = the id (must start with hivebot-ws-<character>-), the graph JSON {nodes, edges} comes from the block before (problems come back as text to fix). "workspace" = the character (default {{vars.character}}). Unused workflows are deleted after "ttlDays" (default 7).',
  agent: 'A character that does a task with tools, step by step (needs "model"): "agentTools" from readMemory, writeMemory, search, readProject, writeFiles, shell, browser, workflow, runWorkflow, jobs, askCharacter, askTeam, models, sayNow, pause; "maxSteps" (default 12, 0 = no limit), "maxMinutes" (default 20, 0 = no limit). The task = "prompt" ({{inputs}} filled) or the text wired in; it checks its own work and answers. Every step shows on the run.',
  condition: 'If the text coming in contains "conditionText" (or matches /pattern/; "conditionNot": true turns it around) the branch labelled "yes" runs, else the one labelled "no". No model. Passes the input through.',
  sayNow: 'Sends a short line to the robot/app straight away ({"type":"say"} in the stream), e.g. "I remember the potatoes…", while the rest of the workflow keeps running. "prompt" = the line ({{inputs}} filled); passes the input through.',
  runWorkflow: 'Starts another saved canvas as a BACKGROUND job (shows in the robot\'s jobs/orbs): "canvas" (id or name), optional "jobTitle", "jobCharacter", "jobPriority" (1-200), "jobTimeLimitMin" (default 60, 0 = no limit). Use it to kick off a long build while the conversation keeps going.',
  callWorkflow: 'Runs another saved canvas INLINE (like a sub-routine) and waits for its answer, then passes it on: "canvas" (id or name), optional "prompt" (the question; empty = the text wired in). The run\'s vars pass along; a depth guard stops runaway recursion. Use it to reuse a workflow from inside another.',
  skill: 'SKILLS: "skillOp": "read" (default) gives the list of your skills and, whole, the skill the request names (or "skillName"), for a model to edit; "skillOp": "save" saves the SKILL.md wired in (front matter name + description, then instructions) as a skill: new, or the one with that name. In a hidden workflow it also reads locked skills, and a new skill is locked.',
  readMemory: 'MEMORY (MD files): reads memory files and passes their text on. "memoryPaths" = the .md paths to read (one per line, or {{inputs}} from a picker block); "memoryIndex": true also includes index.md + the list of all memory files; "memoryList": "conversations/" instead gives only the paths of the files in that folder, one per line (feed it to a foreach). Put a tiny model before it to pick the files.',
  writeMemory: 'MEMORY (MD files): writes the text wired into it to a memory file. "memoryPath" (e.g. topics/food/potatoes.md) + "memoryMode": "replace" | "append" | "move" (move uses "memoryTo"). Without a path it reads JSON {"path","text"} from the block before it. "memoryBy" records who changed it.',
  save: `saves what is wired into it as a file. "format": auto | md | txt | html | json | csv | code (auto = html for websites). Optional "fileName".`,
  homeassistant: 'Home Assistant action. "haOp": "state" reads "entities" (comma separated entity ids like sensor.temperature) and passes their states on; "haOp": "service" calls "service" (e.g. light.turn_on) with "body" as JSON data ({{input}} = text wired in). Only use when the user mentions Home Assistant or their smart home.',
  haDirect: 'Home Assistant DIRECT (no model): "haOp": "state" reads "entities" (comma/newline separated entity ids) and passes their states on; "haOp": "service" calls "service" (e.g. light.turn_on) on "entities" (the entity_id) with optional "body" JSON data (e.g. {"brightness_pct": 60}). Everything is fixed on the block — use it when the exact entities and service are known. Only when the user mentions Home Assistant.',
  webhook: 'calls an HTTP "url" with "method" (GET/POST/PUT/PATCH/DELETE) and an optional "body" template ({{input}}, {{question}}); passes the response on.',
  discord: 'posts "body" (default {{input}}) to a Discord channel; the user pastes the webhook URL later. Put it after the block whose answer should be posted.',
  decide: 'a DECISION model (only "decision" models from the list) answers typed "questions" about the text wired in, in ~0.1 s: [{"name","type":"noul" (yes/no) | "choice" (with "options":[{"name","description"}]) | "score" (with "levels" low→high),"instructions"}]. Optional "threshold" (default 0.6). Blocks wired after it labelled "yes"/"no" (first noul question) or with a choice option name (or "fallback") only run when that answer wins; use it for spam filters, guards before actions and routing.',
  image: 'makes an image. Needs "model" (an image model from the list). Draws "prompt" if set, else the text of the block before it (put a model before it that writes an image prompt).',
  generate: 'TRAINING: a teacher model ("model") writes "count" training examples (input + ideal output) for what "prompt" describes, and stores them in "dataset" (a name). Use it to make training data.',
  dataset: 'TRAINING: keeps the answer wired into it as a training example in "dataset" (a name), with the question as input. "review": true puts it in the review queue first. Put a Decide or Judge before it to keep only good answers.',
  train: 'TRAINING: starts training a new model on "dataset": "trainBase" (e.g. unsloth/Qwen3.5-2B), "trainName" (e.g. my-helper:v1). It runs in the background for a long time; only use when the user asks to train or fine-tune.',
  evaluate: 'TRAINING: tests "models" (1+) on "count" examples from "dataset"; "model" judges them against the reference answers and the scores come out as a table.',
  deploy: 'TRAINING: puts "model" into the AI model blocks of the user\'s canvases matching "canvasPattern" (e.g. dnd-*). Only when the user asks to use a trained model.',
  readProject: 'PROJECTS: reads a project (a folder of files, e.g. a website): its file list, PROJECT.md (the notes) and the files matching "globs" (e.g. "*.html, css/*") up to "budget" characters. "project": the project name or {{vars.project}}. "onlyNamed": true reads only the files named in the text wired in (a plan).',
  writeFiles: 'PROJECTS: writes the files in the answer wired into it into "project" (folders are made): fenced blocks like ```html path=pages/about.html, or JSON {"files": [{"path", "content"}], "delete": [...]}. Tell the model before it to answer in that form.',
  updateNotes: 'PROJECTS: a model ("model") updates PROJECT.md, the project\'s notes (what it is, style, pages, decisions), with what this run did. Put it at the end of a workflow that changes a project.',
  git: 'PROJECTS: "gitAction": commitPush (default) | commit | push | pull | pr (a pull request), with "message" (template). Passes when the project is not connected to GitHub. Only when the user wants GitHub.',
  build: 'PROJECTS: runs npm install and the npm "script" (default build) of a project with a package.json; the output folder (dist/) is what the preview shows. Not needed for plain HTML sites.',
  pause: 'waits for the user: shows "title", the text wired in (and the files changed so far) and goes on when they press Continue (they may edit the text). A block wired after it labelled "rejected" runs instead when they press Reject. Use before anything that publishes or pushes.',
  foreach: 'runs the blocks between it and its Collect block once per item of the list wired in (a JSON list like {"files": [...]}, or one item per line); each run gets one item as its input. Needs exactly one Collect after it. "maxItems" (default 50).',
  collect: 'ends a For each: gathers the result of every item, in order, and passes them on.',
  deepSearch: 'RESEARCH: searches the web for the question (or the text wired in; "searchList": true searches each line or {"research": [...]}), reads "pageBatch" sites per round and decides after each round (with "decider", a decision model, else its own "model") to stop, read more sites, or search with new words, up to "maxPages" sites. Its output is {"items": [{url, title, text}]}: put a For each after it to review each site.',
  panel: 'RESEARCH: "count" (default 2) different models, picked at random from "models" (2 or more), each review the text wired in with "prompt"/"system"; a failing one is replaced from the pool. Use it to have several AIs judge each source.',
  audioPrep: 'VOICE: cuts the recordings attached to the question (mp3/mp4/wav/m4a) into clean 3-15 s clips. The character comes from {{vars.character}} or the question. Only for training a voice.',
  voiceDataset: 'VOICE: after Audio prep: writes down what is said in each clip and keeps them in the voice "dataset" (default hivebot-voice-{{vars.character}}).',
  voiceClone: 'VOICE: after Voice dataset: builds the voice "voice" (default clone:{{vars.character}}) from the best "count" (3) clips.',
  voiceTrain: 'VOICE (not tested yet, admins, off unless switched on): starts training a Piper voice "voice" (default {{vars.character}}) from the attached recordings (+ "folder"); returns the job id at once.',
  speak: 'VOICE: says "prompt" (one sentence per line) or the text wired in, in "voice" (a built-in voice like bm_george, or clone:<name>), as audio files in the run.',
  checkPicture: `PICTURES: checks ALL pictures wired in (the Image block's hm-file links) in one batch inside HiveMind (CLIP + Danbooru tags + caption, uncensored): optional "prompt" = what they must show, "folder" = reference picture paths (one per line); answers a score and verdict per picture.`,
};

const ref = (m: ModelInfo) => `${m.providerId}|${m.model}`;

function modelLine(m: ModelInfo, facts?: string): string {
  const gb = (m.sizeBytes ?? 0) / 1e9;
  if (m.kind === 'image') return `- ${ref(m)} (IMAGE model, only for "image" blocks)`;
  if (m.kind === 'decision') return `- ${ref(m)} (DECISION model, only for "decide" blocks and Auto/Jev routing)`;
  const tier = !m.sizeBytes ? 'cloud' : gb < 2 ? 'tiny, fast but weak' : gb < 6 ? 'small' : gb < 12 ? 'medium' : 'large';
  const tags = [m.free ? 'free' : 'paid', m.sizeBytes ? `local ${gb.toFixed(1)} GB` : 'cloud', ...(m.sizeBytes ? [tier] : [])];
  return `- ${ref(m)} (${tags.join(', ')}${facts ? `; ${facts}` : ''})`;
}

/** Turns a stored graph into the compact shape the model reads and writes. */
export function toBuilderCanvas(g: CanvasGraph): BuilderCanvas {
  return {
    nodes: g.nodes.map((n) => {
      const c = n.config;
      return {
        id: n.id,
        type: n.type,
        ...(n.label && { label: n.label }),
        ...(c.model && { model: `${c.model.providerId}|${c.model.model}` }),
        ...(c.auto && {
          auto: Object.fromEntries((['local', 'small', 'medium', 'large'] as const).filter((t) => c.auto![t]).map((t) => [t, `${c.auto![t]!.providerId}|${c.auto![t]!.model}`])),
        }),
        ...(c.models && { models: c.models.map((m) => `${m.providerId}|${m.model}`) }),
        ...(c.rounds && { rounds: c.rounds }),
        ...(c.prompt && { prompt: c.prompt }),
        ...(c.system && { system: c.system }),
        ...(c.source && { source: c.source }),
        ...(c.searchFor && { searchFor: c.searchFor }),
        ...(c.count && { count: c.count }),
        ...(c.key && { key: c.key }),
        ...(c.mode && { mode: c.mode }),
        ...(c.query && { query: c.query }),
        ...(c.questions && { questions: c.questions }),
        ...(c.threshold !== undefined && { threshold: c.threshold }),
        ...(c.format && { format: c.format }),
        ...(c.haOp && { haOp: c.haOp }),
        ...(c.entities && { entities: c.entities }),
        ...(c.service && { service: c.service }),
        ...(c.method && { method: c.method }),
        ...(c.body && { body: c.body }),
        ...(c.canvas && { canvas: c.canvas }),
        ...(c.conditionText && { conditionText: c.conditionText }),
        ...(c.conditionNot && { conditionNot: c.conditionNot }),
        ...(c.think !== undefined && { think: c.think }),
      };
    }),
    edges: g.edges.map((e) => [e.source, e.target]),
  };
}

export function builderSystemPrompt(models: ModelInfo[], facts: ReadonlyMap<string, string> = new Map()): string {
  const text = models.filter((m) => !m.kind && !(m.sizeBytes !== undefined && m.sizeBytes < 50e6)).slice(0, 50);
  const usable = [...text, ...models.filter((m) => m.kind === 'image').slice(0, 12), ...models.filter((m) => m.kind === 'decision').slice(0, 8)];
  return [
    'You are the Builder inside HiveMind, an app where AI models work together on a canvas of blocks wired left to right.',
    'You design or change canvases for the user. Keep them as simple as the request allows.',
    '',
    'Blocks ("type"):',
    ...NODE_TYPES.map((t) => `- ${t}: ${BLOCKS[t]}`),
    '',
    'Models you may use (copy the id before the space exactly; never invent one):',
    ...(usable.length ? usable.map((m) => modelLine(m, facts.get(`${m.providerId}/${m.model}`))) : ['- (no models connected yet: leave "model" out)']),
    ...(usable.some((m) => m.kind === 'image') ? [] : ['(No image models are connected: do not use "image" blocks.)']),
    ...(usable.some((m) => m.kind === 'decision') ? [] : ['(No decision models are connected: do not use "decide" blocks.)']),
    ...(facts.size ? ['Pick by the test score for the kind of work of that block, then by speed. Every other model costs loading time: use one model for several blocks when it is about as good.'] : []),
    'Prefer local or free models. Use the strongest local or a cloud model as judge. Avoid "tiny" models for answering when small or medium ones exist; tiny ones are fine for a Router.',
    '',
    'Rules: every canvas has exactly one "input" and one "output"; edges go from earlier to later blocks, no loops; ids are short words like "q", "coder", "judge", "out".',
    'Wire every block: a Memory with mode "save" sits right before "output" (fed by the block whose answer to remember); a Memory "recall", File or Search feeds the model blocks that should use it; a Router feeds the blocks it chooses between.',
    '',
    'Ask first when the request is too vague to build the right thing: instead of guessing, set "canvas" to null and put 1-4 short, specific "questions" (e.g. which model answers, how many rounds, whether to search the web, what the final output should be). Only ask when the answer really changes the canvas; for small choices pick a sensible default and build. When the user has already answered your questions earlier in the chat, build the canvas instead of asking again.',
    '',
    'Answer with ONLY one JSON object, no other text:',
    '{"reply": "one or two friendly sentences about what you built or why you did not", "canvas": {"nodes": [{"id": "q", "type": "input", "label": "Question"}, {"id": "a", "type": "llm", "label": "Answer", "model": "<model id>"}, {"id": "out", "type": "output", "label": "Final answer"}], "edges": [["q", "a"], ["a", "out"]]}}',
    'To ask instead of building: {"reply": "A couple of quick questions first.", "canvas": null, "questions": ["Which model should answer?", "Should it search the web first?"]}',
    'Set "canvas" to null (and no "questions") when the user only asks a question and nothing should change.',
  ].join('\n');
}

export function builderUserPrompt(message: string, current: CanvasGraph | undefined): string {
  const now = current && current.nodes.length ? `Current canvas:\n${JSON.stringify(toBuilderCanvas(current))}\n\n` : 'The canvas is empty.\n\n';
  return `${now}User: ${message}`;
}

/** Pulls the JSON object out of a reply, even with chatter or ```json fences around it. */
export function parseReply(text: string): BuilderReply {
  const json = firstJsonObject(text);
  if (!json) throw new Error('The answer contained no JSON object');
  const data = JSON.parse(json) as Partial<BuilderReply> & Partial<BuilderCanvas>;
  // Some models skip the wrapper and return the canvas itself.
  if (Array.isArray(data.nodes)) return { reply: '', canvas: data as BuilderCanvas };
  const questions = Array.isArray(data.questions)
    ? data.questions.filter((q): q is string => typeof q === 'string' && !!q.trim()).map((q) => q.trim()).slice(0, 4)
    : [];
  return {
    reply: typeof data.reply === 'string' ? data.reply : '',
    canvas: data.canvas ?? null,
    ...(Array.isArray(data.changed) && { changed: data.changed.map(String) }),
    ...(data.newModels === true && { newModels: true }),
    ...(questions.length && !data.canvas ? { questions } : {}),
  };
}

/** The first balanced {...} in the text (models sometimes write a second object or notes after it). */
function firstJsonObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) return;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
}

/** Blocks that pass on or steer: they bring no text of their own that a prompt must name. */
const NO_TEXT = new Set<NodeType>(['input', 'router', 'condition', 'decide', 'sayNow']);
const FILLED = /^(?:question|inputs?|system|history|now|session\.\w+|vars\.\w+)$/;
/**
 * R299: a model block must get what the blocks before it made. A prompt with a made-up name ("{{poem}}"), or one that
 * only says "translate the text", ran without that text: the model then asked for it.
 */
export function feedPrompts(nodes: CanvasNode[], edges: CanvasGraph['edges']): string[] {
  const fixes: string[] = [];
  for (const n of nodes) {
    if (n.type !== 'llm' || !n.config.prompt) continue;
    const name = n.label ?? n.id;
    const fed = edges.some((e) => e.target === n.id && !NO_TEXT.has(nodes.find((x) => x.id === e.source)?.type ?? 'input'));
    let odd = false;
    const known = (t: string) =>
      t.replace(/\{\{\s*([\w .-]{1,60}?)\s*\}\}/g, (all, k: string) => {
        if (FILLED.test(k)) return all;
        odd = true;
        return fed ? '{{inputs}}' : '{{question}}';
      });
    n.config.prompt = known(n.config.prompt);
    if (n.config.system) n.config.system = known(n.config.system);
    if (odd) fixes.push(`"${name}" used a placeholder that does not exist`);
    if (fed && !n.config.useMessages && !/\{\{\s*inputs?\s*\}\}/.test(`${n.config.prompt} ${n.config.system ?? ''}`)) {
      n.config.prompt = `${n.config.prompt.trimEnd()}\n\n{{inputs}}`;
      fixes.push(`"${name}" now gets the text of the block before it`);
    }
  }
  return fixes;
}

/**
 * Turns the model's canvas into a valid graph: known types only, real models (or sensible fallbacks),
 * one input and output, unknown or looping wires dropped, then a clean left-to-right layout.
 * Returns notes about what had to be fixed.
 */
export function toGraph(c: BuilderCanvas, models: ModelInfo[]): { graph: CanvasGraph; fixes: string[]; warnings: string[] } {
  const fixes: string[] = [];
  if (!c || !Array.isArray(c.nodes)) throw new Error('"canvas.nodes" must be a list');
  const textModels = models.filter((m) => !m.kind);
  const imageModels = models.filter((m) => m.kind === 'image');
  const decisionModels = models.filter((m) => m.kind === 'decision');
  const asDecision = (id: string | undefined): ModelRef | undefined => {
    const m = (id && decisionModels.find((x) => ref(x) === id || x.model === id)) || decisionModels[0];
    if (id && m && ref(m) !== id && m.model !== id) fixes.push(`"${id}" is not a decision model; used ${m.model}`);
    return m ? { providerId: m.providerId, model: m.model } : undefined;
  };
  const known = new Map(textModels.map((m) => [ref(m), m]));
  const local = textModels.filter((m) => (m.sizeBytes ?? 0) > 50e6).sort((a, b) => a.sizeBytes! - b.sizeBytes!);
  const fallbackSmall = local[0] ?? textModels[0];
  const fallbackBig = [...local].reverse().find((m) => m.sizeBytes! < 10e9) ?? textModels.find((m) => !m.sizeBytes) ?? fallbackSmall;
  const asImage = (id: string | undefined): ModelRef | undefined => {
    const m = (id && imageModels.find((x) => ref(x) === id || x.model === id)) || imageModels[0];
    if (id && m && ref(m) !== id && m.model !== id) fixes.push(`"${id}" is not an image model; used ${m.model}`);
    return m ? { providerId: m.providerId, model: m.model } : undefined;
  };
  const asRef = (id: string | undefined, big: boolean): ModelRef | undefined => {
    const m = (id && (known.get(id) ?? textModels.find((x) => x.model === id || ref(x).endsWith(`|${id}`)))) || (big ? fallbackBig : fallbackSmall);
    if (id && !known.has(id) && m) fixes.push(`"${id}" is not an available model; used ${m.model}`);
    return m ? { providerId: m.providerId, model: m.model } : undefined;
  };

  const nodes: CanvasNode[] = [];
  const ids = new Set<string>();
  for (const raw of c.nodes) {
    const type = String(raw.type ?? '').toLowerCase() as NodeType;
    if (!NODE_TYPES.includes(type)) {
      fixes.push(`Left out unknown block type "${raw.type}"`);
      continue;
    }
    let id = String(raw.id ?? type).replace(/[^\w-]/g, '').slice(0, 40) || type;
    while (ids.has(id)) id = `${id}_2`;
    ids.add(id);
    const def = NODES[type];
    const config: NodeConfig = {};
    if (type === 'image') config.model = asImage(raw.model);
    else if (type === 'decide') config.model = asDecision(raw.model);
    else if (type === 'llm' && raw.auto && typeof raw.auto === 'object' && decisionModels.length) {
      config.auto = { decider: asDecision(undefined) };
      for (const t of ['local', 'small', 'medium', 'large'] as const) if (raw.auto[t]) config.auto[t] = asRef(raw.auto[t], t === 'large');
    } else if (def.usesModel) config.model = asRef(raw.model, type === 'judge' || type === 'router');
    if (def.minModels) {
      const list = (raw.models ?? []).map((m) => asRef(m, false)).filter((m): m is ModelRef => !!m);
      while (list.length < def.minModels && fallbackSmall) list.push(asRef(undefined, list.length > 0)!);
      config.models = list;
    }
    if (type === 'debate') config.rounds = Math.max(1, Math.min(4, Number(raw.rounds) || 2));
    if (raw.prompt) config.prompt = String(raw.prompt);
    if (raw.system && (def.usesModel || def.minModels)) config.system = String(raw.system);
    if ((def.usesModel || def.minModels) && (typeof raw.think === 'boolean' || raw.think === 'high')) config.think = raw.think;
    if (type === 'search') {
      if (SEARCH_SOURCES.includes(raw.source as never)) config.source = raw.source as NodeConfig['source'];
      if (raw.count) config.count = Math.max(1, Math.min(10, Number(raw.count) || 5));
      if (raw.searchFor === 'pictures' || raw.source === 'pictures') {
        config.searchFor = 'pictures';
        if (raw.query) config.query = String(raw.query).slice(0, 300);
      }
      // R276: a line per result seldom holds the fact: the best two pages are opened too.
      else config.readPages = 2;
    }
    if (type === 'save') config.format = (['auto', 'md', 'txt', 'html', 'json', 'csv', 'code'] as const).find((f) => f === raw.format) ?? 'auto';
    if (type === 'memory') {
      config.key = String(raw.key || 'default');
      config.mode = raw.mode === 'save' ? 'save' : raw.mode === 'search' ? 'search' : 'recall';
      if (raw.mode === 'search' && raw.query) config.query = String(raw.query);
    }
    if (type === 'decide') {
      config.questions = (Array.isArray(raw.questions) ? raw.questions : [])
        .filter((q) => q && typeof q.name === 'string' && typeof q.instructions === 'string')
        .map((q) => ({
          name: String(q.name).slice(0, 60),
          type: (DECISION_TYPES as readonly string[]).includes(q.type) ? q.type : 'noul',
          instructions: String(q.instructions),
          ...(Array.isArray(q.options) && { options: q.options.filter((o) => o && o.name).map((o) => ({ name: String(o.name), ...(o.description && { description: String(o.description) }) })) }),
          ...(Array.isArray(q.levels) && { levels: q.levels.map(String) }),
        }));
      if (typeof raw.threshold === 'number') config.threshold = Math.max(0.05, Math.min(0.99, raw.threshold));
    }
    if (type === 'homeassistant' || type === 'haDirect') {
      config.haOp = raw.haOp === 'service' ? 'service' : 'state';
      if (raw.entities) config.entities = String(raw.entities);
      if (raw.service) config.service = String(raw.service);
      if (raw.body) config.body = typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body);
    }
    if (type === 'callWorkflow' && raw.canvas) config.canvas = String(raw.canvas);
    if (type === 'condition') {
      if (raw.conditionText) config.conditionText = String(raw.conditionText);
      if (raw.conditionNot) config.conditionNot = true;
    }
    if (type === 'webhook' || type === 'discord') {
      if (type === 'webhook' && raw.url) config.url = String(raw.url);
      if (type === 'webhook') config.method = (HTTP_METHODS as readonly string[]).includes(String(raw.method).toUpperCase()) ? (String(raw.method).toUpperCase() as NodeConfig['method']) : 'POST';
      if (raw.body) config.body = typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body);
    }
    if (type === 'generate' || type === 'dataset' || type === 'train' || type === 'evaluate' || type === 'deploy') {
      const r = raw as unknown as Record<string, unknown>;
      if (type !== 'deploy') config.dataset = String(r.dataset || 'My dataset').slice(0, 80);
      if (type === 'generate' || type === 'evaluate') config.count = Math.max(1, Math.min(type === 'generate' ? 200 : 50, Number(r.count) || (type === 'generate' ? 10 : 5)));
      if (r.review === true) config.review = true;
      if (type === 'train') {
        config.trainBase = /^[\w.-]+\/[\w.-]+$/.test(String(r.trainBase)) ? String(r.trainBase) : 'unsloth/Qwen3.5-2B';
        config.trainName = String(r.trainName || 'my-model:v1').toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').slice(0, 60);
        config.epochs = Math.max(1, Math.min(5, Number(r.epochs) || 2));
      }
      if (type === 'deploy') config.canvasPattern = String(r.canvasPattern || 'dnd-*');
    }
    nodes.push({ id, type, label: raw.label ? String(raw.label).slice(0, 60) : undefined, position: { x: 0, y: 0 }, config });
  }

  // Exactly one Question and one Final answer.
  const inputs = nodes.filter((n) => n.type === 'input');
  if (inputs.length === 0) {
    nodes.unshift({ id: 'q', type: 'input', label: 'Question', position: { x: 0, y: 0 }, config: {} });
    fixes.push('Added the Question block');
  }
  for (const extra of inputs.slice(1)) nodes.splice(nodes.indexOf(extra), 1);
  if (!nodes.some((n) => n.type === 'output')) {
    nodes.push({ id: 'out', type: 'output', label: 'Final answer', position: { x: 0, y: 0 }, config: {} });
    fixes.push('Added the Final answer block');
  }

  // Wires: only between existing blocks, no duplicates, no loops, never into Question or out of Final answer.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: CanvasGraph['edges'] = [];
  const reaches = (from: string, to: string): boolean => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const x = stack.pop()!;
      if (x === to) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      edges.filter((e) => e.source === x).forEach((e) => stack.push(e.target));
    }
    return false;
  };
  for (const pair of Array.isArray(c.edges) ? c.edges : []) {
    const [a, b] = Array.isArray(pair) ? pair.map(String) : [String((pair as any)?.source), String((pair as any)?.target)];
    const s = byId.get(a);
    const t = byId.get(b);
    if (!s || !t || a === b || t.type === 'input' || t.type === 'file' || s.type === 'output') continue;
    if (edges.some((e) => e.source === a && e.target === b) || reaches(b, a)) continue;
    edges.push({ id: `${a}->${b}`, source: a, target: b });
  }

  // A "save" Memory nobody feeds remembers the final result: it goes between the last blocks and the output.
  for (const m of nodes.filter((n) => n.type === 'memory' && n.config.mode === 'save')) {
    if (edges.some((e) => e.target === m.id)) continue;
    const out = nodes.find((n) => n.type === 'output')!;
    const feeding = edges.filter((e) => e.target === out.id && e.source !== m.id);
    if (!feeding.length) continue;
    for (const e of feeding) {
      edges.splice(edges.indexOf(e), 1);
      edges.push({ id: `${e.source}->${m.id}`, source: e.source, target: m.id });
    }
    if (!edges.some((e) => e.source === m.id && e.target === out.id)) edges.push({ id: `${m.id}->${out.id}`, source: m.id, target: out.id });
    fixes.push(`Put "${m.label ?? m.id}" right before the final answer`);
  }

  // Blocks left without a wire are hooked up so the canvas runs: inputs from the Question, dead ends into the output.
  const q = nodes.find((n) => n.type === 'input')!;
  const out = nodes.find((n) => n.type === 'output')!;
  for (const n of nodes) {
    if (n === q || n.type === 'file') continue;
    if (!edges.some((e) => e.target === n.id)) {
      edges.push({ id: `${q.id}->${n.id}`, source: q.id, target: n.id });
      if (n !== out) fixes.push(`Wired the question into "${n.label ?? n.id}"`);
    }
  }
  for (const n of nodes) {
    if (n === out || n === q) continue;
    if (!edges.some((e) => e.source === n.id)) {
      edges.push({ id: `${n.id}->${out.id}`, source: n.id, target: out.id });
    }
  }
  // The Question straight into the output only makes sense when nothing else feeds it.
  const direct = edges.findIndex((e) => e.source === q.id && e.target === out.id);
  if (direct >= 0 && edges.some((e) => e.target === out.id && e.source !== q.id)) edges.splice(direct, 1);

  fixes.push(...feedPrompts(nodes, edges));
  // R302: one model call sees at most 4 pictures (engine/run.ts withImages); more would be left out in silence.
  const each = nodes.some((n) => n.type === 'foreach');
  for (const n of nodes)
    if (n.config.searchFor === 'pictures' && !each && (n.config.count ?? 3) > 4) {
      n.config.count = 4;
      fixes.push(`"${n.label ?? n.id}" finds 4 pictures: one model block sees at most 4`);
    }

  // Validate the built canvas: auto-fix the obvious (placeholders that keep it runnable), warn about the rest.
  const warnings = validateCanvas({ nodes, edges });
  const graph = layout({ nodes, edges });
  validateGraph(graph);
  return { graph, fixes, warnings };
}

/**
 * Structural check of the built canvas, run after the repair in toGraph. It looks for required fields that are still
 * missing and branch blocks that aren't wired to do anything, auto-fixing the obvious ones with a safe placeholder
 * (so the canvas still runs and validates) and collecting everything as warnings for the user to look at. Where a
 * placeholder was inserted the warning says so; the graph it returns always passes validateGraph.
 */
export function validateCanvas(graph: CanvasGraph): string[] {
  const warnings: string[] = [];
  const name = (n: CanvasNode) => n.label ?? n.id;
  const outCount = (id: string) => graph.edges.filter((e) => e.source === id).length;

  for (const n of graph.nodes) {
    const c = n.config;
    const def = NODES[n.type];
    const optional = !!def.modelOptional?.(c);
    // Required models (only bites when no usable model was connected; toGraph fills one otherwise).
    if (def.usesModel && !optional && !(c.model?.providerId && c.model.model)) warnings.push(`"${name(n)}" has no model — pick one (no usable model was connected).`);
    if (def.minModels && !optional) {
      const have = (c.models ?? []).filter((m) => m?.providerId && m.model).length;
      if (have < def.minModels) warnings.push(`"${name(n)}" needs ${def.minModels} model${def.minModels > 1 ? 's' : ''} but has ${have}.`);
    }

    // Required config the model left empty: add a safe placeholder so the canvas still validates, and flag it.
    if (n.type === 'condition' && !c.conditionText?.trim()) {
      c.conditionText = 'TODO: text to look for';
      warnings.push(`Condition "${name(n)}": set what text to look for (a placeholder was added).`);
    }
    if (n.type === 'decide' && !(c.questions && c.questions.length)) {
      c.questions = [{ name: 'ok', type: 'noul', instructions: 'TODO: what should this decide?' }];
      warnings.push(`Decide "${name(n)}": add at least one question (a placeholder was added).`);
    }
    if (n.type === 'generate' && !c.prompt?.trim()) {
      c.prompt = 'TODO: describe the training examples to write';
      warnings.push(`Generate "${name(n)}": describe the training examples (a placeholder was added).`);
    }

    // Required fields that only fail at run time (no save-time check on these blocks).
    if (n.type === 'webhook' && !c.url?.trim()) warnings.push(`Webhook "${name(n)}": fill in the URL to call.`);
    if (n.type === 'homeassistant') {
      if (c.haOp === 'service' && !c.service?.trim()) warnings.push(`Home Assistant "${name(n)}": name the service, e.g. light.turn_on.`);
      if (c.haOp === 'state' && !c.entities?.trim()) warnings.push(`Home Assistant "${name(n)}": name the entities to read, e.g. sensor.kitchen.`);
    }

    // Branch blocks that can't actually branch.
    if (n.type === 'condition' && outCount(n.id) < 2) warnings.push(`Condition "${name(n)}": wire both a "yes" and a "no" branch (only ${outCount(n.id)} is wired).`);
    if (n.type === 'router' && outCount(n.id) < 2) warnings.push(`Router "${name(n)}": give it at least two labelled branches to choose between.`);
  }
  return warnings;
}

/** R302: the model blocks that get the pictures of a picture search (also through a For each): they need a model that sees. */
export function pictureLookers(g: CanvasGraph): string[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const out = new Set<string>();
  const walk = (id: string) => {
    for (const e of g.edges.filter((x) => x.source === id)) {
      const n = byId.get(e.target);
      if (n?.type === 'llm') out.add(n.id);
      else if (n?.type === 'foreach') walk(n.id);
    }
  };
  for (const n of g.nodes) if (n.config.searchFor === 'pictures') walk(n.id);
  return [...out];
}

/** Left-to-right layers by longest path from the start; blocks in a layer are spread out vertically. */
export function layout(g: CanvasGraph): CanvasGraph {
  const depth = new Map<string, number>();
  const order = validateGraph(g);
  for (const id of order) {
    const parents = g.edges.filter((e) => e.target === id).map((e) => depth.get(e.source) ?? 0);
    depth.set(id, parents.length ? Math.max(...parents) + 1 : 0);
  }
  const layers = new Map<number, string[]>();
  for (const id of order) layers.set(depth.get(id)!, [...(layers.get(depth.get(id)!) ?? []), id]);
  return {
    ...g,
    nodes: g.nodes.map((n) => {
      const d = depth.get(n.id)!;
      const layer = layers.get(d)!;
      const i = layer.indexOf(n.id);
      return { ...n, position: { x: d * 320, y: (i - (layer.length - 1) / 2) * 190 } };
    }),
  };
}
