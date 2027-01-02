// Types shared by the server, the web UI and (later) the Android app.
// The canvas format and run events are the contract between them.

export const NODE_TYPES = ['input', 'llm', 'review', 'judge', 'output', 'router', 'debate', 'vote', 'decide', 'template', 'file', 'search', 'memory', 'readMemory', 'writeMemory', 'save', 'image', 'homeassistant', 'haDirect', 'webhook', 'discord', 'generate', 'dataset', 'train', 'evaluate', 'deploy', 'readProject', 'writeFiles', 'updateNotes', 'git', 'build', 'pause', 'foreach', 'collect', 'deepSearch', 'panel', 'audioPrep', 'voiceDataset', 'voiceClone', 'voiceTrain', 'speak', 'runWorkflow', 'callWorkflow', 'sayNow', 'condition', 'shell', 'browser', 'workflow', 'agent', 'skill', 'checkPicture'] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** Which model a node uses: a configured provider plus a model id on it. */
export interface ModelRef {
  providerId: string;
  model: string;
}

export interface CanvasNode {
  id: string;
  type: NodeType;
  label?: string;
  position: { x: number; y: number };
  config: NodeConfig;
}

export interface NodeConfig {
  model?: ModelRef;
  /** System prompt for llm/review/judge nodes. */
  system?: string;
  /** Prompt template; {{question}} and {{inputs}} are filled in. */
  prompt?: string;
  temperature?: number;
  /** LLM / Judge / Router: the model must answer with JSON (checked, repaired once); jsonSchema describes the shape. */
  json?: boolean;
  jsonSchema?: string;
  /** Context size in tokens for local (Ollama) models; default = the model's own. */
  numCtx?: number;
  /** At most this many tokens per answer (a thinking model can't go on forever); default = the run limit for local models (Settings → Run limits), none for cloud models. */
  maxTokens?: number;
  /** Each model call of this block may take at most this many seconds (10-86400), counted once it holds the GPU; default = the run limit. */
  maxSeconds?: number;
  /** Thinking models: false = answer straight away; true = think first; 'high' = think longer and harder (more tokens). Unset = the model's own default. */
  think?: boolean | 'high';
  /** H22: wait for the night window (Settings → Night work) before this block runs, so big (Colibri) jobs keep the day free. */
  preferNight?: boolean;
  /** Local (Ollama) models: keep the model loaded this long after a call ("30m", "1h"), so the next answer starts warm. */
  keepAlive?: string;
  /**
   * A quick answer when the GPU is busy: when this block's own (local) model has not got the GPU after afterSeconds
   * (other work ahead in the queue), the block answers with this model instead. Pick one that doesn't need that GPU
   * (the CPU-only Ollama, or a cloud model). The big model is not unloaded.
   */
  fallback?: { model: ModelRef; afterSeconds: number };
  /** LLM: send the chat history from /v1 as real messages instead of one prompt. */
  useMessages?: boolean;
  /** Audio prep: a folder in Files with recordings (besides the files attached to the question); clip length. */
  folder?: string;
  minSec?: number;
  maxSec?: number;
  /** Voice clone / Speak: the voice ("clone:{{vars.character}}", "bm_george"). Voice clone uses `count` clips. */
  voice?: string;
  /**
   * Pictures in the question: "auto" (default) sends them to models that can see and lets the picture reader
   * describe them for models that can't; "direct" always sends them to this block's model.
   */
  pictures?: 'auto' | 'direct';
  /** Image: how many pictures per run (1-8). */
  batch?: number;
  /** Decide: what the decision model reads (template; default the text wired in, else the question). */
  state?: string;
  /** Decide: the typed questions. */
  questions?: DecideQuestion[];
  /** Decide: the questions come from the text wired in (a model writes them as {"questions": [...]}), not from the block. */
  questionsFromInput?: boolean;
  /** Decide / Auto / Jev router: how sure the model must be (default 0.6). Under it: no, the fallback, or one size up. */
  threshold?: number;
  /** LLM: "Auto (Jev router)": a decision model picks the size of model per question. */
  auto?: AutoModel;
  /** Router: who picks the route (default: the block's model). */
  decideWith?: 'llm' | 'jev';
  /** Router with Jev: the decision model. */
  decider?: ModelRef;
  /** Judge / Vote: a decision model scores every answer first (fast pre-ranking). */
  jevScore?: ModelRef;
  /** Debate and Vote: the models that take part. */
  models?: ModelRef[];
  /** Debate: how many rounds (1-4). */
  rounds?: number;
  /** File: the file's text, and its name. */
  text?: string;
  fileName?: string;
  /** Web search: where to search, and how many results. Generate examples / Evaluate: how many examples. */
  source?: SearchSource;
  count?: number;
  /** R302: Web search: find pictures instead of pages; they are saved and passed on for a model that sees pictures. */
  searchFor?: 'pictures';
  /** Web search: also read the first N pages found (0-3), not only their snippets. */
  readPages?: number;
  /** Web search: the text wired in is a list of things to look up (JSON {"research": [...]} or one per line): each is searched. */
  searchList?: boolean;
  /** Generate examples, Add to dataset, Train, Evaluate: the dataset's name (made when it doesn't exist yet). */
  dataset?: string;
  /** Add to dataset: new examples wait in the review queue instead of being trained on right away. */
  review?: boolean;
  /** Add to dataset: the kind of dataset made when it doesn't exist yet (pictures wired in make an image dataset). */
  datasetKind?: 'text' | 'decision' | 'image';
  /**
   * Train: the base model (a Hugging Face repo; for a picture dataset a ComfyUI checkpoint), the new model's name, the
   * provider it goes to (Ollama; ComfyUI for pictures), rounds over the data.
   */
  trainBase?: string;
  trainName?: string;
  trainTarget?: string;
  epochs?: number;
  /** Train, image LoRAs: training steps and the trigger word. */
  trainSteps?: number;
  trainTrigger?: string;
  /** Train on Hugging Face Jobs on this machine (e.g. "l4x1"), only when the estimate is at most trainMaxUsd dollars. */
  trainFlavor?: string;
  trainMaxUsd?: number;
  /** Train: wait until the model is ready (so blocks after it can use it), instead of going on right away. */
  trainWait?: boolean;
  /**
   * Train: only train when the dataset has at least this many examples that the last finished training of this
   * model name did not have; otherwise the block passes with status "skipped".
   */
  minNewExamples?: number;
  /** Train: the job waits for the training window (Settings → Training) and pauses when it closes. */
  nightly?: boolean;
  /** Deploy: which of your canvases get the model in their AI model blocks ("dnd-*", or ids separated by commas). */
  canvasPattern?: string;
  /** Memory: what to remember under (may use {{vars.name}}, e.g. "dnd:{{vars.tableId}}"), recall or save, how many to recall. */
  key?: string;
  mode?: 'recall' | 'save' | 'search';
  limit?: number;
  /** Memory search, picture search: what to look up ({{vars.x}}, {{question}}, {{inputs}}); empty = the text wired in, else the question. */
  query?: string;
  /** readMemory (H11): the MD file paths to read (newline/comma/JSON list; {{inputs}}/{{vars}} filled). Empty = from the text wired in. */
  memoryPaths?: string;
  /** readMemory: also include index.md and the file tree (so a model/robot can see what memory exists). */
  memoryIndex?: boolean;
  /**
   * readMemory: only list the paths of the (non-empty) files in this folder ("conversations/"), one per line, nothing else.
   * No model has to copy paths (2026-11-24: a small model dropped "guest/" and guest talk was merged into the owner's topics).
   */
  memoryList?: string;
  /** writeMemory: replace the file, append to it, move it, or delete it (to archive/deleted). */
  memoryMode?: 'replace' | 'append' | 'move' | 'delete';
  /** writeMemory: the file path to write (replace/append) or move from ({{...}} filled). Empty = from input JSON {path,text}. */
  memoryPath?: string;
  /** writeMemory move: the destination path. */
  memoryTo?: string;
  /** readMemory / writeMemory: who the change is by (owner / a character / a job), and the guest memory sub-tree. */
  memoryBy?: string;
  memoryGuest?: boolean;
  /** Shell (H18): bash or PowerShell, the commands ({{inputs}} filled; empty = what the block before wrote), the time
   * limit (5–3600 s, default 120), network (default on), keep the sandbox's files between runs, fail on a non-zero exit. */
  shellKind?: 'bash' | 'pwsh';
  /** Browser (H19): test every page of the project (test mode), and may open sites on the internet (default: only
   * HiveMind's own pages, the project preview and localhost). The steps go in `commands`. */
  browserTest?: boolean;
  /** Browser (R175): the engine — Chromium (default, renders like a real browser) or Obscura (sites on the internet only). */
  browserEngine?: 'chromium' | 'obscura';
  /** workflow (H20): what to do (list | create | update | run | delete), whose workspace (default {{vars.character}}),
   * and after how many unused days a workflow it makes is deleted (default 7). The id goes in `canvas`. */
  wfOp?: 'list' | 'models' | 'create' | 'update' | 'run' | 'delete';
  /** workflow run (H37.1): start it as a background job (a child of this run's job) instead of waiting for its answer. */
  background?: boolean;
  /** workflow run: how long to wait for the answer, in seconds (default 300, 0 = until it ends). */
  maxWait?: number;
  /** Agent (H21): the tools it may use, at most this many steps (default 12) and minutes (default 20), the canvas that
   * answers askCharacter (default "hivebot", with vars.character = the teammate), and the steps under the answer. */
  agentTools?: string[];
  /** R187 Agent: "chat" = everything the chat has (the chat agent does the task in a HiveBot chat, so it can be seen
   * there); "own" = only agentTools. Unset: "chat" in HiveBot's own character workflows, else "own". */
  agentToolSet?: 'chat' | 'own';
  /** Agent: the only memory files its writeMemory may write (one per line; "folder/" = everything in it). Empty: any. */
  agentWritePaths?: string;
  maxSteps?: number;
  maxMinutes?: number;
  agentAskCanvas?: string;
  agentLog?: boolean;
  /** Agent: its browser tool may open the internet (default off), with the same pause rule for pay/order/buy. */
  agentInternet?: boolean;
  workspace?: string;
  ttlDays?: number;
  internet?: boolean;
  commands?: string;
  timeoutSec?: number;
  network?: boolean;
  keepFiles?: boolean;
  failOnError?: boolean;
  /** Router (H14.3): route by this value ("{{vars.character}}") to the branch with that name, without a model. */
  routeBy?: string;
  /** Template (H14.7): the inputs as they are, without "### label" headers. */
  raw?: boolean;
  /** Condition (H14.5): look for this text (or /pattern/) in the text coming in; conditionNot turns it around. */
  conditionText?: string;
  conditionNot?: boolean;
  /** runWorkflow (H12) / callWorkflow (H6): the canvas (id or name) to run — runWorkflow starts it as a background job
   * (with its title / character / GPU priority below), callWorkflow runs it inline and returns its answer. */
  canvas?: string;
  jobTitle?: string;
  jobCharacter?: string;
  jobPriority?: number;
  /** H37.6: the background job's time limit in minutes, 0 = none. On runWorkflow: for the job it starts; on an Input
   * block: for every background job of this canvas. Default 60. */
  jobTimeLimitMin?: number;
  /** Save file: the name (may use {{date}} and {{question}}) and the format. */
  format?: SaveFormat;
  /** Image: size, steps, guidance, LoRA (ComfyUI), and what not to draw. */
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  lora?: string;
  loraStrength?: number;
  /** More LoRAs after `lora` (style, lighting, detail…), chained in this order. */
  loras?: { name: string; strength?: number }[];
  negative?: string;
  /** Image block: the folder under HiveMind/ in ComfyUI's output (e.g. "DM/characters"); empty = the workflow's name. */
  saveFolder?: string;
  /** Home Assistant: read entity states, or call a service. (The haDirect block uses only "state" and "service".) */
  /** devices: list the house's devices (what can be switched, opened, locked …) with their names and states, for a model to pick from. */
  haOp?: 'state' | 'service' | 'assist' | 'devices';
  /** Home Assistant service: answer with one short spoken sentence of the new state ("Kitchen lamp is off now."). */
  haShort?: boolean;
  /** Home Assistant "My devices": a plain on/off/open/close command for a clearly named device goes straight to the
   * Home Assistant block after it (no model); otherwise to the model branch. */
  haDirect?: boolean;
  /** Home Assistant Assist: the language of the sentence (en, nl, …). */
  haLanguage?: string;
  /** Home Assistant: entity ids to read (comma or newline separated; templates allowed). */
  entities?: string;
  /** Home Assistant: the service to call, e.g. "light.turn_on". */
  service?: string;
  /** Webhook: where to send it, and how. Discord: the channel's webhook URL. */
  url?: string;
  method?: HttpMethod;
  /** Webhook: one "Name: value" per line. */
  headers?: string;
  /**
   * Webhook body, Home Assistant service data (JSON) or Discord message.
   * {{input}}, {{question}} and {{inputs}} are filled in (JSON-escaped when the template is JSON).
   */
  body?: string;
  /** Project blocks: the project's id, or a template such as {{vars.project}} (empty: vars.project). */
  project?: string;
  /** Read project: which files to read (globs, one per line or comma separated; default *.html, *.css, *.js, *.md). */
  globs?: string;
  /** Read project: at most this many characters of file contents (default 60,000). */
  budget?: number;
  /** Read project: only read the files named in the text wired in (a plan, a list of paths). */
  onlyNamed?: boolean;
  /** Write files: overwrite existing files (default), only add new ones, or leave existing ones for a Pause block to show. */
  writeMode?: 'overwrite' | 'new' | 'ask';
  /** Write files: an answer without files is fine (a reviewer that found nothing to fix). */
  optionalWrite?: boolean;
  /** Git: what to do, the commit message (template) and, for a pull request, the branch to push to. */
  gitAction?: 'commit' | 'push' | 'commitPush' | 'pull' | 'pr' | 'create';
  /** Git create (H23): the new repo's name (default: from the project name) and whether it is public (default private;
   * a Pause before it answered "public" makes it public too). */
  repoName?: string;
  repoPublic?: boolean;
  message?: string;
  branch?: string;
  /** Build: the npm script to run (default "build") and the folder it writes (default dist, else build). */
  script?: string;
  outDir?: string;
  /** Build: a failed build passes "BUILD FAILED" and its log on (so blocks after it can look the error up and fix it). */
  buildFailOk?: boolean;
  /** Build: a project without package.json passes ("nothing to build") instead of failing. */
  buildOptional?: boolean;
  /** Pause: the title and message shown while it waits (templates), and what happens when nobody answers in time. */
  title?: string;
  timeoutMinutes?: number;
  onTimeout?: 'continue' | 'reject' | 'stop';
  /** For each: at most this many items (default 50). */
  maxItems?: number;
  /** Deep search: sites read per round (default 5), at most this many sites in all (default 15), at most this many rounds (default 4). */
  pageBatch?: number;
  maxPages?: number;
  maxRounds?: number;
  /**
   * Deep search inside a For each (the For each wired in next to the search words): the item is looked up itself: its
   * Wikipedia page and the best other site (R276).
   */
  itemPages?: boolean;
  /** For each: this many items side by side (default 1, at most 4). */
  atOnce?: number;
  /** Skills (LLM, Review, Judge): fixed skills by name, "auto": the model's own pick from the list, or "force": the named skills first, a reminder, and one check of the answer. */
  skills?: string[];
  skillMode?: 'off' | 'fixed' | 'auto' | 'force';
  /** Skill block: read (your skills, the named one whole) or save (the text wired in becomes a skill). */
  skillOp?: 'read' | 'save';
  /** Skill block: which skill (template; default: the one the request names). */
  skillName?: string;
}

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** R302: the languages to choose from in Settings → Voice → Languages I speak. */
export const SPOKEN_LANGUAGES: Record<string, string> = {
  en: 'English', nl: 'Dutch', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', tr: 'Turkish', pl: 'Polish', ru: 'Russian', uk: 'Ukrainian', ar: 'Arabic', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', sv: 'Swedish', da: 'Danish', no: 'Norwegian',
};

