// R89: the chat agent makes real HiveMind skills (Skills tab), not project files to download. Everything goes through
// the skills service, with the same lock rules as the rest: an unlocked chat's new skills are locked (hidden), a
// locked chat never sees or changes a locked skill. R127: it makes drafts; the user saves them with the card's button.
import type { Chat } from '@hivemind/shared';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { type Files, makeDraft, openDrafts, saveDraft, skillInAnswer } from '../services/skillDrafts.js';
import { skillFileData, skillsForRun } from '../services/skills.js';
import { cleanName, readSkillText, toSkillMd } from '../services/skillFormats.js';
import type { AgentTool } from './chatAgent.js';

/** What a good skill is: given to the agent with the skill tools. */
export const SKILL_GUIDE =
  'A good skill: a short name (letters, digits, dashes); a description that says WHEN to use it (the trigger: "Use when the user asks to …"); ' +
  'instructions as clear numbered steps, with one or two short examples of input → output; under about 500 lines; extra files only for ' +
  'templates, reference text or scripts the steps name; never passwords, keys or other secrets.';

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Extra files: [{path, content}] (strings only). */
function extraFiles(v: unknown): { path: string; data: Buffer }[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((f) => {
    const o = (f ?? {}) as { path?: unknown; content?: unknown };
    const path = text(o.path).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!path || path.toUpperCase() === 'SKILL.MD' || typeof o.content !== 'string') return [];
    return [{ path, data: Buffer.from(o.content) }];
  });
}

const FILES = {
  type: 'array',
  description: 'Optional extra files in the skill folder (templates, reference text, scripts): [{path, content}]',
  items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
};

/** Names said out loud or half remembered: "comfy prompt" finds "comfy-prompt". */
const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Applies {find, replace} edits: each find exactly once in the text (the model gets a clear reason otherwise). */
export function applyEdits(body: string, edits: unknown): string {
  if (!Array.isArray(edits)) return body;
  let out = body.replace(/\r\n/g, '\n');
  for (const e of edits) {
    const { find, replace } = (e ?? {}) as { find?: unknown; replace?: unknown };
    if (typeof find !== 'string' || !find.trim() || typeof replace !== 'string') throw new Error('Each edit needs {find, replace}: find = text copied exactly from the skill');
    const f = out.includes(find) ? find : find.trim();
    const n = out.split(f).length - 1;
    if (n !== 1) throw new Error(`${n ? `This text is in the skill ${n} times, copy a longer piece` : 'This text is not in the skill'}: "${f.slice(0, 120)}". read_skill shows the exact text.`);
    out = out.replace(f, () => replace);
  }
  return out;
}

