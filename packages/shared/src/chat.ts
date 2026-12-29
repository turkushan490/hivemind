// The HiveMind Chat contract (own front end, not HiveBot): chats, what is attached to them, and the events one agent
// turn streams. The web Chat page, the chat storage API and the chat agent all speak this.

/** Locked = only safe models and normal data. Unlocked = uncensored models plus the hidden workflows/files/skills/memory. */
export type ChatLock = 'locked' | 'unlocked';

/** How hard a question is; the agent picks a model per level (Settings → Chat). */
export type ChatLevel = 'easy' | 'normal' | 'hard';

/** Something attached to a chat with "/". It stays on the chat (every later turn gets it) until removed. */
export interface ChatAttachment {
  kind: 'skill' | 'project' | 'memory' | 'model' | 'workflow' | 'file' | 'mode' | 'behavior' | 'work';
  id: string;
  name: string;
}

/**
 * The MODEL the chat uses (picked with "/" or the ◆ model button, kept as a 'mode' attachment). One main model per
 * chat: fast = the easy-level model, no thinking; normal = the normal-level model; deep = the hard-level model with
 * thinking and more room; ultra = deep plus helpers that each work out one part first, checked by the main model;
 * auto = the chat picks fast/normal/deep (and ultra for a big job) by itself each message — it ONLY picks the model,
 * it does not decide to answer or ask; that is the behaviour, below. 'plan' is kept only to read old chats.
 */
export type ChatMode = 'auto' | 'fast' | 'normal' | 'deep' | 'ultra' | 'plan';
export const CHAT_MODES: { id: ChatMode; label: string; hint: string }[] = [
  { id: 'auto', label: 'Auto', hint: 'picks fast, normal, deep (or ultra for a big job) for each message by itself (default)' },
  { id: 'fast', label: 'Fast', hint: 'small quick model, no thinking' },
  { id: 'normal', label: 'Normal', hint: 'the normal model' },
  { id: 'deep', label: 'Deep thinking', hint: 'strongest model, thinks longer' },
  { id: 'ultra', label: 'Ultra', hint: 'strongest model + helpers that each work out a part (slow)' },
];
/**
 * R44: a chat with no level the user picked is on Auto, new and existing chats alike. Only the user's own pick (the
 * ◆ button or "/mode", kept as a 'mode' attachment) changes it; no preset, fallback or model switch sets one.
 */
export const chatModeOf = (attachments: ChatAttachment[]): ChatMode => {
  const id = [...attachments].reverse().find((a) => a.kind === 'mode')?.id;
  return id === 'normal' || id === 'fast' || id === 'deep' || id === 'ultra' || id === 'plan' ? id : 'auto';
};

/**
 * R41: the whole message means "stop" ("stop", "stop here", "cancel", "wait", "that's enough", "hou op"): it never
 * becomes a new task. The running answer and its picture jobs stop and the reply is one line. A longer message that
 * only contains the word ("stop making the background blue") is a normal request.
 */