/** Voice settings (GET/PUT /api/settings/voice); keys are never sent back. */
export interface VoiceSettings {
  /**
   * Speech to text engine: a server (OpenAI-compatible), the built-in whisper.cpp (CPU), or the built-in fast engine
   * (faster-whisper in the voice worker: the model stays loaded, GPU when it has room).
   */
  sttEngine?: 'server' | 'builtin' | 'fast';
  /** Speech to text: an OpenAI-compatible server with /audio/transcriptions (Groq, OpenAI, speaches / faster-whisper). */
  sttUrl?: string;
  sttModel?: string;
  /** e.g. "en", "nl": always this one; empty = detect among `languages`. */
  sttLanguage?: string;
  /** R302: "Languages I speak" (codes of SPOKEN_LANGUAGES, default en + nl): speech is only heard in these. */
  languages?: string[];
  hasSttKey: boolean;
  /** Ready to transcribe (a server address is set, or the built-in engine has a downloaded model). */
  sttReady: boolean;
  /** Built-in speech-to-text (whisper.cpp) ships in this build. */
  builtinStt?: boolean;
  /** The built-in Whisper model chosen to use (one at a time). */
  whisperModel?: string;
  /** The fast engine (faster-whisper) ships in this build, and its chosen model. */
  fastStt?: boolean;
  fastWhisperModel?: string;
  /**
   * With the built-in (whisper.cpp) engine: a faster-whisper model tried first on the GPU (float16) when there is one
   * with room; downloaded on first use. "off" = never. whisper.cpp stays the fallback.
   */
  sttGpuModel?: string;
  /** Extra words for speech to text to spell right (names), comma separated; added to sttWordsDefault. */
  sttWords?: string;
  sttWordsDefault?: string[];
  /** Text to speech: the browser's own voices, or an OpenAI-compatible /audio/speech server (OpenAI, Kokoro, Piper). */
  ttsMode: 'browser' | 'server' | 'builtin';
  ttsUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  hasTtsKey: boolean;
  /** Voices for apps: a name an app asks for ("jarvis") → a voice of the speech server. */
  appVoices: Record<string, string>;
  /** The image has the built-in voice (Kokoro inside HiveMind), and its voices. */
  builtinTts?: boolean;
  builtinVoices?: string[];
}

