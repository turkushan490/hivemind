import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bearer, testApp } from './helpers.js';

/** R89: the chat agent makes, updates, lists and tries real HiveMind skills; an unlocked chat's skills are locked. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let mod: typeof import('../src/agent/skillTools.js');
let preset: typeof import('../src/agent/chatAgent.js')['chatPresetTools'];
const user = { id: 'u1', username: 'u1', role: 'admin' } as never;
const signal = new AbortController().signal;
const chats: Record<string, { id: string; lock: string; attachments: unknown[] }> = {};
const tool = (lock: 'locked' | 'unlocked', name: string, chat = chats[lock]) => mod.skillTools({ user, chat: chat as never }).find((t) => t.def.function.name === name)!;
/** Drafts with the tool, then presses Save (here: the save_skill tool). */
const make = async (lock: 'locked' | 'unlocked', name: string, args: Record<string, unknown>) => {
  const r = await tool(lock, name).run(args, signal);
  const saved = await tool(lock, 'save_skill').run({}, signal);
  return { r, saved };
};

beforeAll(async () => {
  ({ app, db } = await testApp('skilltools', [['u1', 'admin'], ['u2', 'user']]));
  const store = await import('../src/services/chatStore.js');
  for (const lock of ['locked', 'unlocked'] as const) chats[lock] = store.createChat('u1', { title: lock, lock } as never) as never;
  mod = await import('../src/agent/skillTools.js');
  preset = (await import('../src/agent/chatAgent.js')).chatPresetTools;
});
afterAll(() => app.close());

const md = (name: string) => (db.prepare('SELECT id FROM skills WHERE name = ?').get(name) as { id: string } | undefined)?.id;