/** R127: the message itself asks to save ("make it and save it", "sla hem op") — only then may the agent save. */
export const asksToSave = (t: string) => /\b(save|store|keep it|bewaar|opslaan|sla\b[^.?!\n]{0,30}\bop)\b/i.test(t) && !/\b(don'?t|do not|not|niet|never|nooit)\b[^.?!\n]{0,20}\b(save|store|opslaan|bewaar)/i.test(t);

const EDIT_ASK = /\b(update|change|add|edit|improve|fix|remove|rewrite|adjust|tweak|extend|also|instead|wijzig|verander|pas\b.{0,30}\baan|verbeter|voeg|toevoegen|haal|maak|ook)\b/i;
/** R127: a follow-up without the word "skill" ("also add …", "save it") still is about the skill being worked on. */
export function skillFollowUp(ownerId: string, chat: Pick<Chat, 'id' | 'attachments'>, text: string): boolean {
  return openDrafts(ownerId, chat.id).length > 0 || ((chat.attachments ?? []).some((a) => a.kind === 'skill') && EDIT_ASK.test(text) && /\b(it|this|that|rules?|step|steps|instructions?|het|dit|deze|die|hem|regels?|stap|stappen)\b/i.test(text));
}

/**
 * R127: what the model is told on a follow-up: its earlier answers only show "Added …, press Save", not the tool calls
 * behind them, so it copied the words and changed nothing.
 */
export function draftNote(ownerId: string, chat: Pick<Chat, 'id'>): string {
  const d = openDrafts(ownerId, chat.id)[0];
  return d ? `\n\n(Note: the skill "${d.name}" is an unsaved draft in this chat. If this message asks to change it, call update_skill FIRST — your earlier changes were made with that tool too; saying it is added changes nothing.)` : '';
}

/** R127: an answer that says a skill was made or changed, or points at the card with Save. */
export function claimsSkillWork(ask: string, answer: string, followUp: boolean): boolean {
  if (!followUp && !/\bskills?\b/i.test(ask)) return false;
  if (/\b(press|click|hit|tap|druk|klik)\b[^.\n]{0,30}\bsave\b[^.\n]{0,30}\b(card|kaart)/i.test(answer)) return true;
  // "what did you change?" is answered with the same words.
  if (/^\s*(what|which|why|how|when|wat|welke|waarom|hoe|wanneer)\b/i.test(ask) || !EDIT_ASK.test(ask)) return false;
  return /^\W*(?:(?:done|ok|okay|sure|klaar)\W+)?(?:i(?:'ve| have)?\s+|ik heb\b[^.\n]{0,60})?(?:added|changed|updated|created|made|removed|rewrote|rewritten|drafted|toegevoegd|aangepast|gewijzigd|gemaakt|verwijderd|bijgewerkt)\b/i.test(answer);
}

export function skillTools(o: { user: User; chat: Pick<Chat, 'lock'> & Partial<Pick<Chat, 'id' | 'attachments'>> }): AgentTool[] {
  const { user } = o;
  const hidden = o.chat.lock === 'unlocked';
  const run = () => skillsForRun(user, { hidden });
  type Row = { id: string; name: string; hidden: number };
  const rows = () => (db.prepare('SELECT id, name, hidden FROM skills WHERE owner_id = ?').all(user.id) as unknown as Row[]).filter((r) => hidden || !r.hidden);
  const own = (name: string) => rows().find((r) => r.name.toLowerCase() === name.toLowerCase()) ?? rows().find((r) => loose(r.name) === loose(name));

  /** The skill meant: an unsaved draft of this chat first (a change on top of a change), else the saved one. */
  const target = (wanted: string): { name: string; replaceId: string | null; before: Files; files: Files } => {
    const drafts = openDrafts(user.id, o.chat.id);
    const attached = (o.chat.attachments ?? []).filter((a) => a.kind === 'skill');
    const name = wanted || drafts[0]?.name || (attached.length === 1 ? attached[0].name : '');
    if (!name) throw new Error('Say which skill. list_skills shows them.');
    const d = drafts.find((x) => loose(x.name) === loose(name));
    const row = own(d?.name ?? name);
    if (d && (!d.replaceId || row)) return { name: d.name, replaceId: d.replaceId, before: d.before, files: d.files };
    if (!row) throw new Error(`You have no skill named "${name}" here. Your skills: ${rows().map((r) => r.name).slice(0, 60).join(', ') || '(none)'}.`);
    return { name: row.name, replaceId: row.id, before: {}, files: {} };
  };
  /** A file as the draft has it, else as saved. */
  const current = (t: { replaceId: string | null; files: Files }, path: string) => t.files[path] ?? (t.replaceId ? skillFileData(t.replaceId).get(path)?.toString('utf8') : undefined);
  const drafted = (ev: ReturnType<typeof makeDraft>, what: string) => ({
    text: `${what} "${ev.name}" is drafted. The user now sees it as a card in this answer, with a Save button. It is NOT saved yet. Say in one or two sentences what ${ev.isNew ? 'it does' : 'you changed'} and that they can press Save on the card; do not paste the skill's text.`,
    event: ev,
  });

  return [
    {
      def: fn(
        'create_skill',
        `Draft a new HiveMind skill: the user gets a card with a Save button (it then is in the Skills tab, for chats and workflows). Use this — not create_project, a file or a code block — whenever the user asks to make or write a skill. ${SKILL_GUIDE}`,
        {
          name: { type: 'string', description: 'Short skill name, e.g. "commit-messages"' },
          description: { type: 'string', description: 'When to use it (the trigger), one or two sentences' },
          instructions: { type: 'string', description: 'The skill body in Markdown: steps, rules, examples' },
          files: FILES,
        },
        ['name', 'description', 'instructions'],
      ),
      label: (a) => `Making skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const name = cleanName(text(a.name));
        const description = text(a.description);
        const body = text(a.instructions);
        if (!name) throw new Error('Give the skill a name');
        if (!description) throw new Error('Give a description: when the skill should be used');
        if (!body) throw new Error('Give the instructions (the skill body)');
        if (own(name)) throw new Error(`You already have a skill named "${own(name)!.name}": use update_skill to change it, or pick another name.`);
        const files: Files = { 'SKILL.md': toSkillMd({ name, description: description.replace(/\s+/g, ' '), body, rawExtra: '' }) };
        for (const f of extraFiles(a.files)) files[f.path] = f.data.toString('utf8');
        return drafted(makeDraft({ ownerId: user.id, chatId: o.chat.id, hidden, files, before: {} }), 'New skill');
      },
    },
    {
      def: fn(
        'read_skill',
        "Read one of the user's skills exactly as it is written now (SKILL.md, or another file of it). Always do this before update_skill.",
        { name: { type: 'string', description: 'The skill' }, path: { type: 'string', description: 'Another file of the skill (default SKILL.md)' } },
        ['name'],
      ),
      label: (a) => `Reading skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const t = target(text(a.name));
        const path = text(a.path) || 'SKILL.md';
        const got = current(t, path);
        const names = [...new Set([...Object.keys(t.files), ...(t.replaceId ? skillFileData(t.replaceId).keys() : [])])];
        if (got === undefined) throw new Error(`"${t.name}" has no file ${path}. Its files: ${names.join(', ')}`);
        const cut = got.length > 30_000 ? `${got.slice(0, 30_000)}\n(… cut off at 30000 characters)` : got;
        return { text: `${t.name}/${path}${names.length > 1 ? ` (all files: ${names.join(', ')})` : ''}:\n\n${cut}\n\n---\n(End of the file. Nothing is changed yet. If the user wants a change: your next step is a call to update_skill with edits or append, not an answer.)` };
      },
    },
    {
      def: fn(
        'update_skill',
        `Change one of the user's own HiveMind skills: the user gets a card with exactly what changes and a Save button. First read_skill. Then give only what changes: "edits" for pieces of the text, "append" to add to the end; "instructions" only for a complete rewrite. ${SKILL_GUIDE}`,
        {
          name: { type: 'string', description: 'The skill to change' },
          edits: {
            type: 'array',
            description: 'Changes in the skill body: find = text copied exactly from read_skill, replace = the new text ("" removes it)',
            items: { type: 'object', properties: { find: { type: 'string' }, replace: { type: 'string' } }, required: ['find', 'replace'] },
          },
          append: { type: 'string', description: 'New Markdown to add at the end of the skill' },
          description: { type: 'string', description: 'New description (when to use it)' },
          instructions: { type: 'string', description: 'Only for a complete rewrite: the whole new body, with everything that must stay' },
          files: FILES,
        },
        ['name'],
      ),
      label: (a) => `Updating skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const t = target(text(a.name));
        const md = current(t, 'SKILL.md') ?? '';
        const old = readSkillText(md, 'SKILL.md', { folder: t.name });
        const whole = text(a.instructions);
        // A small model "rewriting" a long skill leaves most of it out: refused, unless it really replaces most of it.
        if (whole && old.body.length > 1200 && whole.length < old.body.length * 0.5)
          throw new Error(`These instructions are much shorter than the skill (${whole.length} of ${old.body.length} characters), so most of it would be lost. Use edits or append for the part that changes.`);
        let body = applyEdits(whole || old.body, a.edits);
        if (text(a.append)) body = `${body.trimEnd()}\n\n${text(a.append)}`;
        const description = (text(a.description) || old.description).replace(/\s+/g, ' ');
        const files = { ...t.files };
        const before = { ...t.before };
        const put = (path: string, data: string) => {
          if (data === current(t, path)) return false;
          if (t.replaceId && before[path] === undefined) {
            const saved = skillFileData(t.replaceId).get(path)?.toString('utf8');
            if (saved !== undefined) before[path] = saved;
          }
          files[path] = data;
          return true;
        };
        let changed = false;
        const sameAbout = description === old.description.replace(/\s+/g, ' ');
        const was = old.body.replace(/\r\n/g, '\n').trim();
        if (body.trim() !== was || !sameAbout) {
          // Only the body changes: the front matter stays exactly as written (no re-quoted description in the card).
          const text = md.replace(/\r\n/g, '\n');
          const at = sameAbout && was ? text.lastIndexOf(was) : -1;
          changed = put('SKILL.md', at > 0 ? `${text.slice(0, at)}${body.trim()}\n` : toSkillMd({ ...old, name: t.name, description, body }));
        }
        for (const f of extraFiles(a.files)) changed = put(f.path, f.data.toString('utf8')) || changed;
        if (!changed) throw new Error('Nothing changed: give edits, append, a description, instructions or files that differ from what the skill says now.');
        return drafted(makeDraft({ ownerId: user.id, chatId: o.chat.id, hidden, replaceId: t.replaceId, files, before }), 'The change to skill');
      },
    },
    {
      def: fn('save_skill', 'Save the skill drafted in this chat. Only because the user asked to save it in their message.', { name: { type: 'string', description: 'The drafted skill' } }, []),
      label: (a) => `Saving skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const drafts = openDrafts(user.id, o.chat.id);
        const d = text(a.name) ? drafts.find((x) => loose(x.name) === loose(text(a.name))) : drafts[0];
        if (!d) throw new Error('There is no unsaved skill draft in this chat: make one with create_skill or update_skill.');
        const r = saveDraft(user, d.id);
        return {
          text: `Saved skill "${r.skill.name}" in HiveMind: Skills → ${r.skill.name}${d.hidden ? ' (locked: only in unlock mode)' : ''}. Tell the user, and offer "Try it now" (try_skill with a short test prompt).`,
          link: '/?tab=skills',
          ...(r.created && { artifact: { kind: 'skill' as const, id: r.skill.id, name: r.skill.name } }),
        };
      },
    },
    {
      def: fn('list_skills', 'List the HiveMind skills this chat may use (name and when to use it).', {}, []),
      label: () => 'Listing skills',
      run: async () => {
        const list = run().list();
        if (!list.length) return { text: 'No skills yet. create_skill makes one.' };
        return { text: list.map((s) => `- ${s.name}: ${s.description}`).join('\n'), link: '/?tab=skills' };
      },
    },
    {
      def: fn(
        'try_skill',
        'Try a HiveMind skill on a short test prompt ("Try it now"): returns the skill\'s instructions; then answer the test prompt by following them.',
        { name: { type: 'string', description: 'The skill' }, prompt: { type: 'string', description: 'A small test prompt for it' } },
        ['name', 'prompt'],
      ),
      label: (a) => `Trying skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const name = text(a.name);
        // A draft that is not saved yet can be tried too.
        const draft = openDrafts(user.id, o.chat.id).find((d) => loose(d.name) === loose(name));
        const loaded = draft?.files['SKILL.md'] ?? run().load(own(name)?.name ?? name);
        if (!loaded) throw new Error(`No skill named "${name}" that this chat may use.`);
        return { text: `${loaded}\n\n---\nNow follow the skill above for this test prompt, and show the result: ${text(a.prompt) || 'a small example of your own'}` };
      },
    },
  ];
}

/** R127: a SKILL.md the model typed in its answer becomes a draft: a change of your skill with that name, or a new one. */
export function draftFromAnswer(user: User, chat: Pick<Chat, 'id' | 'lock'>, answer: string): ReturnType<typeof makeDraft> | undefined {
  const md = skillInAnswer(answer);
  if (!md) return;
  try {
    const hidden = chat.lock === 'unlocked';
    const name = readSkillText(md, 'SKILL.md').name;
    const row = db.prepare('SELECT id, hidden FROM skills WHERE owner_id = ? AND name = ? COLLATE NOCASE').get(user.id, name) as { id: string; hidden: number } | undefined;
    if (row?.hidden && !hidden) return;
    const saved = row && skillFileData(row.id).get('SKILL.md')?.toString('utf8');
    if (saved?.trim() === md.trim()) return; // only showed it
    return makeDraft({ ownerId: user.id, chatId: chat.id, hidden, replaceId: row?.id, files: { 'SKILL.md': md }, before: saved === undefined ? {} : { 'SKILL.md': saved } });
  } catch {
    return; // not a usable skill: just text
  }
}