/** Home Assistant connection (GET/PUT /api/settings/homeassistant); the token is never sent back. */
export interface HomeAssistantSettings {
  url?: string;
  hasToken: boolean;
}

export const SAVE_FORMATS = ['auto', 'md', 'txt', 'html', 'json', 'csv', 'code'] as const;
export type SaveFormat = (typeof SAVE_FORMATS)[number];

/** A file a block wrote to the files folder (outputs/…). */
export interface OutputFile {
  path: string;
  kind: 'image' | 'text' | 'html' | 'pdf' | 'other';
}

export const SEARCH_SOURCES = ['wikipedia', 'duckduckgo', 'brave', 'tavily', 'searxng'] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];

/** Web search settings (GET/PUT /api/settings/search); keys are never sent back, only whether they exist. */
export interface SearchSettings {
  source: SearchSource;
  wikiLang: string;
  searxngUrl?: string;
  hasBraveKey: boolean;
  hasTavilyKey: boolean;
}

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
}

export interface CanvasGraph {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

export interface Canvas extends CanvasGraph {
  /** Installed (and kept up to date) by an app, e.g. "hivebot"; editing it here can stop that. */
  managedBy?: string;
  id: string;
  name: string;
  description?: string;
  updatedAt: string;
  /** Everyone (also viewers) can use it in Use mode and through the API. */
  shared?: boolean;
  /** Yours to edit; false for a canvas someone else shared. */
  mine?: boolean;
  /** Who shared it (only for canvases of others). */
  ownerName?: string;
  /** The folder it is filed in (Open… groups by it); left out: sorted by its name, see folderOf(). */
  folder?: string;
  /** Unlock mode: only shown to its owner while unlock mode is on; uses the hidden memory. */
  hidden?: boolean;
}

/** App ids as people write them. */
const APP_FOLDERS: Record<string, string> = { hivebot: 'HiveBot', dungeonmind: 'DungeonMind' };

/**
 * The folder a workflow shows under in Open…: its own folder, else its app's ("hivebot" → HiveBot), else one
 * guessed from its name (HiveBot ·…, Site…, Software…, Research…, DungeonMind…, Colibri…), else Other.
 */
export function folderOf(c: { name: string; folder?: string | null; managedBy?: string | null }): string {
  const own = c.folder?.trim();
  if (own) return own;
  if (c.managedBy) return APP_FOLDERS[c.managedBy.toLowerCase()] ?? c.managedBy;
  const n = c.name.trim();
  if (/^hivebot\b|hivebot character/i.test(n)) return 'HiveBot';
  if (/^(site|website|landing)\b/i.test(n)) return 'Websites';
  if (/^software\b/i.test(n)) return 'Software';
  if (/^(deep research|research)\b/i.test(n)) return 'Research';
  if (/^(dungeonmind|dnd)\b/i.test(n)) return 'DungeonMind';
  if (/^colibri\b/i.test(n)) return 'Colibri';
  return 'Other';
}

/** Workflows grouped by folder: folders A–Z with "Other" last, workflows A–Z inside. */
export function groupByFolder<T extends { name: string; folder?: string | null; managedBy?: string | null }>(list: T[]): { folder: string; items: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const c of list) {
    const f = folderOf(c);
    groups.set(f, [...(groups.get(f) ?? []), c]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a.localeCompare(b)))
    .map(([folder, items]) => ({ folder, items: items.sort((a, b) => a.name.localeCompare(b.name)) }));
}

// ---- Providers ----

