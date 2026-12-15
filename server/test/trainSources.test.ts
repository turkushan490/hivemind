import { describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { trainFitFor } from '../src/lab/hereticSources.js';
import { setUnlocked } from '../src/services/unlock.js';
import { bearer, testApp } from './helpers.js';
import { examplesFor, listSources, pairsOf } from '../src/lab/trainSources.js';

const GB = 1e9;

describe('R100: Build an AI data sources', () => {
  it('turns a conversation into question → answer pairs, without errors or empty answers', () => {
    const pairs = pairsOf([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'Hello!' },
      { role: 'user', text: 'do x' },
      { role: 'assistant', text: 'Error: model failed: boom' },
      { role: 'user', text: 'again' },
      { role: 'assistant', text: 'Done.' },
    ]);
    expect(pairs.map((p) => p.output)).toEqual(['Hello!', 'Done.']);
    expect(pairs[1].input).toMatch(/User: hi[\s\S]*User: again$/);
  });

  it('only offers and uses hidden chats after the PIN', async () => {
    const { app } = await testApp('build-sources', [['b1', 'admin']]);
    const ins = db.prepare("INSERT INTO chats (id, owner_id, title, lock) VALUES (?, 'b1', ?, ?)");
    ins.run('open1', 'Open chat', 'locked');
    ins.run('hid1', 'Hidden chat', 'unlocked');
    const msg = db.prepare('INSERT INTO chat_messages (id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const c of ['open1', 'hid1']) {
      msg.run(`${c}-q`, c, 'user', `question in ${c}`, '2026-01-01');
      msg.run(`${c}-a`, c, 'assistant', `answer in ${c}`, '2026-01-02');
    }
    db.prepare("INSERT INTO memory (owner_id, key, text) VALUES ('b1', 'servers', 'Tower is the Unraid box')").run();
    const user = { id: 'b1', username: 'b1', role: 'admin' as const };
    setUnlocked(user, false);
    expect(listSources(user).chats.map((c) => c.id)).toEqual(['open1']);
    const locked = examplesFor(user, { chats: ['open1', 'hid1'], memoryKeys: ['servers'] }, ['knowledge']);
    expect(locked.items.map((i) => i.output)).toEqual(['answer in open1', 'Tower is the Unraid box', 'Tower is the Unraid box']);
    expect(locked.skipped.hidden_locked).toBe(1);
    expect(locked.items[0].system).toMatch(/facts about the user/);
    setUnlocked(user, true);
    expect(listSources(user).chats.map((c) => c.id).sort()).toEqual(['hid1', 'open1']);
    expect(examplesFor(user, { chats: ['hid1'] }, []).items[0].output).toBe('answer in hid1');
    setUnlocked(user, false);

    const preview = (await app.inject({ method: 'POST', url: '/api/lab/build/preview', headers: bearer('b1'), payload: { pick: { chats: ['open1'] }, goals: ['style', 'nope'] } })).json();
    expect(preview).toMatchObject({ examples: 1, samples: [{ output: 'answer in open1' }] });
    await app.close();
  });

  it('says honestly whether a model can be trained on one GPU', () => {
    const hw = { vramBytes: 19.2 * GB, maxGpuBytes: 15.6 * GB, ramBytes: 77 * GB };
    expect(trainFitFor(2e9, hw)).toMatchObject({ ok: true, load4bit: false });
    expect(trainFitFor(8e9, hw)).toMatchObject({ ok: true, load4bit: true });
    expect(trainFitFor(27e9, hw)).toMatchObject({ ok: false, why: expect.stringMatching(/bigger GPU/) });
  });
});
