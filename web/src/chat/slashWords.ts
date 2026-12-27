// R218: what "/" in the message box can do. Every chat is an agent; the ways of working (Plan, Deep thinking, Fast,
// Ultra, Prompt, Picture prompt, Skill maker, Builder) are "/" words, next to the things you can attach and the
// commands. Pure functions (no page, no network) so the parsing is unit tested.
import type { ChatAttachment } from '@hivemind/shared';
import { CHAT_BEHAVIORS, CHAT_MODES, CHAT_WORKS } from '@hivemind/shared';

/** One way of working: the "/" word, other words that find it, and the chat attachment it sets. */
export interface SlashWay {
  word: string;
  also: string[];
  label: string;
  hint: string;
  glyph: string;
  attachment: ChatAttachment;
}

const mode = (id: 'deep' | 'fast' | 'ultra') => CHAT_MODES.find((m) => m.id === id)!;
const plan = CHAT_BEHAVIORS.find((b) => b.id === 'plan')!;

/** The ways of working, in the order the "/" menu shows them. */
export const SLASH_WAYS: SlashWay[] = [
  { word: 'plan', also: [], label: 'Plan', hint: plan.hint, glyph: '📝', attachment: { kind: 'behavior', id: 'plan', name: plan.label } },
  { word: 'deep', also: ['think'], label: mode('deep').label, hint: mode('deep').hint, glyph: '🧠', attachment: { kind: 'mode', id: 'deep', name: mode('deep').label } },
  { word: 'fast', also: [], label: mode('fast').label, hint: mode('fast').hint, glyph: '🐇', attachment: { kind: 'mode', id: 'fast', name: mode('fast').label } },
  { word: 'ultra', also: [], label: mode('ultra').label, hint: mode('ultra').hint, glyph: '⚡', attachment: { kind: 'mode', id: 'ultra', name: mode('ultra').label } },
  ...CHAT_WORKS.map((w) => ({
    word: w.slash,
    also: w.id === 'picturePrompt' ? ['picture'] : [],
    label: w.label,
    hint: w.hint,
    glyph: w.id === 'prompt' ? '✍️' : w.id === 'picturePrompt' ? '🖼️' : w.id === 'skillMaker' ? '🛠️' : '🏗️',
    attachment: { kind: 'work' as const, id: w.id, name: w.label },
  })),
];

/** The things "/" attaches (each opens its own list) — the words are what you type after "/". */
export const SLASH_KINDS: { kind: ChatAttachment['kind']; word: string; label: string; hint: string }[] = [
  { kind: 'skill', word: 'skill', label: 'Skill', hint: 'attach a skill: rules the agent follows' },
  { kind: 'project', word: 'project', label: 'Project', hint: 'work in one of your projects' },
  { kind: 'memory', word: 'memory', label: 'Memory note', hint: 'attach a memory note or folder' },
  { kind: 'file', word: 'file', label: 'File', hint: 'attach a file from HiveMind Files' },
  { kind: 'workflow', word: 'workflow', label: 'Workflow', hint: 'let the agent run a workflow' },
  { kind: 'model', word: 'model', label: 'Model', hint: 'pin one model to this chat' },
];

/** The commands; the id is what the page runs ('cmd:…' on a 'mode' pick). */
export const SLASH_COMMANDS: { id: string; word: string; also: string[]; label: string; hint: string }[] = [
  { id: 'cmd:compact', word: 'compact', also: [], label: 'Compact the chat', hint: 'summarise older messages so the model keeps room' },
  { id: 'cmd:md', word: 'md', also: ['save', 'markdown'], label: 'Save as Markdown (.md)', hint: 'download the conversation' },
  { id: 'cmd:zip', word: 'zip', also: ['export'], label: 'Export as zip', hint: 'conversation + all pictures and files' },
];

/** Words that still open the old "Mode" list (auto, normal) — kept so nothing that worked is lost. */
const MODE_LIST_WORDS = ['mode', 'auto', 'normal', 'build'];

/** One line of the "/" menu when no list is open yet. */
export type SlashItem =
  | { type: 'way'; way: SlashWay }
  | { type: 'kind'; kind: (typeof SLASH_KINDS)[number] }
  | { type: 'cmd'; cmd: (typeof SLASH_COMMANDS)[number] };

const words = (i: SlashItem) => (i.type === 'way' ? [i.way.word, ...i.way.also] : i.type === 'kind' ? [i.kind.word, ...(i.kind.kind === 'model' ? ['models'] : [])] : [i.cmd.word, ...i.cmd.also]);
const ALL: SlashItem[] = [...SLASH_WAYS.map((way) => ({ type: 'way' as const, way })), ...SLASH_KINDS.map((kind) => ({ type: 'kind' as const, kind })), ...SLASH_COMMANDS.map((cmd) => ({ type: 'cmd' as const, cmd }))];