export const PROVIDER_KINDS = ['ollama', 'openai', 'anthropic', 'comfyui', 'decision'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** Presets fill in base URL and defaults; "openai" kind covers every OpenAI-compatible API. */
export interface ProviderPreset {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  needsKey: boolean;
  /** Has a free tier or free models. */
  free: boolean;
  /** Runs on local hardware: jobs are queued one at a time per host. */
  local: boolean;
  keyUrl?: string;
  note?: string;
  /** Step by step: where to get the key (shown next to the key field). */
  steps?: string[];
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'ollama', kind: 'ollama', name: 'Ollama', baseUrl: 'http://localhost:11434', needsKey: false, free: true, local: true, note: 'Local models on your own GPU.' },
  { id: 'openrouter', kind: 'openai', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, free: true, local: false, keyUrl: 'https://openrouter.ai/keys', note: 'Free key gives the ":free" models (20 requests/min, 50/day).' },
  { id: 'groq', kind: 'openai', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, free: true, local: false, keyUrl: 'https://console.groq.com/keys', note: 'Free tier, very fast.' },
  { id: 'gemini', kind: 'openai', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, free: true, local: false, keyUrl: 'https://aistudio.google.com/apikey', note: 'Free tier via Google AI Studio.' },
  { id: 'huggingface', kind: 'openai', name: 'Hugging Face (Inference Providers)', baseUrl: 'https://router.huggingface.co/v1', needsKey: true, free: true, local: false, keyUrl: 'https://huggingface.co/settings/tokens', note: 'Hundreds of open models (Qwen, Llama, DeepSeek…) with one token; a small free monthly credit, then pay per use. Good as a teacher for Generate examples.' },
  { id: 'openai', kind: 'openai', name: 'OpenAI (ChatGPT)', baseUrl: 'https://api.openai.com/v1', needsKey: true, free: false, local: false, keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'anthropic', kind: 'anthropic', name: 'Anthropic (Claude)', baseUrl: 'https://api.anthropic.com', needsKey: true, free: false, local: false, keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'opencode-zen', kind: 'openai', name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/inference/openai/v1', needsKey: true, free: false, local: false, keyUrl: 'https://opencode.ai/auth', note: 'Paid models only; Zen free models only work inside the OpenCode app.' },
  {
    id: 'opencode-go',
    kind: 'openai',
    name: 'OpenCode Go',
    // opencode.ai/docs/go: Go serves its models under /inference/go; Chat Completions at /inference/go/openai/v1.
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    needsKey: true,
    free: false,
    local: false,
    keyUrl: 'https://opencode.ai/console',
    note: 'Your OpenCode Go subscription (Kimi, DeepSeek, Qwen …), from its monthly allowance. Outside the OpenCode app Go works with an API key from your OpenCode Console: there is no sign-in button for other apps.',
    steps: [
      'Sign in at opencode.ai/console with the account that has the Go subscription.',
      'Open the account menu → Account → Personal API keys, and click "Add API key".',
      'Pick the workspace with Go, give the key a name (e.g. HiveMind), click Create and copy the key.',
      'Paste it here and press Connect. HTTP 401 = the key is wrong; HTTP 403 = the workspace of this key has no Go subscription.',
    ],
  },
  { id: 'comfyui', kind: 'comfyui', name: 'ComfyUI (images)', baseUrl: 'http://localhost:8188', needsKey: false, free: true, local: true, note: 'Your own ComfyUI: its checkpoints become local image models for Image blocks.' },
  { id: 'colibri', kind: 'openai', name: 'Colibri (built in)', baseUrl: 'http://127.0.0.1:8790', needsKey: false, free: true, local: true, note: 'Optional. Very large mixture-of-experts models (35B–744B) inside HiveMind, read partly from disk: slow, for hard questions and overnight work, not chat. Turn it on in Settings → Colibri (admins), where it is explained.' },
  { id: 'custom', kind: 'openai', name: 'Custom (OpenAI-compatible)', baseUrl: '', needsKey: false, free: false, local: false },
  // Decision models: they don't chat, they answer typed questions with probabilities (Decide block, Auto model, Jev router).
  { id: 'typesafe', kind: 'decision', name: 'TypeSafe (Jev)', baseUrl: 'https://api.typesafe.ai', needsKey: true, free: false, local: false, keyUrl: 'https://console.typesafe.ai/keys', note: 'Jev decides in about 0.1 s for $0.042 per million input tokens; output is free.' },
  { id: 'openai-decisions', kind: 'decision', name: 'OpenAI Decisions', baseUrl: 'https://api.openai.com/v1', needsKey: true, free: false, local: false, keyUrl: 'https://platform.openai.com/api-keys', note: 'The Decisions API (gpt-6-luna): predicates, choices and scores.' },
  { id: 'colibri-decisions', kind: 'decision', name: 'Colibri decisions (built in)', baseUrl: 'http://127.0.0.1:8790', needsKey: false, free: true, local: true, note: "Colibri's models answer Decide blocks (Jev's /v1/systemone); comes with Colibri when it is turned on in Settings → Colibri." },
  { id: 'ollama-decisions', kind: 'decision', name: 'Ollama decision models', baseUrl: 'http://localhost:11434', needsKey: false, free: true, local: true, note: 'Nimble, Tev1, Clef on your own GPU (Ollama 0.35+: ollama pull nimble).' },
  { id: 'clef-cloud', kind: 'decision', name: 'Clef (Ollama cloud)', baseUrl: 'https://ollama.com', needsKey: true, free: false, local: false, keyUrl: 'https://ollama.com/settings/keys', note: 'Clef and Clef Flash (open weights) on ollama.com; they can also judge images.' },
];

/** A provider as the API returns it (never includes the key). */
export interface ProviderInfo {
  id: string;
  preset: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  hasKey: boolean;
  enabled: boolean;
  local: boolean;
  /** Local only: run this server's models at the same time instead of one by one. */
  parallel: boolean;
  /** Ollama only: run this server's models on the CPU (num_gpu 0), so they never wait for the GPU. */
  cpuOnly: boolean;
  shared: boolean;
}

/** One provider in an access profile: which of its models and LoRAs may be used ("dnd/*" globs, only * is special). */
export interface ProviderAccess {
  models: 'all' | string[];
  /** Default "none". */
  loras?: 'none' | 'all' | string[];
}

/**
 * Settings → Access: what a user (or an API token on top of its user) may use. A provider that is not listed may
 * not be used. "everything" is built in: admins always have it.
 */
export interface AccessProfile {
  id: string;
  name: string;
  /** Built in, not editable or deletable ("Everything"). */
  builtin?: boolean;
  providers: Record<string, ProviderAccess>;
  /** Rollout R1: this profile's runs never take a GPU place before this (1 first … 200); empty = as asked. */
  priority?: number;
  /** Rollout R1: at most this many runs per day (night work and robots not counted); empty = no limit. */
  dailyRuns?: number;
}

export const EVERYTHING_PROFILE = 'everything';
export const BASIC_PROFILE = 'basic';

/** GET /api/access (admins): the profiles, who has which, and the options. */
export interface AccessOverview {
  profiles: AccessProfile[];
  users: { id: string; username: string; role: 'admin' | 'user' | 'viewer'; profileId: string }[];
  /** profileId undefined: the token has what its user has. */
  tokens: { id: string; name: string; prefix: string; userId: string; username: string; profileId?: string }[];
  /** The profile new users get. */
  newUsers: string;
  /** Image blocks keep a copy in ComfyUI's output folder (off: ComfyUI only holds it in temp). */
  keepComfyCopy: boolean;
  /** Rollout R3b: minutes ComfyUI may sit idle before it is told to unload its models (0 = never). */
  comfyIdleFreeMin: number;
}

export interface ModelInfo {
  providerId: string;
  model: string;
  name: string;
  free: boolean;
  contextLength?: number;
  /** USD per 1M tokens, when the provider tells us. */
  price?: { input: number; output: number };
  /** "image" for models that make pictures (Image blocks), "decision" for decision models (Decide, Auto); text models leave it out. */
  kind?: 'image' | 'decision';
  /** Local models: size on disk and quantization. */
  sizeBytes?: number;
  quant?: string;
  modifiedAt?: string;
  /** The model can read pictures (Ollama's "vision" capability); left out when the provider doesn't say. */
  vision?: boolean;
  /** Ollama: the model's architecture family (qwen35, llama, gemma3, ...). */
  family?: string;
  /** Parameters as people say it ("400B", "1T A32B"): from the provider, or set by an admin for remote models. */
  params?: string;
  /** The model can call tools (Ollama's "tools" capability); left out when the provider doesn't say. */
  tools?: boolean;
}

/** Cloud and well-known model names that can read pictures, for providers that don't say (OpenAI, Gemini, Claude, OpenRouter). */
const VISION_NAMES = /gemini|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|chatgpt-4o|(^|\/)o[34](-|$)|claude|llava|bakllava|moondream|minicpm-v|gemma-?[34]|qwen[\d.]*-?vl|qwen3\.[56]|-vl\b|vision|pixtral|llama-?4|mistral-small-3|mistral-medium|grok-[234]|kimi-k2\.5|glm-4\.\dv|lfm[\d.]*-vl/i;
const NO_VISION_NAMES = /gpt-oss|embed|whisper|tts|coder|deepseek-r1|gpt-3\.5/i;

/** Whether a model reads pictures: what its provider says first, else its name. */
export function seesPictures(model: string, info?: { vision?: boolean }): boolean {
  if (info?.vision !== undefined) return info.vision;
  return VISION_NAMES.test(model) && !NO_VISION_NAMES.test(model);
}

/** A model currently held in memory by a local provider. */
export interface LoadedModel {
  model: string;
  /** R110: the GPU (or "CPU") an ollama-gpu-router server runs it on, e.g. "RTX 3080". */
  gpu?: string;
  /** Total memory in bytes, and the part in GPU VRAM. */
  sizeBytes: number;
  vramBytes: number;
  /** When the provider unloads it by itself (ISO time). */
  expiresAt?: string;
  /** The context size it was loaded with (Ollama /api/ps context_length). */
  contextLength?: number;
  /** Live runs using or waiting for this model. */
  runs?: { runId: string; canvasName?: string; state: 'waiting' | 'running' }[];
  /** Kept in RAM by HiveMind (H36.2a): loaded again when Ollama throws it out; reloads today and the last one (ms). */
  keptWarm?: { reloads: number; lastAt?: number; error?: string };
  /** R104: what loaded it ("Model test", "Chat “…”", "Workflow “…”", "API (/v1)", "Kept warm …") and when (ms). */
  loadedBy?: { by: string; at: number };
  /** R104: what used it last, when that is not what loaded it. */
  lastUsedBy?: { by: string; at: number };
  /** R107: a HiveMind desk model: kept loaded on the CPU on purpose (it plans every chat turn). */
  desk?: boolean;
}

/** GET /api/memory: one entry per local provider. */
export interface ProviderMemory {
  providerId: string;
  name: string;
  /** H36.3: all providers that point at this one server (one section per server, each model once). */
  usedBy?: string[];
  canUnload: boolean;
  models: LoadedModel[];
  error?: string;
  /** R110: the GPUs of an ollama-gpu-router server, with their free memory (also what other apps such as ComfyUI use). */
  gpus?: { name: string; freeBytes?: number; busy: boolean }[];
}

/** One AI server (a host:port) on a machine, with its live status (GET /api/machines). */
export interface MachineServer {
  providerId: string;
  name: string;
  kind: ProviderKind;
  preset: string;
  baseUrl: string;
  /** Ollama set to run on the CPU (num_gpu 0). */
  cpuOnly: boolean;
  /** Other providers pointing at this same server (e.g. an Ollama and its decision/CPU twin). */
  alsoUsedBy?: string[];
  /** The server answered a quick check; undefined for cloud providers (not probed). */
  reachable?: boolean;
  /** Why the check failed, when it did. */
  error?: string;
  /** Models held in RAM/VRAM right now (local AI servers that can tell). */
  loaded?: LoadedModel[];
  /** GPU memory where the server reports it (ComfyUI /system_stats). */
  gpu?: { freeBytes?: number; totalBytes?: number };
  /** R93: ollama-gpu-router — each route (GPU / CPU) with its models, and the last idle moves. */
  router?: RouterStatus;
}

/** R93: GET /router/status of ollama-gpu-router, as HiveMind shows it. */
export interface RouterStatus {
  idleMove: boolean;
  routes: { option: number; name: string; cpu: boolean; uuid?: string; freeBytes?: number; busy: boolean; /** Calls it answers now. */ calls?: number; models: { model: string; sizeBytes: number; vramBytes: number }[] }[];
  moves: { at: string; model: string; from: string; to: string; ok: boolean; why?: string }[];
}

/** A machine (one host) and the AI servers running on it (GET /api/machines). */
export interface Machine {
  /** The host the servers run on, e.g. "tower"; "cloud" groups the remote providers. */
  host: string;
  /** Friendly label ("This server" for localhost, otherwise the host). */
  label: string;
  /** Runs on the user's own hardware (vs. a cloud API). */
  local: boolean;
  servers: MachineServer[];
}

/** A model download into Ollama (GET /api/ollama/pulls). */
export interface PullJob {
  id: string;
  providerId: string;
  model: string;
  status: string;
  totalBytes?: number;
  doneBytes?: number;
  state: 'running' | 'done' | 'error' | 'cancelled';
  error?: string;
  startedAt: number;
  /** Failed or stopped: what is still on the disk. Missing: that Ollama's folder is not on this server. */
  leftBytes?: number;
}

export interface HfRepo {
  id: string;
  downloads: number;
  likes: number;
  updatedAt?: string;
}

export interface HfFile {
  file: string;
  /** Quant tag Ollama understands, e.g. Q4_K_M. */
  quant: string;
  sizeBytes?: number;
  /** What to pull in Ollama: hf.co/<repo>:<quant> */
  pullName: string;
  /** Split GGUF files can't be pulled by Ollama. */
  split: boolean;
}

/** A model family in the ollama.com library (GET /api/ollama/library). */
export interface OllamaLibraryModel {
  name: string;
  description: string;
  /** e.g. vision, tools, thinking, embedding, cloud */
  capabilities: string[];
  /** Parameter sizes it comes in, e.g. 4b, 27b */
  sizes: string[];
  downloads: number;
  /** Only runs on ollama.com's cloud, nothing to download. */
  cloudOnly: boolean;
  /** Last update on ollama.com (library list only). */
  updatedAt?: string;
}

/** One downloadable version of a library model. */
export interface OllamaTag {
  tag: string;
  sizeBytes: number;
  context?: string;
  input?: string;
}

/** A suggested download: model:size with its (estimated) size. */
export interface OllamaPick {
  pullName: string;
  name: string;
  size: string;
  description: string;
  capabilities: string[];
  downloads: number;
  /** Popularity weighted by how recent the model is; higher = recommend first. */
  score: number;
  estBytes: number;
}

/** An entry of the Problems tab. */
export interface Problem {
  id: number;
  at: string;
  source: 'server' | 'crash' | 'run' | 'provider' | 'web' | 'voice';
  /** R219: problem = something failed (red, counts for the badge); notice = normal work (orange, never counted). Old servers: missing = problem. */
  level?: 'problem' | 'notice';
  message: string;
  detail?: string;
  runId?: string;
  seen: boolean;
  /** R57: archived (out of the list, shown in the Archived view). */
  archived?: boolean;
  /** R355: when the outside program got its answer after all (green, not counted). */
  solvedAt?: string | null;
}

// ---- Decisions (Jev and friends) ----

export const DECISION_TYPES = ['noul', 'choice', 'score', 'box'] as const;
/** noul = yes/no (a probability), choice = pick one option, score = a level on a scale, box = where in an image. */
export type DecisionType = (typeof DECISION_TYPES)[number];

/** One question of a Decide block, as edited in the inspector. */
export interface DecideQuestion {
  /** Its name: the answer comes back under it ("spam", "wants"). */
  name: string;
  type: DecisionType;
  instructions: string;
  /** choice: the options (name → description; description may be empty). */
  options?: { name: string; description?: string }[];
  /** score: levels from lowest to highest. */
  levels?: string[];
  /** choice: the option to take when the model is unsure (under the threshold) and there is no "fallback" branch. */
  safe?: string;
}

/** LLM block "Auto (Jev router)": a decision model picks which of these models answers. */
export interface AutoModel {
  decider?: ModelRef;
  local?: ModelRef;
  small?: ModelRef;
  medium?: ModelRef;
  large?: ModelRef;
}

export const AUTO_TIERS = ['local', 'small', 'medium', 'large'] as const;
export type AutoTier = (typeof AUTO_TIERS)[number];

/** What each size means to the decision model (from the Jev guide's router, plus a local tier). */
export const AUTO_TIER_TEXT: Record<AutoTier, string> = {
  local: 'Private or simple: personal or home questions and quick lookups that should stay on this machine',
  small: 'Trivial: arithmetic, short facts, greetings, one-line rewrites',
  medium: 'Everyday: explanations, summaries, short creative writing, simple code',
  large: 'Hard: math proofs, multi-step reasoning, finding and fixing bugs in code, long or subtle analysis',
};

/** One answered question, as the block shows it (bars per option). */
export interface DecisionView {
  name: string;
  type: DecisionType | 'refusal';
  /** noul: probability of yes. */
  p?: number;
  /** choice: the pick; score: the most likely level. */
  pick?: string;
  /** Option or level → probability. */
  probabilities?: Record<string, number>;
  /** score: the probability-weighted level (0 = lowest). */
  score?: number;
  levels?: string[];
  /** box: edges as fractions of the image (0-1 from the top-left). */
  box?: { top: number; bottom: number; left: number; right: number };
  confidence?: number;
}

/** node_progress.decision: what a decision model answered (bars on the block, also in replay). */
export interface DecisionEvent {
  model: string;
  ms: number;
  answers: DecisionView[];
  threshold?: number;
  /** The branch / tier it led to ("yes", "promote", "medium: gemini-…"). */
  route?: string;
  /** box questions: the image that was judged (files folder path). */
  image?: string;
}

// ---- Run events ----
// Every UI animation is driven by these; replay = feeding stored events again.

export type RunEventType =
  | 'run_start'
  | 'node_queued'
  | 'model_loading'
  /** The model produced its first output: loading (if any) is over. */
  | 'model_ready'
  | 'node_start'
  | 'token'
  /** Reasoning text of thinking models, streamed separately from the answer. */
  | 'thinking'
  | 'node_done'
  /** A short status line from inside a block, e.g. "Round 2 of 3" or "Searching Wikipedia". */
  | 'node_progress'
  /** The block did not run: a Router chose another branch. */
  | 'node_skipped'
  /** A Pause block waits for a person (pause holds what it shows); resumed when they answer. */
  | 'paused'
  | 'resumed'
  /** A sayNow block: a short line to send to the robot at once (H12), while the run keeps going. */
  | 'say'
  /** The Output block's answer, emitted the moment it is ready, so a client can reply before the tail blocks finish (H12). */
  | 'answer'
  | 'run_done'
  | 'error';

export interface RunEvent {
  type: RunEventType;
  runId: string;
  seq: number;
  ts: number;
  nodeId?: string;
  nodeType?: NodeType;
  /** node_done: the block's label, or its id when it has none. */
  label?: string;
  model?: string;
  /** token: the new text piece. node_done: the full output. */
  text?: string;
  /** token: this piece starts the block's text over (a corrected answer replaces what was shown). */
  replace?: boolean;
  /** Output tokens so far (token) or total (node_done). */
  tokens?: number;
  inputTokens?: number;
  tokensPerSec?: number;
  /** USD, when known. */
  cost?: number;
  elapsedMs?: number;
  error?: string;
  /** run_start: the graph that runs. */
  graph?: CanvasGraph;
  question?: string;
  /** run_done: final answer text. */
  final?: string;
  /** node_start: the model runs on local hardware (Ollama). */
  local?: boolean;
  /** model_loading: how long loading should take (from this model's last real load, or estimated from its size). */
  expectedMs?: number;
  estimated?: boolean;
  /** model_loading / node_done: model size in memory. */
  sizeBytes?: number;
  /**
   * model_ready: the model was already in memory, no loading needed. A second model_ready with warm: false and loadMs
   * follows when the provider had to load it after all (Ollama with another context size).
   */
  warm?: boolean;
  /** node_done: real load time reported by the provider. */
  loadMs?: number;
  /** node_done: from the block's start to its first word (thinking included). */
  firstTokenMs?: number;
  /** node_done: the block answered with its quick fallback model, because the GPU was busy; fallbackFor = its own model. */
  fallback?: boolean;
  fallbackFor?: string;
  /** node_progress: what the block is doing right now. */
  note?: string;
  /** node_progress of an Agent block (H37.4): which step it is on and what it does. */
  agent?: AgentStep;
  /** say (H37.9): tell the owner at once, even while something else is being said. */
  urgent?: boolean;
  /** node_progress: a decision model's answer, for the probability bars. */
  decision?: DecisionEvent;
  /** node_done / run_done: files the block (or the whole run) wrote. */
  files?: OutputFile[];
  status?: RunStatus;
  /**
   * node_done of a block that called a chat model: exactly what its last call sent. Stored with the run, left out
   * of the events the API returns; GET /api/runs/:id?inputs=1 shows it per block (NodeOutput.messages).
   */
  sent?: SentCall;
  /** paused: what the Pause block shows and asks. */
  pause?: PauseInfo;
  /** resumed: what the person chose. */
  action?: PauseAction;
}

export type PauseAction = 'continue' | 'reject' | 'stop';

/** H37.4: an Agent block's step, in its node_progress event and in a job's progress. maxSteps null = no limit. */
export interface AgentStep {
  step: number;
  maxSteps: number | null;
  tool: string;
  /** A short readable line: "testing the site in the browser". */
  doing: string;
}

/** What a paused run shows: the block, its title and message, and what came into it. */
export interface PauseInfo {
  nodeId: string;
  title: string;
  message?: string;
  /** The text wired into the block; Continue may send an edited version on. */
  input: string;
  /** Files a Write files block changed before it, with a diff each. */
  changes?: FileChange[];
  /** The project's live preview (runs that build a site). */
  previewUrl?: string;
  projectId?: string;
  /** When nobody answers: what happens, and when (ms since epoch). */
  timeoutAt?: number;
  onTimeout?: PauseAction;
  /** An agent's question: any text is an answer, not only yes or no. */
  anyAnswer?: boolean;
}

/** POST /api/runs/:id/resume body. */
export interface ResumeRequest {
  action: PauseAction;
  /** Continue: the edited text, sent on instead of the input. */
  text?: string;
  /** Reject: why; sent out to the "rejected" branch. */
  comment?: string;
}

/** One file a Write files block (or the editor) changed. */
export interface FileChange {
  path: string;
  status: 'added' | 'changed' | 'deleted' | 'skipped';
  added: number;
  removed: number;
  /** A unified diff (capped). */
  diff?: string;
}

// ---- Projects (folders with files that stay, e.g. a website) ----

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  owner?: string;
  githubRepo?: string;
  githubBranch?: string;
  createdAt: string;
  updatedAt: string;
  files: number;
  sizeBytes: number;
  /** A folder of another app (e.g. T3 Code's /projects/x) opened in place: HiveMind never deletes it. */
  outside?: string;
  /** GET /api/projects: the project folder this user put it in (each user sorts their own list). */
  folderId?: string;
  /** GET /api/projects: the start of its README.md (for search and the cards). */
  description?: string;
  /** Online: its preview opens for anyone with the link. Offline (default): only for people logged in to HiveMind. */
  online?: boolean;
  /** GET /api/projects: this user archived it (R57): shown only under "Archived" until restored. */
  archived?: boolean;
  /** R65: made by an unlocked chat: private (only its owner, with unlock mode on), never online. */
  hidden?: boolean;
  /** R81: a chat made it on its own (not asked for): listed under "Chat-made projects". Absent: the user's own project. */
  madeBy?: 'chat';
  /** R81: the chat that made it. */
  chatId?: string;
}