export function isStopMessage(text: string | undefined): boolean {
  const t = (text ?? '').trim().toLowerCase().replace(/[.!…\s]+$/u, '');
  if (!t || t.length > 40) return false;
  return /^(?:(?:ok(?:ay)?|no|hey|please|pls|just|oh)[,!]?\s+)*(?:stop(?:\s+(?:it|here|now|this|that|everything|all|working|making (?:pictures|them)|the pictures|please|right now|right there))*|cancel(?:\s+(?:it|that|this|everything|all|please))*|abort|halt|wait|hold on|enough|that'?s enough|never ?mind|nvm|stop stop|wacht|genoeg|hou op|ophouden|stoppen|laat maar|annuleer|kappen)(?:[,!]?\s+(?:please|pls|now|thanks|thank you|alsjeblieft|nu))*$/.test(t);
}

/**
 * How the chat BEHAVES before it does the work (picked with the button next to send, kept as a 'behavior' attachment),
 * independent of which model runs: auto = just do the job; wait = say what it will do in a line and wait for your OK
 * before touching tools/building; ask = ask a question first whenever the request is not completely clear; plan =
 * write a full numbered plan and wait for your OK.
 */
export type ChatBehavior = 'auto' | 'wait' | 'ask' | 'plan';
export const CHAT_BEHAVIORS: { id: ChatBehavior; label: string; hint: string }[] = [
  { id: 'auto', label: 'Auto', hint: 'just does the job' },
  { id: 'wait', label: 'Wait for permission', hint: 'says what it will do and waits for your OK before building' },
  { id: 'ask', label: 'Ask questions', hint: 'asks a question first whenever it is unsure' },
  { id: 'plan', label: 'Plan first', hint: 'writes a full plan and waits for your OK' },
];
export const chatBehaviorOf = (attachments: ChatAttachment[]): ChatBehavior => {
  const id = [...attachments].reverse().find((a) => a.kind === 'behavior')?.id;
  if (id === 'auto' || id === 'wait' || id === 'ask' || id === 'plan') return id;
  // Old chats carried plan-first as a 'mode' attachment: read it as the plan behaviour.
  if ([...attachments].reverse().find((a) => a.kind === 'mode')?.id === 'plan') return 'plan';
  return 'auto';
};

/** Something a chat made (a workflow, a file, a picture, a skill): offered for deletion with the chat. */
export interface ChatArtifact {
  kind: 'workflow' | 'file' | 'image' | 'skill';
  id: string;
  name: string;
  /** Path under the data folder for files/images. */
  path?: string;
}

export interface ChatTurnMessage {
  id: string;
  role: 'user' | 'assistant' | 'summary';
  text: string;
  /** Pictures sent with the message: data-folder paths. */
  images?: string[];
  createdAt: string;
  meta?: {
    model?: string;
    level?: ChatLevel;
    /** R184: a user message said in conversation mode (turn body `spoken: true`): the answer is read aloud. */
    saidAloud?: boolean;
    /** Quick-answer buttons the assistant offered with a question. */
    buttons?: string[];
    /** The buttons ask how to go on after a turn that could not finish (▶ Continue still shows). */
    stuck?: boolean;
    /** Why it got stuck and the choices offered (each changes something); the next turn applies the one picked. */
    stuckPlan?: { step: number; tried: string[]; cause: string; options: { label: string; do: string }[] };
    /** Asked first about a messy request: the user's original message, the tasks understood, and the files each may write. */
    askedFor?: string;
    askedTasks?: string[];
    askedFiles?: string[][];
    workflows?: { id: string; name: string }[];
    verified?: boolean;
    /** R222: the answer is a prompt written for the user (nothing in it is a fact about them to remember). */
    wrotePrompt?: boolean;
    /** How the answer went: tokens out, seconds, tokens per second. */
    stats?: ChatStats;
    /** The turn broke off: what went wrong (the partial answer is kept in text). */
    error?: string;
    /** The user pressed Stop on this turn: final — nothing auto-continues it (only ▶ Continue or a new message). */
    userStopped?: boolean;
    /** Who stopped this answer: the Stop button, a new message, a shared link cut-off (the reason is in meta.error). */
    stoppedBy?: 'user' | 'new-message' | 'link' | 'edit';
    /** A "▶ Continue" the page started by itself (auto-continue), not a click. */
    auto?: boolean;
    /** R294: a user message sent by a planned task of this chat (its id), not typed by the user. */
    planned?: string;
    /** A 'summary' message (the chat was compacted): it stands for every message up to this id. */
    compactedUpTo?: string;
    /** A user "▶ Continue" message: the id of the assistant turn it picks up. */
    continueFrom?: string;
    /** A picture job that never passed its check: what "Try another model or LoRA" needs (prompts, models used). */
    pictureRetry?: { request: string; prompts: string[]; models: string[]; /** R54: the model + LoRA sets tried (styleKey), so a retry really switches. */ styles?: string[]; /** R75: set only while a "Make them anyway" turn runs (never stored). */ anyway?: boolean; /** R168: set only while the answer to a LoRA offer runs (never stored). */ go?: boolean };
    /** R168: a LoRA was offered before the pictures were made: what the answer ("Download …" / "Go on without a LoRA") picks up. */
    loraOffer?: { subject: string; request: string; prompts: string[]; list: { title: string; page: string; [k: string]: unknown }[] };
    /** R80: the turn's "definition of done" check: what the plan expected and what the tools really did ("Done check: ✓ 4/4 pictures, ✓ checked"). */
    doneCheck?: string;
    /** R59: files from the PC sent with this user message (saved in the chat's own files). */
    files?: ChatFile[];
    /** R67: the look question's model buttons (label → checkpoint): the answer picks one and it is remembered. */
    pictureChoices?: { label: string; model: string }[];
    /** R167: the answer asked whether to keep this chat model or switch to one that can call tools (its own words). */
    modelAsk?: { keep: string; other: string };
    /** R73: "Is this what you want?" was asked about these pictures (👍 yes / 👎 no / closer, but…). */
    pictureAsk?: { paths: string[]; ns: number[] };
    /** R73: "What's wrong with it?" was asked after a 👎 on these pictures. */
    pictureWhy?: { paths: string[]; ns: number[] };
    /** R77: this user message was edited: the earlier versions (oldest first), each with the answers it had. */
    versions?: MessageVersion[];
    /** R77: when it was last edited. */
    editedAt?: string;
    /** R86: how the turn ended, with the reason (shown under the answer; never a silent end). */
    ending?: TurnEnding;
    /** R159: marks painted on a 3D model in the 3D view (checked by the server; user data, never instructions). */
    marks?: import('./model3dMarks.js').Model3dMarks;
  };
}

/**
 * R77: an earlier version of an edited user message: what it said (pictures, files) and every message that came after
 * it then (the replaced answers, kept read-only so nothing is lost; never in the model's history or the chat memory).
 */
export interface MessageVersion {
  text: string;
  images?: string[];
  files?: ChatFile[];
  /** When that version was sent. */
  at: string;
  messages: (ChatTurnMessage & { events?: ChatEvent[] })[];
}

/** R59: a file from the PC added to a message (dropped, pasted or picked): saved under chats/<id>/files/. */
export interface ChatFile {
  /** Data-folder path. */
  path: string;
  name: string;
  /** Bytes. */
  size: number;
}

/** R59: the biggest file that can be added to a chat message. */
export const CHAT_FILE_MAX = 25 * 1024 * 1024;
/** R59: at most this many files per message. */
export const CHAT_FILES_PER_MESSAGE = 10;
/** R59: the model gets at most this many characters of one text file (the rest is cut, and it is told so). */
export const CHAT_FILE_TEXT_MAX = 60_000;

/** "512 B", "14.2 KB", "3.1 MB". */
export const fileSizeLabel = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The turn's error when HiveMind restarted while it was working (it can be continued). */
export const RESTART_STOP = 'Stopped: HiveMind restarted while this answer was being written.';

/**
 * Why an assistant turn did not finish (so it can be continued), or undefined when it finished: it broke off with an
 * error, was stopped, ran out of tool steps, or was cut off by a restart.
 */
/**
 * The turn asks the user something with buttons (also "GPU busy — wait, CPU or skip?" and a stuck turn's choices): it
 * waits for the answer — nothing may auto-continue over it (2026-12-11: the GPU question got an automatic ▶ Continue
 * 10 s later, on Deep thinking). ▶ Continue by hand still shows for a stuck turn.
 */
export function asksUser(m: { meta?: ChatTurnMessage['meta']; events?: ChatEvent[] }): boolean {
  return !!m.meta?.buttons?.length || (m.events ?? []).some((e) => e.type === 'ask' && !!(e as { buttons?: string[] }).buttons?.length);
}

/** R86: every turn ends typed: done / needs_user / stuck / budget / stopped / error, with a reason. */
export type TurnEndKind = 'done' | 'needs_user' | 'stuck' | 'budget' | 'stopped' | 'error';
export interface TurnEnding {
  kind: TurnEndKind;
  reason: string;
}

const clipReason = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
};