describe('skill tools', () => {
  it('create_skill only drafts (a card); Save makes the skill, with its files', async () => {
    const r = await tool('locked', 'create_skill').run(
      { name: 'haiku-writer', description: 'Use when the user asks for a haiku.', instructions: '1. Count 5-7-5.\n2. Write it.', files: [{ path: 'examples.md', content: 'old pond' }] },
      signal,
    );
    expect(r.event).toMatchObject({ type: 'skill', name: 'haiku-writer', isNew: true });
    expect(r.text).toContain('NOT saved yet');
    expect(md('haiku-writer')).toBeUndefined();
    const id = (r.event as { id: string }).id;
    const view = (await app.inject({ method: 'GET', url: `/api/chat/skill-drafts/${id}`, headers: bearer('u1') })).json();
    expect(view).toMatchObject({ status: 'open', isNew: true, files: [{ path: 'SKILL.md' }, { path: 'examples.md' }] });
    expect((await app.inject({ method: 'GET', url: `/api/chat/skill-drafts/${id}`, headers: bearer('u2') })).statusCode).toBe(404);
    const saved = await app.inject({ method: 'POST', url: `/api/chat/skill-drafts/${id}/save`, headers: bearer('u1'), payload: {} });
    expect(saved.json()).toMatchObject({ status: 'saved' });
    const row = db.prepare("SELECT * FROM skills WHERE name = 'haiku-writer'").get() as { hidden: number; description: string };
    expect(row).toMatchObject({ hidden: 0, description: 'Use when the user asks for a haiku.' });
    expect((await app.inject({ method: 'POST', url: `/api/chat/skill-drafts/${id}/save`, headers: bearer('u1'), payload: {} })).statusCode).toBe(400);
    await expect(tool('locked', 'create_skill').run({ name: 'haiku writer', description: 'x', instructions: 'y' }, signal)).rejects.toThrow(/update_skill/);
  });

  it('update_skill changes a piece, on top of an unsaved draft, and keeps every other file (also a big one)', async () => {
    const { skillFileData, skillsDir } = await import('../src/services/skills.js');
    const id = md('haiku-writer')!;
    writeFileSync(join(skillsDir, id, 'big.md'), 'x'.repeat(90_000));
    expect((await tool('locked', 'read_skill').run({ name: 'Haiku Writer' }, signal)).text).toContain('1. Count 5-7-5.');
    await tool('locked', 'update_skill').run({ name: 'haiku writer', edits: [{ find: '2. Write it.', replace: '2. Write it in Dutch.' }] }, signal);
    const second = await tool('locked', 'update_skill').run({ append: '3. Add a title.' }, signal); // "also add …": no name
    expect(skillFileData(id).get('SKILL.md')!.toString()).not.toContain('Dutch');
    const view = (await app.inject({ method: 'GET', url: `/api/chat/skill-drafts/${(second.event as { id: string }).id}`, headers: bearer('u1') })).json();
    expect(view.files).toHaveLength(1);
    expect(view.files[0].diff).toContain('- 2. Write it.');
    expect(view.files[0].diff).toContain('+ 3. Add a title.');
    expect(view.files[0].diff).not.toMatch(/^[+-] description/m); // the front matter stays as written
    expect(mod.draftNote('u1', chats.locked as never)).toContain('haiku-writer');
    const t = await tool('locked', 'try_skill').run({ name: 'haiku-writer', prompt: 'autumn' }, signal);
    expect(t.text).toContain('in Dutch');
    await tool('locked', 'save_skill').run({}, signal);
    const now = skillFileData(id);
    expect(now.get('SKILL.md')!.toString()).toMatch(/1\. Count 5-7-5\.[\s\S]*in Dutch[\s\S]*3\. Add a title/);
    expect(now.get('big.md')!.length).toBe(90_000);
    expect(now.get('examples.md')!.toString()).toBe('old pond');
  });

  it('says why an edit does not fit, and refuses a rewrite that loses most of the skill', async () => {
    await expect(tool('locked', 'update_skill').run({ name: 'haiku-writer', edits: [{ find: 'nope', replace: 'x' }] }, signal)).rejects.toThrow(/not in the skill/);
    await make('locked', 'create_skill', { name: 'long-one', description: 'Use when long.', instructions: 'A rule to keep.\n'.repeat(120) });
    await expect(tool('locked', 'update_skill').run({ name: 'long-one', instructions: 'Short.' }, signal)).rejects.toThrow(/would be lost/);
    await expect(tool('locked', 'update_skill').run({ name: 'unknown', append: 'x' }, signal)).rejects.toThrow(/Your skills: .*haiku-writer/);
  });

  it('a skill changed after the draft is not overwritten without asking', async () => {
    const r = await tool('locked', 'update_skill').run({ name: 'long-one', append: 'From the chat.' }, signal);
    const id = md('long-one')!;
    await app.inject({ method: 'PUT', url: `/api/skills/${id}/file`, headers: bearer('u1'), payload: { path: 'SKILL.md', text: '---\nname: long-one\ndescription: Edited by hand.\n---\n\nBy hand.\n' } });
    const url = `/api/chat/skill-drafts/${(r.event as { id: string }).id}/save`;
    const no = await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: {} });
    expect(no.statusCode).toBe(409);
    expect(no.json().error).toMatch(/was changed after this draft/);
    expect((await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { force: true } })).statusCode).toBe(200);
  });

  it('an unlocked chat saves it locked; a locked chat never sees or changes it', async () => {
    const { r } = await make('unlocked', 'create_skill', { name: 'private-one', description: 'Use when testing.', instructions: 'Do it.' });
    expect((db.prepare("SELECT hidden FROM skills WHERE name = 'private-one'").get() as { hidden: number }).hidden).toBe(1);
    expect((await app.inject({ method: 'GET', url: `/api/chat/skill-drafts/${(r.event as { id: string }).id}`, headers: bearer('u1') })).statusCode).toBe(403);
    expect((await tool('locked', 'list_skills').run({}, signal)).text).not.toContain('private-one');
    expect((await tool('unlocked', 'list_skills').run({}, signal)).text).toContain('private-one');
    const e = await tool('locked', 'update_skill').run({ name: 'private-one', instructions: 'x' }, signal).catch((x: Error) => x.message);
    expect(e).toMatch(/no skill named/);
    expect(String(e).split('Your skills:')[1]).not.toContain('private-one');
    await make('unlocked', 'update_skill', { name: 'private-one', instructions: 'Changed.' });
    expect((db.prepare("SELECT hidden FROM skills WHERE name = 'private-one'").get() as { hidden: number }).hidden).toBe(1);
  });

  it('a skill only typed in the answer becomes a draft too', () => {
    const text = 'Here it is:\n\n```markdown\n---\nname: typed-one\ndescription: Use when typed.\n---\n\nSteps:\n\n```\nexample\n```\n\nDone.\n```\nEnjoy!';
    expect(mod.draftFromAnswer(user, chats.locked as never, text)).toMatchObject({ type: 'skill', name: 'typed-one', isNew: true });
    expect(mod.draftFromAnswer(user, chats.locked as never, '```yaml\nname: x\n```')).toBeUndefined();
  });

  it('notices a change that was only claimed', () => {
    expect(mod.claimsSkillWork('also add allergens', 'Added step 2.5: "List allergens." Press Save on the card to apply it.', true)).toBe(true);
    expect(mod.claimsSkillWork('update my recipe skill', "I've updated the skill.", false)).toBe(true);
    expect(mod.claimsSkillWork('pas de skill aan', 'Ik heb stap 2 aangepast.', false)).toBe(true);
    expect(mod.claimsSkillWork('what did you change in the skill?', 'I added step 2.', true)).toBe(false);
    expect(mod.claimsSkillWork('update my skill', 'Which skill do you mean?', false)).toBe(false);
    expect(mod.claimsSkillWork('add a title to the page', 'Added a title.', false)).toBe(false);
  });

  it('follow-ups without the word "skill" keep the tools; saving only when asked', () => {
    expect(mod.skillFollowUp('u1', chats.locked as never, 'also add a rule about length')).toBe(true); // an open draft
    const fresh = { id: 'none', attachments: [{ kind: 'skill', name: 'haiku-writer' }] } as never;
    expect(mod.skillFollowUp('u1', fresh, 'change it so it rhymes')).toBe(true);
    expect(mod.skillFollowUp('u1', fresh, 'write one about autumn')).toBe(false);
    expect(['make a skill and save it', 'sla hem maar op', 'save it'].every(mod.asksToSave)).toBe(true);
    expect(['update the skill', "don't save it yet"].some(mod.asksToSave)).toBe(false);
  });

  it('a "Chat" chat offers the skill tools only when the message is about skills', () => {
    expect(preset('chat', 'make me a random skill')!('create_skill')).toBe(true);
    expect(preset('chat', 'hello there')!('create_skill')).toBe(false);
  });
});