/** A folder on the Projects page to group projects in (per user; GET /api/project-folders). */
export interface ProjectFolder {
  id: string;
  name: string;
  createdAt: string;
}

export interface ProjectFile {
  path: string;
  size: number;
  modified: string;
  /** Text files open in the editor. */
  text: boolean;
}

/** GET /api/projects/:id/history: what each run (or edit) changed. */
export interface ProjectChange {
  id: number;
  at: string;
  runId?: string;
  source: string;
  changes: FileChange[];
}

export interface BuildResult {
  ok: boolean;
  /** The last 200 lines. */
  log: string;
  outDir?: string;
  ms: number;
}

/** Settings → GitHub (per user); the token is never sent back. */
export interface GithubSettings {
  hasToken: boolean;
  /** The token's last four characters. */
  last4?: string;
  login?: string;
  authorName?: string;
  authorEmail?: string;
}

export interface GitStatus {
  repo?: string;
  branch?: string;
  connected: boolean;
  /** Uncommitted changes (porcelain lines). */
  changes: string[];
  ahead: number;
  lastCommit?: { sha: string; message: string; at: string };
}

// ---- Skills (a folder with SKILL.md, like Claude skills) ----

export interface Skill {
  id: string;
  name: string;
  description: string;
  shared: boolean;
  mine: boolean;
  owner?: string;
  files: { path: string; size: number }[];
  sizeBytes: number;
  updatedAt: string;
  /** Unlock mode: a locked skill (only shown while unlocked, only used by hidden workflows). */
  hidden?: boolean;
}

