// R190 (spec hm28 §5/§6): which tools each HiveBot character may use in a HiveBot chat, enforced by the server
// (hivebotTurn.ts wrapDeps), not only written in the prompt. The owner ticks tool groups per character on the HiveBot
// page. A character without every group gets one extra tool, hand_over: the MODEL decides to give the request to a
// character that may do it (never a list of words); the runner then goes on with that character in the same chat.
import type { AgentTool } from '../agent/chatAgent.js';
import { getSetting, setSetting } from '../db/index.js';
import { CHARACTERS } from './hivebotRules.js';

export interface ToolGroup {
  id: string;
  label: string;
  /** Plain words for the settings screen: what ticking it lets the character do. */
  hint: string;
  tools: string[];
}

/** Every tool group a HiveBot character can get. The tool names are the chat agent's own. */
export const TOOL_GROUPS: ToolGroup[] = [
  { id: 'search', label: 'Search and read pages', hint: 'Look things up on the web and read a page.', tools: ['search_web', 'fetch_page'] },
  { id: 'home', label: 'Home and weather', hint: 'Lights, sensors and the weather through Home Assistant (unlocked chats only).', tools: ['home'] },
  { id: 'notes', label: 'Notes and memory', hint: 'Save, read and forget notes; look in archived chats.', tools: ['memory_save', 'memory_read', 'memory_forget', 'archive_search', 'archive_read'] },
  { id: 'chats', label: 'Read HiveBot chats', hint: 'Find and read other HiveBot chats of the same lock.', tools: ['search_hivebot_chats', 'read_hivebot_chat'] },
  { id: 'browser', label: 'Use a browser', hint: 'Open pages, click and type in a real browser.', tools: ['open_pages', 'use_page', 'page_screenshot'] },
  { id: 'files', label: 'Chat files', hint: 'Make a file for you in the chat, look at pictures you sent.', tools: ['make_chat_file', 'change_chat_file', 'look_at'] },
  {
    id: 'projects',
    label: 'Projects',
    hint: 'Make projects and read, write and copy their files.',
    tools: ['list_projects', 'create_project', 'list_files', 'read_file', 'write_file', 'append_file', 'replace_in_file', 'copy_files', 'file_link', 'copy_chat_picture', 'copy_chat_file', 'read_lines', 'search_files', 'find_files'],
  },
  { id: 'code', label: 'Code', hint: 'Write code files with the coding model and test websites.', tools: ['write_code', 'test_site'] },
  {
    id: 'pictures',
    label: 'Pictures',
    hint: 'Make and check pictures, find and install LoRAs.',
    tools: ['make_pictures', 'list_pictures', 'find_references', 'check_picture', 'list_image_models', 'lora_info', 'find_lora', 'install_lora'],
  },
  { id: '3d', label: '3D models', hint: 'Make 3D models, also from a picture.', tools: ['make_3d_model', 'make_3d_from_picture'] },
  { id: 'workflows', label: 'Workflows', hint: 'Find, run, follow, change and make workflows.', tools: ['list_workflows', 'run_workflow', 'workflow_status', 'control_workflow', 'change_workflow', 'make_workflow'] },
  { id: 'skills', label: 'Skills', hint: 'Use, make and change skills.', tools: ['list_skills', 'read_skill', 'try_skill', 'create_skill', 'update_skill', 'save_skill'] },
];

export const GROUP_IDS = TOOL_GROUPS.map((g) => g.id);

/** Tools every character keeps: asking back, its to-do list, reading aloud, its jobs, picking a model, handing over. */
export const ALWAYS = new Set(['ask_user', 'todo', 'read_aloud', 'check_jobs', 'list_models', 'model_details', 'pick_model', 'hand_over', 'find_tool', 'calculate']);

/** The characters with a setting (HiveBot's own names plus EDITH from the spec). */
export const TOOL_CHARACTERS = [...new Set([...CHARACTERS, 'edith'])];