/** R229: one of the user's skills as a "/" word: "/image-prompt a red fox". */
export const skillWay = (s: { id: string; name: string; description?: string }): SlashWay => ({
  word: s.name.trim().toLowerCase().replace(/\s+/g, '-'),
  also: [],
  label: s.name,
  hint: s.description || 'follow this skill',
  glyph: '🧩',
  attachment: { kind: 'skill', id: s.id, name: s.name },
});

/** The menu lines for what was typed after "/": all of them for "", else those whose word starts with it (exact first). */
export function slashItems(typed: string, skills: SlashWay[] = []): SlashItem[] {
  const t = typed.toLowerCase();
  if (!t) return ALL;
  const hits = [...skills.map((way) => ({ type: 'way' as const, way })), ...ALL].filter((i) => words(i).some((w) => w.startsWith(t)));
  return [...hits.filter((i) => words(i).includes(t)), ...hits.filter((i) => !words(i).includes(t))];
}

/** The way of working a whole word names ("plan", "think", "picture"…), if any. */
export const wayFor = (word: string, skills: SlashWay[] = []): SlashWay | undefined => {
  const t = word.toLowerCase();
  return [...SLASH_WAYS, ...skills].find((w) => w.word === t || w.also.includes(t));
};

/**
 * What the "/" at the end of the box means while typing: the menu to show. `kind` = a list is open ("/skill sf"
 * searches skills); no kind = the main "/" menu filtered by `search`. Undefined = no menu: no "/" word here, or a
 * word nothing starts with — so a path ("/usr/bin", "src/app") or a web address never opens it.
 */
export function slashAt(text: string, skills: SlashWay[] = []): { start: number; kind?: ChatAttachment['kind']; search: string } | undefined {
  const m = text.match(/(^|\s)\/([\w-]*)(?:\s([^/\n]*))?$/);
  if (!m) return;
  const word = m[2].toLowerCase();
  const start = (m.index ?? 0) + m[1].length;
  const after = (m[3] ?? '').trimStart();
  const kind = SLASH_KINDS.find((k) => k.word === word || (word === 'models' && k.kind === 'model'));
  // "/skill sfw": that list, searching. "/skill" alone stays in the main menu (Skill and Skill maker both match).
  if (kind && m[3] !== undefined) return { start, kind: kind.kind, search: after };
  if (MODE_LIST_WORDS.includes(word)) return { start, kind: 'mode', search: word === 'mode' ? after : word === 'build' ? 'normal' : word };
  // "/plan make a website": the main menu with Plan; Enter sends the text with Plan on (see leadingWays).
  if (!slashItems(word, skills).length) return;
  if (m[3] !== undefined && !wayFor(word, skills) && !SLASH_COMMANDS.some((c) => c.word === word || c.also.includes(word))) return;
  return { start, search: word };
}

/**
 * The ways of working a message STARTS with, and the text after them: "/plan make a website" → Plan + "make a
 * website"; "/deep /prompt a cat" → Deep thinking and Prompt. An unknown word ("/foo"), a path ("/usr/bin/x") or a
 * word in the middle is left in the text as it is.
 */
export function leadingWays(text: string, skills: SlashWay[] = []): { ways: SlashWay[]; rest: string } {
  const ways: SlashWay[] = [];
  let rest = text.trimStart();
  for (;;) {
    // "/skill image-prompt a fox" is the same as "/image-prompt a fox".
    const m = rest.match(/^\/(?:skill\s+(?=[\w-]+(?:\s|$)))?([\w-]+)(?=\s|$)\s*/);
    const way = m && (/^\/skill\s/.test(m[0]) ? skills.find((s) => s.word === m[1].toLowerCase()) : wayFor(m[1], skills));
    if (!m || !way) break;
    ways.push(way);
    rest = rest.slice(m[0].length);
  }
  return ways.length ? { ways, rest } : { ways, rest: text };
}

/**
 * The chat's attachments after picking a way: one behaviour, one mode and one way of working at a time (a new one
 * replaces the old one of the same kind).
 */
export function withWay(attachments: ChatAttachment[], way: SlashWay): ChatAttachment[] {
  const a = way.attachment;
  // Skills add up, but two prompt skills at once are two formats: the newest one counts.
  if (a.kind === 'skill') return [...attachments.filter((x) => x.kind !== 'skill' || (x.id !== a.id && !(/prompt/i.test(a.name) && /prompt/i.test(x.name)))), a];
  return [...attachments.filter((x) => x.kind !== a.kind), a];
}

/** The ways that are on for a chat, for the chips at the message box (Plan, a mode other than auto/normal, a way of working). */
export function waysOn(attachments: ChatAttachment[]): { way: SlashWay; attachment: ChatAttachment }[] {
  const last = (kind: ChatAttachment['kind']) => [...attachments].reverse().find((x) => x.kind === kind);
  return (['behavior', 'mode', 'work'] as const).flatMap((kind) => {
    const a = last(kind);
    const way = a && SLASH_WAYS.find((w) => w.attachment.kind === kind && w.attachment.id === a.id);
    return way && a ? [{ way, attachment: a }] : [];
  });
}
