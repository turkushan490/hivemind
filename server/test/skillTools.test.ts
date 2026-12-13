import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

/** R89: the chat agent makes, updates, lists and tries real HiveMind skills; an unlocked chat's skills are locked. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let mod: typeof import('../src/agent/skillTools.js');
let preset: typeof import('../src/agent/chatAgent.js')['chatPresetTools'];
const user = { id: 'u1', username: 'u1', role: 'admin' } as never;
const signal = new AbortController().signal;
const tool = (lock: 'locked' | 'unlocked', name: string) => mod.skillTools({ user, chat: { lock } as never }).find((t) => t.def.function.name === name)!;

beforeAll(async () => {
  ({ app, db } = await testApp('skilltools', [['u1', 'admin']]));
  mod = await import('../src/agent/skillTools.js');
  preset = (await import('../src/agent/chatAgent.js')).chatPresetTools;
});
afterAll(() => app.close());

describe('skill tools', () => {
  it('create_skill saves a proper SKILL.md (+ files) and says where it is', async () => {
    const r = await tool('locked', 'create_skill').run(
      { name: 'haiku-writer', description: 'Use when the user asks for a haiku.', instructions: '1. Count 5-7-5.\n2. Write it.', files: [{ path: 'examples.md', content: 'old pond' }] },
      signal,
    );
    expect(r.text).toContain('Skills → haiku-writer');
    expect(r.text).toContain('Try it now');
    expect(r.artifact).toMatchObject({ kind: 'skill', name: 'haiku-writer' });
    const row = db.prepare("SELECT * FROM skills WHERE name = 'haiku-writer'").get() as { hidden: number; description: string };
    expect(row.hidden).toBe(0);
    expect(row.description).toBe('Use when the user asks for a haiku.');
    await expect(tool('locked', 'create_skill').run({ name: 'haiku-writer', description: 'x', instructions: 'y' }, signal)).rejects.toThrow(/update_skill/);
  });

  it('update_skill changes only what is given; try_skill returns its instructions', async () => {
    await tool('locked', 'update_skill').run({ name: 'haiku-writer', instructions: 'Write a haiku about the topic.' }, signal);
    const t = await tool('locked', 'try_skill').run({ name: 'haiku-writer', prompt: 'autumn' }, signal);
    expect(t.text).toContain('Write a haiku about the topic.');
    expect(t.text).toContain('Use when the user asks for a haiku.');
    expect(t.text).toContain('examples.md');
    expect(t.text).toContain('autumn');
  });

  it('an unlocked chat saves it locked; a locked chat never sees or changes it', async () => {
    await tool('unlocked', 'create_skill').run({ name: 'private-one', description: 'Use when testing.', instructions: 'Do it.' }, signal);
    expect((db.prepare("SELECT hidden FROM skills WHERE name = 'private-one'").get() as { hidden: number }).hidden).toBe(1);
    expect((await tool('locked', 'list_skills').run({}, signal)).text).not.toContain('private-one');
    expect((await tool('unlocked', 'list_skills').run({}, signal)).text).toContain('private-one');
    await expect(tool('locked', 'update_skill').run({ name: 'private-one', instructions: 'x' }, signal)).rejects.toThrow(/no skill/);
    await tool('unlocked', 'update_skill').run({ name: 'private-one', instructions: 'Changed.' }, signal);
    expect((db.prepare("SELECT hidden FROM skills WHERE name = 'private-one'").get() as { hidden: number }).hidden).toBe(1);
  });

  it('a "Chat" chat offers the skill tools only when the message is about skills', () => {
    expect(preset('chat', 'make me a random skill')!('create_skill')).toBe(true);
    expect(preset('chat', 'hello there')!('create_skill')).toBe(false);
  });
});
