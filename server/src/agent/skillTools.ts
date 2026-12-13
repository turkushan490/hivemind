// R89: the chat agent makes real HiveMind skills (Skills tab), not project files to download. Everything goes through
// the skills service, with the same lock rules as the rest: an unlocked chat's new skills are locked (hidden), a
// locked chat never sees or changes a locked skill.
import type { Chat } from '@hivemind/shared';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { saveSkill, skillsForRun } from '../services/skills.js';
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

export function skillTools(o: { user: User; chat: Pick<Chat, 'lock'> }): AgentTool[] {
  const { user } = o;
  const hidden = o.chat.lock === 'unlocked';
  const run = () => skillsForRun(user, { hidden });
  const own = (name: string) => db.prepare('SELECT id, name, hidden FROM skills WHERE owner_id = ? AND name = ? COLLATE NOCASE').get(user.id, name) as { id: string; name: string; hidden: number } | undefined;
  const where = (name: string, locked: boolean) =>
    `It is in HiveMind: Skills → ${name}${locked ? ' (locked: only in unlock mode)' : ''}. Tell the user where it is, and offer "Try it now" (try_skill with a short test prompt).`;

  return [
    {
      def: fn(
        'create_skill',
        `Make a real HiveMind skill and save it in HiveMind (Skills tab), so it can be attached to chats and workflows. Use this — not create_project or a file to download — whenever the user asks to make, write or save a skill. ${SKILL_GUIDE}`,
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
        if (own(name)) throw new Error(`You already have a skill named "${name}": use update_skill to change it, or pick another name.`);
        const md = toSkillMd({ name, description: description.replace(/\s+/g, ' '), body, rawExtra: '' });
        const r = saveSkill(user, [{ path: 'SKILL.md', data: Buffer.from(md) }, ...extraFiles(a.files)], { fallbackName: name, run: true });
        if (hidden) db.prepare('UPDATE skills SET hidden = 1, shared = 0 WHERE id = ?').run(r.skill.id);
        const skipped = r.skipped.length ? ` Left out (not text or too big): ${r.skipped.join(', ')}.` : '';
        return {
          text: `Saved skill "${r.skill.name}" with ${r.skill.files.length} file(s).${skipped} ${where(r.skill.name, hidden)}`,
          link: '/?tab=skills',
          artifact: { kind: 'skill', id: r.skill.id, name: r.skill.name },
        };
      },
    },
    {
      def: fn(
        'update_skill',
        `Change one of the user's own HiveMind skills: a new description, new instructions, or extra files added/replaced. Only what you give changes. ${SKILL_GUIDE}`,
        {
          name: { type: 'string', description: 'The skill to change' },
          description: { type: 'string', description: 'New description (when to use it)' },
          instructions: { type: 'string', description: 'New skill body in Markdown (replaces the old one)' },
          files: FILES,
        },
        ['name'],
      ),
      label: (a) => `Updating skill ${String(a.name ?? '')}`.trim(),
      run: async (a) => {
        const row = own(text(a.name));
        if (!row || (row.hidden && !hidden)) throw new Error(`You have no skill named "${text(a.name)}" here. list_skills shows them; create_skill makes a new one.`);
        const files = new Map<string, Buffer>((run().raw(row.name) ?? []).map((f) => [f.path, Buffer.from(f.text)]));
        const old = readSkillText(files.get('SKILL.md')?.toString('utf8') ?? '', 'SKILL.md', { folder: row.name });
        const description = text(a.description) || old.description;
        const body = text(a.instructions) || old.body;
        files.set('SKILL.md', Buffer.from(toSkillMd({ ...old, name: row.name, description: description.replace(/\s+/g, ' '), body })));
        for (const f of extraFiles(a.files)) files.set(f.path, f.data);
        const r = saveSkill(user, [...files].map(([path, data]) => ({ path, data })), { replaceId: row.id, fallbackName: row.name, run: true });
        return { text: `Updated skill "${r.skill.name}". ${where(r.skill.name, !!row.hidden)}`, link: '/?tab=skills', artifact: { kind: 'skill', id: r.skill.id, name: r.skill.name } };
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
        const loaded = run().load(name);
        if (!loaded) throw new Error(`No skill named "${name}" that this chat may use.`);
        return { text: `${loaded}\n\n---\nNow follow the skill above for this test prompt, and show the result: ${text(a.prompt) || 'a small example of your own'}` };
      },
    },
  ];
}