/** One chat model call as it was sent. */
export interface SentCall {
  providerId: string;
  model: string;
  messages: { role: 'system' | 'user' | 'assistant'; content: string; images?: string[] }[];
}

export type RunStatus = 'running' | 'paused' | 'done' | 'error' | 'cancelled';

/** One block's result in GET /api/runs/:id → outputs, keyed by label (or id; duplicates get "#2", "#3"). */
export interface NodeOutput {
  nodeId: string;
  type: NodeType;
  text: string;
  /** Only with GET /api/runs/:id?inputs=1, for blocks that called a chat model: the model and the exact messages of its last call. */
  providerId?: string;
  model?: string;
  messages?: SentCall['messages'];
}

/** POST /api/runs body. */
export interface RunRequest {
  question?: string;
  /** Run a saved canvas (yours or a shared one). */
  canvasId?: string;
  /** Run this graph (your own canvas as on screen, or an ad-hoc one). */
  graph?: CanvasGraph;
  /** Named values for {{vars.name}} in prompts, memory keys, file names and webhooks: at most 64 keys ([a-zA-Z0-9_]{1,40}), 1 MB in total. */
  vars?: Record<string, string>;
  /** This run only: the model of a block (by node id), or of every AI model block ("*"); a node id wins over "*". */
  models?: Record<string, ModelRef>;
  /** Cancel the run when nobody has followed /api/runs/:id/events for 30 seconds (also from the start, for a client that never connects). */
  cancelWhenAlone?: boolean;
  /** GPU priority, 1 (runs first) … 200, default 100: when a local GPU is busy, the waiting run with the lowest number goes next. */
  priority?: number;
}

export interface RunSummary {
  id: string;
  canvasId?: string;
  canvasName?: string;
  question: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  final?: string;
  cost?: number;
  /** Who or what started it: "Screen", "API: <token>", "/v1: <token>", "Schedule", "Batch". */
  source?: string;
  /** GPU priority it ran at (1 = first … 200). */
  priority?: number;
}

/** Settings → Run limits (GET/PUT /api/settings/run-limits). */
export interface RunLimits {
  /** Every model call: at most this many seconds once it holds the GPU (all providers). */
  maxSeconds: number;
  /** Local models, for blocks without their own maxTokens. */
  maxTokens: number;
  /** Local models, for blocks without their own numCtx. */
  numCtx: number;
}

/** GET /api/activity/running: one block of a live run that is waiting for or using a model. */
export interface ActiveBlock {
  nodeId: string;
  label: string;
  providerId?: string;
  model?: string;
  state: 'waiting' | 'running';
  startedAt: number;
  tokens: number;
  /** Waiting: who holds the GPU now ("DungeonMind: chronicler"). */
  waitingBehind?: string;
}