/** Defaults (spec §5): Jev only does simple things; every other character gets everything the chat agent has. */
export const DEFAULT_GROUPS: Record<string, string[]> = { jev: ['search', 'home', 'notes', 'chats'] };
export const defaultGroups = (character: string | undefined) => (character && DEFAULT_GROUPS[character] ? [...DEFAULT_GROUPS[character]] : [...GROUP_IDS]);

const key = (ownerId: string) => `hivebotTools:${ownerId}`;

function stored(ownerId: string): Record<string, string[]> {
  try {
    const v = JSON.parse(getSetting(key(ownerId)) ?? '{}') as Record<string, unknown>;
    const out: Record<string, string[]> = {};
    for (const [c, g] of Object.entries(v)) if (Array.isArray(g)) out[c] = g.filter((x): x is string => typeof x === 'string' && GROUP_IDS.includes(x));
    return out;
  } catch {
    return {};
  }
}

/** The tool groups this character may use (the owner's ticks, else the default). No character: everything. */
export function groupsOf(ownerId: string, character: string | undefined): string[] {
  if (!character) return [...GROUP_IDS];
  return stored(ownerId)[character] ?? defaultGroups(character);
}

/** Whether the owner changed this character's ticks (else the default is used). */
export const isCustom = (ownerId: string, character: string) => !!stored(ownerId)[character];

/** The owner's ticks for one character (unknown groups dropped). Returns what is stored now. */
export function setGroups(ownerId: string, character: string, groups: string[]): string[] {
  const all = stored(ownerId);
  all[character] = [...new Set(groups.filter((g) => GROUP_IDS.includes(g)))];
  setSetting(key(ownerId), JSON.stringify(all));
  return all[character];
}

/** Back to the default for one character. */
export function resetGroups(ownerId: string, character: string): string[] {
  const all = stored(ownerId);
  delete all[character];
  setSetting(key(ownerId), JSON.stringify(all));
  return defaultGroups(character);
}

/** Every group ticked: no limit at all (also tools added to HiveMind later). */
export const hasEverything = (groups: string[]) => GROUP_IDS.every((g) => groups.includes(g));

/**
 * May a character with these groups call this tool? Every group: yes. Otherwise only the tools of its groups and the
 * ones every character keeps; a tool in no group (a new one) is refused (fail closed).
 */
export function toolAllowed(groups: string[], name: string): boolean {
  if (hasEverything(groups)) return true;
  if (ALWAYS.has(name)) return true;
  return TOOL_GROUPS.some((g) => groups.includes(g.id) && g.tools.includes(name));
}

/** A checker for one character (undefined when it may do everything). */
export function toolCheck(ownerId: string, character: string | undefined): ((name: string) => boolean) | undefined {
  const groups = groupsOf(ownerId, character);
  return hasEverything(groups) ? undefined : (name) => toolAllowed(groups, name);
}

/** The characters that may do more than this one (candidates to hand a request to), the ones with the most first. */
export function strongerThan(ownerId: string, character: string | undefined): string[] {
  const mine = groupsOf(ownerId, character);
  return TOOL_CHARACTERS.filter((c) => c !== character)
    .map((c) => ({ c, g: groupsOf(ownerId, c) }))
    .filter((x) => x.g.some((g) => !mine.includes(g)))
    .sort((a, b) => b.g.length - a.g.length || (a.c === 'ultron' ? -1 : b.c === 'ultron' ? 1 : 0))
    .map((x) => x.c);
}

export const nameOf = (c: string | undefined) => (c ? c.charAt(0).toUpperCase() + c.slice(1) : 'HiveBot');