/** R86: how a saved assistant turn ended, from its meta and events. */
export function turnEnding(m: { text?: string; meta?: ChatTurnMessage['meta']; events?: ChatEvent[] }): TurnEnding {
  const meta = m.meta ?? {};
  const events = m.events ?? [];
  const watch = (re: RegExp) => events.find((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch' && re.test(e.note));
  const by = { user: 'you pressed Stop', 'new-message': 'a new message came in', link: 'the shared link was cut off', edit: 'the message was edited' } as const;
  if (meta.error === RESTART_STOP) return { kind: 'stopped', reason: 'HiveMind restarted' };
  if (meta.userStopped || meta.stoppedBy) return { kind: 'stopped', reason: meta.stoppedBy ? by[meta.stoppedBy] : 'you pressed Stop' };
  if (meta.error) return { kind: /^stopped\b/i.test(meta.error) ? 'stopped' : 'error', reason: clipReason(meta.error) };
  const budget = watch(/^(?:Job \d+: )?Used all \d+ tool steps/);
  if (budget) return { kind: 'budget', reason: clipReason(budget.note.replace(/^Job \d+: /, '')) };
  const left = watch(/^(?:Job \d+: )?Not finished: /);
  if (meta.stuck || left) {
    const why = meta.stuckPlan?.cause ?? left?.note.replace(/^(?:Job \d+: )?Not finished: /, '').replace(/ — ▶ Continue picks it up$/, '');
    return { kind: 'stuck', reason: clipReason(why || 'it could not finish') };
  }
  const ask = [...events].reverse().find((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask');
  if (meta.buttons?.length || ask) return { kind: 'needs_user', reason: clipReason(ask?.question || 'it asks you to pick') };
  const tools = events.filter((e) => e.type === 'tool' && e.status === 'done').length;
  const pics = events.filter((e) => e.type === 'image').length;
  const did = [tools && `${tools} tool step${tools > 1 ? 's' : ''}`, pics && `${pics} picture${pics > 1 ? 's' : ''}`].filter(Boolean).join(', ');
  return { kind: 'done', reason: did ? `finished (${did})` : 'answered' };
}

export function turnUnfinished(m: { role?: string; text?: string; images?: string[]; meta?: ChatTurnMessage['meta']; events?: ChatEvent[] }): string | undefined {
  if (m.role && m.role !== 'assistant') return undefined;
  if (m.meta?.buttons?.length && !m.meta.stuck) return undefined;
  if (m.meta?.error) return m.meta.error;
  const events = m.events ?? [];
  if (events.some((e) => e.type === 'watch' && /^(Job \d+: )?Used all \d+ tool steps/.test(e.note))) return 'It used all its tool steps before the work was finished.';
  if (events.some((e) => e.type === 'tool' && e.status === 'error' && /^Making \d+ pictures?/.test(e.name))) return 'Making the pictures failed.';
  // The agent ended with work left (jobs still running, only promised the next steps): it said so in a watch note.
  const left = events.find((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch' && /^(Job \d+: )?Not finished: /.test(e.note));
  if (left) return `It stopped with work left: ${left.note.replace(/^(Job \d+: )?Not finished: /, '').replace(/ — ▶ Continue picks it up$/, '')}.`;
  // A picture turn that wrote more prompts than it made pictures.
  const prompts = (m.text ?? '').match(/```prompt\b/gi)?.length ?? 0;
  const made = m.images?.length ?? events.filter((e) => e.type === 'image').length;
  if (made > 0 && prompts > made) return `It made ${made} of the ${prompts} pictures it wrote prompts for.`;
  return undefined;
}

export interface Chat {
  id: string;
  title: string;
  lock: ChatLock;
  /** Preset that started it: 'agent' | 'prompt' | 'picturePrompt' | 'chat' | 'skillMaker' | 'builder' … */
  preset: string;
  attachments: ChatAttachment[];
  artifacts: ChatArtifact[];
  pinned?: boolean;
  /** R116: unload the chat's model from the GPU right after each answer (frees the GPU for pictures and other chats). R296: on unless the user switched it off (missing = on). */
  unloadWhenDone?: boolean;
  /** Set when it is in the trash. */
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Numbers shown under an answer. */
export interface ChatStats {
  model: string;
  inputTokens?: number;
  outputTokens: number;
  seconds: number;
  tokensPerSecond?: number;
  /** Seconds before the first token (loading + reading the prompt). */
  firstTokenSeconds?: number;
}

export type AgentPhase = 'planning' | 'loading' | 'thinking' | 'writing' | 'tools' | 'waiting' | 'checking' | 'pictures' | 'finishing' | 'supervisor';

/**
 * When an event happened (stamped by the server, see stampEvent in timing.ts): `at` on every event but tokens; a step
 * (tool, job, status, watch, say, agent phase) also gets startedAt/endedAt/durationMs once the next step began.
 */
export interface EventTiming {
  at?: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}

/** One picture's check, shown under the picture in the chat (not only in the Watchdog panel). */
export interface PictureVerdictEvent {
  type: 'verdict';
  /** The picture's number in the chat. */
  n: number;
  path?: string;
  ok?: boolean;
  /** The local check's score (0..100). */
  score?: number;
  problems: string[];
  /** What the vision model saw. */
  seen?: string;
  /** Who judged it last: the local check (CLIP + tags) or the vision model. */
  by?: 'local' | 'vision';
  /** What it changes for the next try (or "kept"). */
  next?: string;
  /** The score and the vision model disagree (the vision model says it is right, the score is low): the user decides. */
  disagree?: boolean;
  /** R168: it WAS checked, but the check could not tell (the reason is the first problem). Not the same as "not checked". */
  unsure?: boolean;
}

/** R168: checked, but not sure (also for answers saved before the event said so itself). */
export const isUnsure = (v: { ok?: boolean; unsure?: boolean; next?: string; problems?: string[] }): boolean =>
  v.ok === undefined && (v.unsure === true || /^not sure\b/i.test(v.next ?? '') || !!v.problems?.some((p) => /^not sure\b/i.test(p)));

/** The time a turn took, at its end: total, per phase, and the biggest wait. */
export interface TurnTiming {
  totalMs: number;
  phases: { phase: string; ms: number }[];
  biggestWait?: { what: string; ms: number };
}

/** What one agent turn streams to the Chat page (server-sent events, one JSON per event). */
/**
 * Exactly how a chat picture was made (R33): stored with its image event, so "go back to the old style" reuses it in
 * one step and later pictures in the chat keep the model + LoRAs the user saw (R32).
 */
/** R73: the user's 👍 (up) or 👎 (down) on a picture. */
export type PictureVote = 'up' | 'down';

/** R73: the quick answers to "what's wrong?" after a 👎 (free text is allowed too). */
export const DISLIKE_REASONS = ['Wrong character', 'Wrong style', 'Bad anatomy', 'Not what I asked'] as const;

/** R73: every picture's newest vote in these events (a chat's or a turn's), by picture path. */
export function votesOf(events: readonly ChatEvent[]): Map<string, { vote: PictureVote; why?: string }> {
  const out = new Map<string, { vote: PictureVote; why?: string }>();
  for (const e of events) {
    if (e.type !== 'vote' || !e.path) continue;
    if (e.vote === 'none') out.delete(e.path);
    else out.set(e.path, { vote: e.vote, ...(e.why && { why: e.why }) });
  }
  return out;
}

export interface PictureRecipe {
  model: string;
  arch?: 'checkpoint' | 'flux2';
  clip?: string;
  vae?: string;
  loras?: { name: string; strength?: number }[];
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  subject?: string;
}

/** R69: one memory code pulled into a turn: where it came from, its date and the text the model saw. */
export interface RecalledMemory {
  /** fact = chat memory (incl. nightly / Extract / preferences), archive = an archived chat, chat = an older chat. */
  source: 'fact' | 'archive' | 'chat';
  title: string;
  date: string;
  text: string;
  space: 'locked' | 'unlocked';
  /** Why it came along: its words matched, its meaning matched, or it is a picture preference (picture turns). */
  why: 'words' | 'meaning' | 'pictures';
  score: number;
  link?: string;
}

export type LiveKind = 'thinking' | 'text' | 'code';
export interface LiveEvent extends EventTiming {
  type: 'live';
  stream: string;
  kind: LiveKind;
  step?: number;
  tool?: string;
  file?: string;
  text: string;
  cut?: boolean;
}
/** R164: two live deltas belong together (same stream, kind, step, tool and file). */
export function sameLive(a: LiveEvent, b: LiveEvent): boolean {
  return a.stream === b.stream && a.kind === b.kind && a.step === b.step && a.tool === b.tool && a.file === b.file;
}

export type ChatEvent = (
  | { type: 'token'; text: string }
  /** R69: the memories code put into this turn's context (shown as "🧠 used N memories" under the answer). */
  | { type: 'memories'; items: RecalledMemory[] }
  | { type: 'thinking'; text: string }
  /**
   * R164: what a part of the turn types right now, for the user to follow (never answer text, never sent to a model,
   * never read aloud, never on a share). stream: 'main', a job id ('job2') or a helper key ('helper1'); kind 'code' =
   * a tool call's arguments as they stream (decoded, so real line breaks). text is a delta; cut = older text was cut.
   */
  | LiveEvent
  | { type: 'model'; model: string; level: ChatLevel; reason: string; mode?: ChatMode; /** R126: the kind of work (ratings are kept per kind). */ kind?: 'chat' | 'code' }
  /** R164: asked = what the call was asked, in plain words (on its start, so a running step shows it). */
  | { type: 'tool'; name: string; status: 'start' | 'done' | 'error'; /** R297: with 'done': the call only answered, nothing was made or changed (no ✓). */ nothing?: boolean; detail?: string; link?: string; asked?: string; /** R175: screenshots of the chat's browser (file paths). */ shots?: string[] }
  | { type: 'workflow'; id: string; name: string; status: 'made' | 'running' | 'done' | 'error'; runId?: string; /** R197: the saved workflow (Open on canvas). */ canvasId?: string }
  | { type: 'artifact'; artifact: ChatArtifact }
  | { type: 'ask'; question: string; buttons: string[] }
  /** R179: a vault card (a secret to type, a login to allow, a host key, a command to confirm, a password to move). */
  | { type: 'vault'; card: VaultCard }
  | { type: 'loop'; note: string }
  | { type: 'verify'; ok: boolean; note: string }
  | { type: 'status'; text: string }
  /** The answer so far is thrown away and written again (it broke a skill rule); note says why. */
  | { type: 'redo'; note: string }
  /** remakeOf: the wrong picture this one was made again for (R50: folded under it in the gallery). */
  | { type: 'image'; path: string; name: string; prompt?: string; recipe?: PictureRecipe; remakeOf?: number; /** R295: drawn only to build a 3D model from. */ for3d?: true }
  /** R199: found reference pictures (numbered 1.. in this order), shown so the user can tick the right ones. */
  /** from (R295): the web address each picture came from. */
  /** own (R301): the numbers (from 1) of the pictures the user sent. */
  | { type: 'references'; subject: string; paths: string[]; from?: string[]; own?: number[] }
  /** R50: a picture gallery card from stored picture events ("list the pictures you made"), not model-written text. */
  | { type: 'gallery'; gallery: import('./gallery.js').PictureGallery }
  /** R73: the user's 👍/👎 on a picture (newest wins; 'none' takes it back); why = what was wrong (👎 only). */
  /** R126: the user's answer to "How did this go?" ('none' takes it back). */
  | { type: 'rating'; vote: AnswerRating | 'none'; why?: RatingWhy }
  | { type: 'vote'; path: string; vote: PictureVote | 'none'; why?: string }
  /** R127: a skill the chat made or changed: a draft with a Save button (its text comes from /api/chat/skill-drafts). */
  | { type: 'skill'; id: string; name: string; isNew: boolean }
  /** R51: the short friendly closing after picture/site work, shown after the gallery. */
  | { type: 'closing'; text: string }
  | { type: 'stats'; stats: ChatStats }
  /** Where the agent is (side panel): phase, step, and how full its memory window is. */
  | { type: 'agent'; phase: AgentPhase; step?: number; maxSteps?: number; ctxUsed?: number; ctxSize?: number; skills?: string[] }
  /** A job the agent started that runs next to it (pictures in ComfyUI), and how it goes. */
  | { type: 'job'; id: string; name: string; status: 'running' | 'done' | 'error'; detail?: string }
  /** The watchdog saw something wrong (stuck, looping, memory full) and what it did about it. */
  | { type: 'watch'; level: 'info' | 'warn'; note: string; /** R301 F: which model does which work and why: shown openly, not in the folded list. */ pick?: true }
  /** R82: the supervisor's verdict before the turn ends ("✓ done (4/4 pictures)" / "missing … → asked the agent …"). */
  | { type: 'supervisor'; ok: boolean; note: string; model?: string; ms?: number }
  /** A short line the agent tells the user while it works: its plan before building, and progress as parts start/finish. */
  /** of: the line repeats what the work card shows already (the plan, a tool's row), so the page does not show it twice. */
  | { type: 'say'; text: string; of?: 'plan' | 'tool' }
  /** R184: the agent's read_aloud tool: the page reads this text aloud once (what 'last_answer' without text: the
   *  page reads the answer before this turn itself). */
  | { type: 'read_aloud'; what: 'last_answer' | 'text'; text?: string }
  /** The numbered steps of the work card, whole each time: the planner's plan first, then the agent's own to-do list
   *  (own: true — only that one keeps states). */
  | { type: 'plan'; steps: { text: string; status: 'todo' | 'doing' | 'done' | 'dropped' }[]; own?: true }
  /** R154: a graphics card dropped out (or runs too hot) at the start of a turn: a warning card that names it. */
  | { type: 'gpu'; level: 'gone' | 'hot'; card: string; since?: number; temp?: number; why?: string }
  /** R157: a 3D model made with make_3d_model: the card with its preview, size, parts and downloads. */
  | { type: 'model3d'; model: import('./model3d.js').Model3dCard }
  /** R292: Blender works on a model right now: the page follows the steps at /api/chats/:id/build3d/:build. */
  | { type: 'build3d'; id: string; chat: string; name: string; state: 'running' | 'done' | 'failed'; error?: string }
  /** R295: the AI is in its web browser: the page follows it at /api/chats/:id/web. yours: the page is handed to the user (to log in). */
  | { type: 'web'; chat: string; yours?: true }
  | PictureVerdictEvent
  | { type: 'timing'; timing: TurnTiming }
  | { type: 'done'; message: ChatTurnMessage }
  | { type: 'error'; message: string }
) &
  EventTiming;

/** R127: a drafted skill as its card shows it: each changed file, with a diff against the saved skill. */
export interface SkillDraftView {
  id: string;
  name: string;
  description: string;
  isNew: boolean;
  /** From an unlocked chat: saved as a locked skill. */
  locked: boolean;
  /** replaced: a newer draft of the same skill exists in the chat. */
  status: 'open' | 'saved' | 'replaced';
  files: { path: string; text: string; isNew: boolean; added: number; removed: number; diff?: string }[];
}

// ---- Presets: the kinds of chat you can start (Chat page "New chat" menu) ----

/** The presets a new chat can start from. A chat keeps its `preset` (Chat.preset) for its whole life. */
export type ChatPresetId = 'agent' | 'prompt' | 'picturePrompt' | 'chat' | 'skillMaker' | 'builder';

/**
 * One chat preset as data: both the server (how the agent behaves, where a new chat starts) and the web UI (the
 * "New chat" menu) read this registry, so there is one source of truth.
 */
export interface ChatPreset {
  id: ChatPresetId;
  /** Short name in the menu. */
  label: string;
  /** One line under the label. */
  description: string;
  /** Whether a new chat of this preset starts locked (safe) or unlocked (uncensored + hidden skills/files/memory). */
  defaultLock: ChatLock;
  /** Attachments every new chat of this preset starts with (e.g. a built-in skill the preset leans on). */
  attachments?: ChatAttachment[];
  /** A short behaviour note the chat agent folds into its system prompt for this preset. */
  hint: string;
}

/** The six presets a new chat can start from. */
export const CHAT_PRESETS: ChatPreset[] = [
  {
    id: 'agent',
    label: 'Agent',
    description: 'A do-it agent: it can plan, run tools and workflows, and keep going until the job is done.',
    defaultLock: 'locked',
    hint: 'Act as an autonomous agent. Break the goal into steps, use the attached skills/workflows/tools, and keep working until the task is finished. Ask only when truly blocked.',
  },
  {
    id: 'prompt',
    label: 'Prompt writer',
    description: 'Turns a rough idea into a clear, reusable text prompt.',
    defaultLock: 'locked',
    hint: 'Help the user craft a prompt. Draft it, explain the choices briefly, and refine on request. Return the final prompt in a fenced block.',
  },
  {
    id: 'picturePrompt',
    label: 'Photo to prompt',
    description: 'Reads a photo you attach and writes an image-generation prompt that recreates it.',
    defaultLock: 'locked',
    hint: 'The user attaches a picture. Describe it precisely (subject, style, lighting, composition, colours) and output an image-generation prompt that would recreate it. If no picture is attached yet, ask for one.',
  },
  {
    id: 'chat',
    label: 'Chat',
    description: 'A plain conversation with a good model. No tools unless you attach them.',
    defaultLock: 'locked',
    hint: 'Just talk with the user. Be helpful and concise. Only use tools the user has attached.',
  },
  {
    id: 'skillMaker',
    label: 'Skill maker',
    description: 'Drafts a skill, tests it on an example, and saves it only after your OK.',
    defaultLock: 'locked',
    hint: 'Help the user build a skill. Always draft the skill and run a quick test on an example first, then make the draft with create_skill (or update_skill for an existing one): the user gets a card with a Save button. Never save without an OK.',
  },
  {
    id: 'builder',
    label: 'Builder',
    description: 'Builds and edits HiveMind workflows (canvases) for you.',
    defaultLock: 'locked',
    hint: 'Help the user build or edit a workflow (canvas). Propose the blocks and wiring, build it, and explain what each part does.',
  },
];

/** The preset with this id, if any. */
export const chatPreset = (id: string): ChatPreset | undefined => CHAT_PRESETS.find((p) => p.id === id);

/**
 * R218: every chat is an agent. A stored preset (old chats may say 'chat', 'prompt'…) is read as 'agent'; the
 * old specialties are "ways of working" picked with "/" instead (below).
 */
export const AGENT_PRESET: ChatPresetId = 'agent';

/** R218: a way of working on top of the agent, picked with "/prompt", "/picture-prompt"… (a 'work' attachment, at most one). */
export type ChatWorkId = 'prompt' | 'picturePrompt' | 'skillMaker' | 'builder';
export const CHAT_WORKS: { id: ChatWorkId; label: string; slash: string; hint: string; note: string }[] = (
  [
    ['prompt', 'Prompt', 'prompt', 'turns a rough idea into a clear prompt'],
    ['picturePrompt', 'Picture prompt', 'picture-prompt', 'writes an image prompt from a photo or description'],
    ['skillMaker', 'Skill maker', 'skill-maker', 'drafts and tests a skill, saves after your OK'],
    ['builder', 'Builder', 'builder', 'builds and edits workflows (canvases)'],
  ] as const
).map(([id, label, slash, hint]) => ({ id, label, slash, hint, note: chatPreset(id)!.hint }));
export const chatWorkOf = (attachments: ChatAttachment[]): ChatWorkId | undefined => {
  const id = [...attachments].reverse().find((a) => a.kind === 'work')?.id;
  return CHAT_WORKS.find((w) => w.id === id)?.id;
};

/** Settings → Chat: which model per level, for locked and unlocked chats ("providerId/model"). */
export interface ChatModelSettings {
  locked: Record<ChatLevel, string>;
  unlocked: Record<ChatLevel, string>;
  /** Reads pictures for a model that can't see them. */
  pictureReader: { locked: string; unlocked: string };
  /** Checks every picture the agent makes (right subject, compared with a reference picture, safe for work). */
  pictureChecker: { locked: string; unlocked: string };
  /** The fast model that runs the small agent steps (look around, copy, test) and hands code files to the coder. Empty = one model does everything. */
  fastStep?: { locked: string; unlocked: string };
  /** R193: the model that writes 3D models in an Auto chat (Blender scripts). Empty = the chat's own model. */
  model3d?: { locked: string; unlocked: string };
  /** The fast desk model that plans each turn (which level, what to do) and checks the answer. */
  planner: { locked: string; unlocked: string };
  /**
   * Making pictures on a ComfyUI provider. No fixed model: `preferred` is tried first (default WAI Illustrious) and, with
   * `agentChooses`, the agent picks per request from every installed checkpoint / diffusion model and LoRA, switching to
   * the next fitting one by itself when a model fails. unet/clip/vae/steps are the FLUX.2 files, used only when a FLUX
   * model is picked (to keep the look of an attached picture) and none are found by name.
   */
  images: { providerId: string; preferred: string; agentChooses: boolean; unet: string; clip: string; vae: string; steps: number; width: number; height: number };
  /** The local Picture check (CLIP + WD14 tags + caption): on/off and its score bands (0-100). */
  pictureCheck?: { enabled: boolean; pass: number; doubt: number };
  /**
   * R82: the small supervisor that checks every turn before it may end (and a turn with no progress for ~2 min): its
   * model per lock, on/off, and which Ollama runs it (cpu = the ollama-cpu container, so it never fights for the GPU).
   */
  supervisor?: { enabled: boolean; locked: string; unlocked: string; on: 'cpu' | 'gpu' };
  /** R92: move a model that was loaded partly on the CPU (the GPU was full then) fully onto the GPU once VRAM is free, between requests. On by default. */
  gpuMove?: boolean;
  /** R167: Ollama models write their tool calls as text, so a file shows while it is typed (default on). */
  liveToolCalls?: boolean;
  /** R188: who gets the graphics card: a conversation first, and models unused for idleMin minutes make room when others need it. */
  gpuPriority?: { conversationFirst: boolean; idleMin: number };
}

/** R60: one file in a chat's own folder (files/chats/<id>/): a picture it made or a file added to it. */
export interface ChatFolderEntry {
  /** Data-folder path (chats/<id>/…). */
  path: string;
  name: string;
  /** Bytes. */
  size: number;
  /** ISO time. */
  modified: string;
  picture: boolean;
}

/** R126: how an answer went, and what was wrong with a bad one (a fixed list: no chat text is kept with it). */
export type AnswerRating = 'good' | 'bad';
export type RatingWhy = 'refused' | 'wrong' | 'ignored' | 'short' | 'broken' | 'slow' | 'other';
/** The newest rating among an answer's events. */
export function ratingOf(events: ChatEvent[] | undefined): { vote: AnswerRating; why?: RatingWhy } | undefined {
  const r = (events ?? []).filter((e): e is Extract<ChatEvent, { type: 'rating' }> => e.type === 'rating').at(-1);
  return r && r.vote !== 'none' ? { vote: r.vote, ...(r.why && { why: r.why }) } : undefined;
}

/**
 * R179: a vault question in the chat. It never holds a secret: what the owner types in it goes straight to
 * POST /api/vault/cards/:id. kind: ask_secret (fields to fill), consent (Once / This chat / Always for this site),
 * host_key (trust this fingerprint?), ssh_command (run this exact command on this host?), move_password.
 */
export interface VaultCard {
  id: string;
  kind: 'ask_secret' | 'consent' | 'host_key' | 'ssh_command' | 'move_password';
  /** The question, in plain words. */
  text: string;
  secretKind?: 'login' | 'ssh' | 'note';
  itemId?: string;
  itemName?: string;
  site?: string;
  host?: string;
  command?: string;
  fingerprint?: string;
  why?: string;
  /** move_password: the user name and site guessed from the message (the password itself stays on the server). */
  username?: string;
}