export interface ActiveRun {
  runId: string;
  canvasId?: string;
  canvasName?: string;
  /** Who started it (see RunSummary.source). */
  source: string;
  owner: string;
  mine: boolean;
  startedAt: number;
  /** GPU priority (1 = first … 200): which waiting run takes a shared GPU next. */
  priority?: number;
  /** The first 200 characters of the question. */
  question: string;
  blocks: ActiveBlock[];
  /** Pause blocks waiting for a person. */
  paused?: PauseInfo[];
  /** R189: the chat that started it (a run_workflow call or a robot job): Activity shows it under that chat. */
  chat?: { kind: 'chat' | 'hivebot'; id: string };
  /** R189: the background job this run is (robot jobs, workflows a chat started). */
  job?: { id: string; character?: string; title?: string };
}

/** R189: a chat answer being written now (Activity): own chats and HiveBot chats. */
export interface ActiveChat {
  kind: 'chat' | 'hivebot';
  chatId: string;
  title: string;
  /** The HiveBot character that answers (HiveBot chats). */
  character?: string;
  /** What it does now: the running tool step, else the agent's phase, else "writing". */
  step: string;
  startedAt: number;
}

export interface ActiveTraining {
  id: string;
  name: string;
  base: string;
  state: string;
  owner: string;
  startedAt: string;
  /** "heretic": uncensoring a model (Models → Uncensoring models), not a training job. */
  kind?: 'heretic';
  /** 0-100, when the job knows it. */
  pct?: number;
}

export interface ActivityRunning {
  runs: ActiveRun[];
  training: ActiveTraining[];
  /** /v1 calls straight to a model (coding agents like T3 Code) that are going on now. */
  apiCalls?: LiveApiCall[];
  /** R189: the caller's own chat answers going on now (hidden chats only while unlock mode is on). */
  chats?: ActiveChat[];
}

/** One /v1 model call going on now: what it is doing, how far it is, how fast. */
export interface LiveApiCall {
  id: number;
  token: string;
  user?: string;
  model: string;
  startedAt: number;
  /** One of these, or the place in the line of outside programs in words (R353). */
  state: 'waiting for the GPU' | 'loading the model' | 'reading the prompt' | 'thinking' | 'writing' | 'calling a tool' | (string & {});
  promptTokens?: number;
  tokens: number;
  tokensPerSec?: number;
  /** The last ~300 characters it wrote (or thought). */
  text: string;
  toolCalls: string[];
  tools: number;
}

/** GET /api/activity/calls: one API request made with a token (kept in memory, the last 1,000). */
export interface ApiCall {
  at: number;
  token: string;
  user?: string;
  method: string;
  /** The route pattern ("/api/runs/:id"), never the URL itself. */
  route: string;
  status: number;
  ms: number;
  runId?: string;
  canvasName?: string;
  /** /v1: the model (or canvas) it asked for, and what came back. */
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  tokensPerSec?: number;
  firstTokenMs?: number;
  toolCalls?: string[];
  finish?: string;
  /** A failed call: why (the error it got). */
  error?: string;
}

// ---- Templates ----

export const JUDGE_SYSTEM =
  'You are the judge. Below are answers from several AI models to the same question. ' +
  'Compare them, keep the correct and best parts, fix mistakes, and write one final clear answer. ' +
  'Briefly mention where models disagreed.';

export const REVIEW_SYSTEM =
  'You review anonymous answers from other AI models to the same question. ' +
  'For each answer, point out mistakes and strong points in a few lines, then give a ranking from best to worst.';

/** The classic council: question → N models → judge → output. */
export function councilGraph(models: ModelRef[], judge: ModelRef, withReview = false): CanvasGraph {
  const nodes: CanvasNode[] = [
    { id: 'q', type: 'input', label: 'Question', position: { x: 0, y: 200 }, config: {} },
  ];
  const edges: CanvasEdge[] = [];
  models.forEach((m, i) => {
    const id = `m${i + 1}`;
    nodes.push({ id, type: 'llm', label: m.model, position: { x: 300, y: i * 160 }, config: { model: m } });
    edges.push({ id: `q-${id}`, source: 'q', target: id });
  });
  let judgeInputs = models.map((_, i) => `m${i + 1}`);
  if (withReview) {
    nodes.push({ id: 'r', type: 'review', label: 'Review', position: { x: 600, y: 200 }, config: { model: judge } });
    judgeInputs.forEach((id) => edges.push({ id: `${id}-r`, source: id, target: 'r' }));
    judgeInputs = [...judgeInputs, 'r'];
  }
  nodes.push({ id: 'j', type: 'judge', label: 'Judge', position: { x: 900, y: 200 }, config: { model: judge } });
  judgeInputs.forEach((id) => edges.push({ id: `${id}-j`, source: id, target: 'j' }));
  nodes.push({ id: 'out', type: 'output', label: 'Final answer', position: { x: 1200, y: 200 }, config: {} });
  edges.push({ id: 'j-out', source: 'j', target: 'out' });
  return { nodes, edges };
}

// ---- Datasets (training data for every kind of model) ----

export const DATASET_KINDS = ['text', 'image', 'decision', 'voice'] as const;
export type DatasetKind = (typeof DATASET_KINDS)[number];

/** Where an example came from. */
export type DatasetSource = 'lab' | 'thumbs' | 'upload' | 'generated' | 'block' | 'manual' | 'huggingface';

export interface Dataset {
  id: string;
  name: string;
  kind: DatasetKind;
  description?: string;
  /** System prompt every text example is trained with (e.g. the DM rules); a decision dataset's question (DecisionSpec JSON). */
  system?: string;
  createdAt: string;
  items: number;
  /** Examples waiting for review (they are not trained on until accepted). */
  pending: number;
  /** R185: where the examples come from, in words (GET /api/datasets/overview only). */
  origin?: DatasetOrigin;
}

/** R185: a dataset's origin and what it is good for, in plain words. */
export interface DatasetOrigin {
  group: 'text' | 'pictures' | 'voices' | 'decisions';
  /** One line per source: "👍 on answers in chats: 12". */
  from: string[];
  /** Newest example (UTC, "YYYY-MM-DD HH:MM:SS"). */
  lastAt?: string;
  uses: string;
  /** What is missing to train with it, and how to get it. */
  missing?: string;
  /** Extra explanation (e.g. who fills it). */
  note?: string;
  /** The Lab tab "Train with this" opens. */
  trainIn: 'build' | 'pictures' | 'voices' | 'model';
  ready: boolean;
}

/**
 * The question a decision dataset teaches (kept as JSON in the dataset's "system" field; an example may carry its
 * own). choice: option key → description; score: levels low → high; noul: yes/no (answers "true" / "false").
 */
export interface DecisionSpec {
  question: string;
  type: 'choice' | 'noul' | 'score';
  options?: Record<string, string> | string[];
}

export function parseDecisionSpec(text?: string | null): DecisionSpec | undefined {
  if (!text?.trim()) return;
  try {
    const s = JSON.parse(text) as Partial<DecisionSpec>;
    if (typeof s.question !== 'string' || !s.question.trim() || !['choice', 'noul', 'score'].includes(s.type as string)) return;
    return { question: s.question, type: s.type!, ...(s.options && { options: s.options }) };
  } catch {
    return;
  }
}

/** The option keys an answer must be one of: noul "true"/"false", score "0".."n-1", choice its keys. */
export function decisionKeys(spec: DecisionSpec): string[] {
  if (spec.type === 'noul') return ['true', 'false'];
  if (spec.type === 'score') return (Array.isArray(spec.options) ? spec.options : []).map((_, i) => String(i));
  return Object.keys(spec.options && !Array.isArray(spec.options) ? spec.options : {});
}

export interface DatasetItem {
  id: number;
  input: string;
  output: string;
  system?: string;
  /** Pictures or audio in the files folder (image / voice datasets). */
  files?: string[];
  source: DatasetSource;
  /** null = ok; pending examples wait for review; rejected ones are never trained on. */
  review?: 'pending' | 'accepted' | 'rejected';
  at: string;
}

// ---- Datasets: import from Hugging Face (POST /api/datasets/:id/import…) ----

/** Presets that turn a known dataset shape into examples. */
export type HfImportPreset = 'fireball' | 'chat';

/** Which columns go into which field; several columns in one field are joined with a blank line. */
export interface HfImportMap {
  input: string[];
  output: string[];
  system?: string[];
}