/** What a limited character is told about its own tools (a fact for the model, not an answer). */
export function toolsNote(ownerId: string, character: string | undefined): string {
  const groups = groupsOf(ownerId, character);
  if (hasEverything(groups)) return '';
  const can = TOOL_GROUPS.filter((g) => groups.includes(g.id)).map((g) => g.label.toLowerCase());
  const cannot = TOOL_GROUPS.filter((g) => !groups.includes(g.id)).map((g) => g.label.toLowerCase());
  const to = strongerThan(ownerId, character);
  return `Your tools in HiveBot chats: ${can.length ? can.join(', ') : 'none besides talking'}. You cannot use: ${cannot.join(', ')}.${
    to.length ? ` When the request needs something you cannot do, say so in one short sentence and call hand_over (to ${nameOf(to[0])} unless the user named someone else); never pretend you did it.` : ''
  }`;
}

// ---- hand-over (one per chat at a time) ----

export interface HandOver {
  from?: string;
  to: string;
  why: string;
}
interface Pending extends HandOver {
  release: () => void;
  done: Promise<void>;
}
const pending = new Map<string, Pending>();
const running = new Map<string, HandOver>();

/** A hand-over was asked in this chat and has not run yet: a message sent meanwhile waits for this promise. */
export const handOverWaiting = (chatId: string) => pending.get(chatId)?.done;

/** Takes the hand-over the turn asked for (undefined: none). The caller must call release() when its turn is done. */
export function takeHandOver(chatId: string): (HandOver & { release: () => void }) | undefined {
  const p = pending.get(chatId);
  if (!p) return undefined;
  return {
    ...(p.from && { from: p.from }),
    to: p.to,
    why: p.why,
    release: () => {
      if (pending.get(chatId) === p) pending.delete(chatId);
      p.release();
    },
  };
}

/** The hand-over the running turn of this chat came from (its note for the model). */
export const handedOverNow = (chatId: string) => running.get(chatId);
export function markHandedOver(chatId: string, h: HandOver | undefined) {
  if (h) running.set(chatId, h);
  else running.delete(chatId);
}

/** Records that `to` goes on with this request after the running turn. */
export function askHandOver(o: { chatId: string; character?: string; to: string; why: string }) {
  const old = pending.get(o.chatId);
  if (old) {
    old.to = o.to;
    old.why = o.why || old.why;
    return;
  }
  let release = () => {};
  const done = new Promise<void>((r) => (release = r));
  pending.set(o.chatId, { ...(o.character && { from: o.character }), to: o.to, why: o.why, release, done });
}

/** The hand_over tool for a limited character: the model decides; it only records who goes on. */
export function handOverTool(o: { ownerId: string; chatId: string; character?: string }): AgentTool | undefined {
  const to = strongerThan(o.ownerId, o.character);
  if (!to.length) return undefined;
  const pick = (v: unknown) => (typeof v === 'string' && to.includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : to[0]);
  return {
    def: {
      type: 'function',
      function: {
        name: 'hand_over',
        description: `Give this request to another HiveBot character who has the tools for it (${to.map(nameOf).join(', ')}). It goes on in this same chat right after your short answer. Use it when the request needs tools you do not have. After calling it, say in one short sentence who takes over, and stop.`,
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'string', enum: to, description: `Who takes over (default ${to[0]})` },
            why: { type: 'string', description: 'In a few words: what is needed that you cannot do' },
          },
          required: ['why'],
        },
      },
    },
    label: (a) => `Handing over to ${nameOf(pick(a.to))}`,
    run: async (a) => {
      const target = pick(a.to);
      const why = typeof a.why === 'string' ? a.why.slice(0, 300) : '';
      askHandOver({ chatId: o.chatId, ...(o.character && { character: o.character }), to: target, why });
      return { text: `Handed over: ${nameOf(target)} goes on with this request in this chat as soon as you finish. Say in one short sentence that ${nameOf(target)} takes it over, then stop. Do not do the work yourself.` };
    },
  };
}

/** Test helper: forget every hand-over. */
export function clearHandOvers() {
  for (const p of pending.values()) p.release();
  pending.clear();
  running.clear();
}