/** POST /api/datasets/:id/import/preview. */
export interface HfImportPreview {
  /** Always owner/name, also when a full link was sent. */
  repo: string;
  /** null: the dataset lists no license. */
  license: string | null;
  gated: boolean;
  /** The dataset is gated and HiveMind has no Hugging Face token: nothing could be read. */
  needsToken: boolean;
  /** rows: Hugging Face's rows API; files: the repo's own JSONL / JSON / CSV files; null when nothing was read. */
  route: 'rows' | 'files' | null;
  files: number | null;
  rows: number | null;
  columns: string[];
  sample: Record<string, unknown>[];
  preset: HfImportPreset | null;
  /** Examples from this repo already in the dataset (the next import continues after them). */
  imported: number;
  /** An import into this dataset that is still running. */
  running: string | null;
}

/** GET /api/datasets/import/:jobId. */
export interface HfImportJob {
  id: string;
  datasetId: string;
  repo: string;
  state: 'running' | 'done' | 'stopped' | 'failed';
  /** New examples written by this import. */
  done: number;
  /** null when it isn't known up front (the repo's own files). */
  total: number | null;
  skipped: number;
  file: number | null;
  files: number | null;
  /** The import ended because the dataset reached its cap. */
  capped: boolean;
  error: string | null;
}

// ---- Lab: make a new model (GET /api/lab/train) ----

/** queued: a nightly job waiting for the training window (or paused at its end until the next one). */
export type TrainState = 'queued' | 'starting' | 'waiting' | 'loading' | 'training' | 'exporting' | 'importing' | 'paused' | 'done' | 'error' | 'cancelled' | 'interrupted';

export interface TrainJob {
  id: string;
  base: string;
  /** The new model's name in Ollama, e.g. dungeonmind-dm:v1. */
  name: string;
  providerId: string;
  rows: number;
  state: TrainState;
  step?: number;
  totalSteps?: number;
  loss?: number;
  etaS?: number;
  note?: string;
  error?: string;
  /** The last lines the trainer printed. */
  log?: string;
  /** Loss per logged step (the last 500), and the trained model's answer to one example of its dataset. */
  losses?: { step: number; loss: number }[];
  sample?: { prompt: string; answer: string; expected?: string };
  /** Trains only in the training window (Settings → Training): queued until it opens, paused when it closes. */
  nightly?: boolean;
  /** What it learns from: text/chat, a decision dataset, or pictures (an image LoRA). */
  kind?: 'text' | 'decision' | 'image';
  /** Where it trains: this server's GPU, a rented one on Hugging Face Jobs, or ComfyUI (image LoRAs). */
  backend?: 'local' | 'hf-jobs' | 'comfyui';
  /** Image LoRAs: the file in ComfyUI's models/loras once it's done. */
  lora?: string;
  /** Cloud jobs: the machine, the estimate its owner confirmed, and the job's page. */
  flavor?: string;
  estimateUsd?: number;
  jobUrl?: string;
  /** Set once the model is on the Hugging Face Hub. */
  publishedUrl?: string;
  startedAt: string;
  finishedAt?: string;
}

/** Hugging Face account of this HiveMind (Settings → Hugging Face). */
export interface HfSettings {
  hasToken: boolean;
  user?: string;
  /** Cloud training may start while today's confirmed estimates stay within this many dollars. */
  dailyBudgetUsd: number;
  spentTodayUsd: number;
}

/** A GPU machine on Hugging Face Jobs. */
export interface HfHardware {
  name: string;
  label: string;
  gpu: string;
  vramGb: number;
  usdPerHour: number;
  /** Rough training speed compared with a Tesla T4. */
  speed: number;
}

/** A base model that fits a 16 GB GPU and may be fine-tuned and shared (Apache-2.0). */
export interface TrainBase {
  id: string;
  name: string;
  note: string;
  /** Rough seconds per training step on a Tesla T4 (for the estimate). */
  secPerStep: number;
  /** About how much GPU memory training it takes (GB), to say whether it fits this server's GPU. */
  vramGb?: number;
}

export interface TrainOverview {
  trainer: { url?: string; ok: boolean; error?: string; gpu?: { name: string; usedMb: number; totalMb: number }; busy?: string | null };
  /** Training examples ready in the "DungeonMind DM" dataset (0 without it); each dataset has its own count. */
  rows: number;
  minRows: number;
  bases: TrainBase[];
  jobs: TrainJob[];
  /** Hugging Face: connected or not, the daily limit and what was spent today. */
  hf: HfSettings;
  /** Image LoRAs (trained by ComfyUI): whether ComfyUI's folder is mounted, and seconds per step for the estimate. */
  images: { ready: boolean; secPerStep: number };
  /** The training window for nightly jobs (local time) and whether it is open now. */
  window: TrainWindow;
}

/** GET /api/lab/window. */
export interface TrainWindow {
  start: string;
  end: string;
  open: boolean;
}

/** GET /api/workflows/:id/schedule: run a workflow by itself at a time of day (local time, TZ). */
export interface WorkflowSchedule {
  canvasId: string;
  /** "HH:MM", 24-hour clock. */
  time: string;
  /** Days it runs on; all seven = every day. */
  days: ScheduleDay[];
  enabled: boolean;
  lastRunAt?: string;
  /** When it runs next (ISO), while enabled. */
  nextRunAt?: string;
}

export const SCHEDULE_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type ScheduleDay = (typeof SCHEDULE_DAYS)[number];

// ---- Stats (GET /api/stats) ----

export interface StatsReport {
  days: number;
  totals: { cost: number; inputTokens: number; outputTokens: number; runs: number; calls: number; unpricedCalls: number };
  byDay: { day: string; cost: number; tokens: number; runs: number }[];
  byProvider: { providerId: string; name: string; cost: number; inputTokens: number; outputTokens: number; calls: number }[];
  byModel: {
    providerId: string;
    model: string;
    cost: number;
    /** False when some calls had no known price (counted as 0). */
    priced: boolean;
    inputTokens: number;
    outputTokens: number;
    calls: number;
    tokensPerSec?: number;
  }[];
  /** Judge / Vote picks: how often each model's answer was chosen as best. */
  leaderboard: { model: string; wins: number; contests: number; winRate: number }[];
}

// ---- Usage per chat, program and workflow (GET /api/stats/usage, R334) ----

export interface UsageCount {
  calls: number;
  input: number;
  output: number;
}
export interface UsageItem extends UsageCount {
  key: string;
  label: string;
  link?: string;
  /** USD really paid (cloud models). */
  cost: number;
  last: number;
  models: (UsageCount & { model: string })[];
}
export interface UsageReport {
  days: number;
  /** USD per 1M tokens of the paid models to compare with. */
  compare: { id: string; label: string; input: number; output: number }[];
  eurPerUsd: number;
  /** Every day of the period, without HiveMind's own work. */
  byDay: (UsageCount & { day: string; cost: number })[];
  groups: { key: string; kind: 'chat' | 'hivebot' | 'api' | 'workflow' | 'own'; label: string; apiKey?: string; items: UsageItem[]; /** Only the days it was used. */ byDay: UsageReport['byDay'] }[];
  comfy: ComfyUsage;
}
/** R356: what ComfyUI made on the own card, and what that would have cost online. */
export interface ComfyUsage {
  /** Counted from this moment (ms); undefined when nothing was counted yet. */
  since?: number;
  /** USD per thing made online. */
  price: { picture: number; cutout: number; model3d: number };
  /** The graphics card while it works, and euro per kWh. */
  watts: number;
  kwh: number;
  eurPerUsd: number;
  /** through: a program's own ComfyUI job sent by way of HiveMind; direct: sent straight to ComfyUI. worth is in USD. */
  rows: { source: 'chat' | 'hivebot' | 'api' | 'workflow' | 'through' | 'direct'; name: string; kind: 'picture' | 'cutout' | 'model3d' | 'video' | 'music' | 'other'; model: string; jobs: number; made: number; failed: number; ms: number; worth: number }[];
}

export * from './chat.js';
export * from './timing.js';
export * from './live.js';
export * from './agentEval.js';
export * from './benchColumns.js';
export * from './gallery.js';
export * from './tidy.js';
export * from './gpu.js';
export * from './model3d.js';
export * from './meshGeom.js';
export * from './model3dMarks.js';
export * from './sentences.js';
export * from './hivebot.js';
export * from './pickModel.js';
export * from './hiveTest.js';
