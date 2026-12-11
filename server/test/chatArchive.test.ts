import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';
import type { AgentTool } from '../src/agent/chatAgent.js';

let app: FastifyInstance;
let dataDir: string;
let store: typeof import('../src/services/chatStore.js');
let arc: typeof import('../src/services/chatArchive.js');
let agent: typeof import('../src/agent/chatAgent.js');
let deps: typeof import('../src/agent/chatAgentDeps.js');

beforeAll(async () => {
  ({ app } = await testApp('chatarchive'));
  dataDir = process.env.DATA_DIR!;
  store = await import('../src/services/chatStore.js');
  arc = await import('../src/services/chatArchive.js');
  agent = await import('../src/agent/chatAgent.js');
  deps = await import('../src/agent/chatAgentDeps.js');
});

const sig = new AbortController().signal;
const tool = (list: AgentTool[], name: string) => list.find((t) => t.def.function.name === name)!;

/** A fake chat with a question, an answer with a tool step and a picture. */
function fakeChat(title: string, lock: 'locked' | 'unlocked', ask: string, answer: string) {
  const c = store.createChat('u1', { title, lock });
  store.appendMessage('u1', c.id, { role: 'user', text: ask });
  store.appendMessage('u1', c.id, {
    role: 'assistant',
    text: answer,
    images: [`chats/${c.id}/pic-1.png`],
    meta: { model: 'p/n' },
    events: [{ type: 'tool', name: 'write_file', status: 'done', link: '/api/projects/site/abc/' } as never],
  });
  return c;
}

describe('chat archive', () => {
  it('archive all: the list empties (pinned and open stay), MD + gz exist, recall finds it, restore gives the same messages', async () => {
    const gengar = fakeChat('Gengar site', 'locked', 'Make a Gengar fan site', 'Decided: purple theme with a ghost font. Site is at site/abc.');
    const pinned = fakeChat('Pinned one', 'locked', 'keep me', 'ok');
    store.pinChat('u1', pinned.id, true);
    const open = fakeChat('Open one', 'locked', 'still talking', 'yes');
    const before = store.listMessages('u1', gengar.id);

    const res = await app.inject({ method: 'POST', url: '/api/chats/archive', headers: bearer(), payload: { all: true, open: open.id } });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { archived: { id: string; path: string; hidden: boolean }[] };
    expect(body.archived.map((a) => a.id)).toEqual([gengar.id]);
    expect(store.listChats('u1').map((c) => c.id).sort()).toEqual([pinned.id, open.id].sort());

    const md = join(dataDir, 'memory', 'u1', body.archived[0].path);
    const gz = md.replace(/\.md$/, '.jsonl.gz');
    expect(body.archived[0].path).toMatch(/^chat-archive\/\d{4}-\d{2}\/gengar-site-.+\.md$/);
    expect(existsSync(md) && existsSync(gz)).toBe(true);
    const summary = readFileSync(md, 'utf8');
    expect(summary).toMatch(/# Gengar site/);
    expect(summary).toMatch(/Make a Gengar fan site/);
    expect(summary).toMatch(/pic-1\.png\]\(\/api\/files\/raw\?path=/);
    expect(gunzipSync(readFileSync(gz)).toString('utf8')).toMatch(/purple theme/);

    // Recall: summaries first ...
    expect(arc.searchArchive('u1', 'locked', 'Gengar site')[0]).toMatchObject({ id: gengar.id, where: 'summary' });
    // ... then the full text, through the agent's tools.
    const tools = agent.archiveTools(deps.defaultChatDeps().chatArchive!, 'u1', 'locked');
    expect((await tool(tools, 'archive_search').run({ query: 'gengar ghost font' }, sig)).text).toMatch(/Gengar site/);
    expect((await tool(tools, 'archive_read').run({ id: gengar.id }, sig)).text).toMatch(/purple theme with a ghost font/);

    // The Memory page lists it; Restore brings it back whole.
    const listed = (await app.inject({ method: 'GET', url: '/api/chat-archive', headers: bearer() })).json() as { chats: { id: string; messages: number }[] };
    expect(listed.chats).toMatchObject([{ id: gengar.id, messages: 2 }]);
    const back = await app.inject({ method: 'POST', url: '/api/chat-archive/restore', headers: bearer(), payload: { path: body.archived[0].path } });
    expect(back.statusCode, back.body).toBe(200);
    expect(store.listMessages('u1', gengar.id)).toEqual(before);
    expect(store.getChat('u1', gengar.id).title).toBe('Gengar site');
    expect(existsSync(md) || existsSync(gz)).toBe(false);
  });

  it('the full text is searched when the summary has no match', () => {
    const c = fakeChat('Plain title', 'locked', 'hello', 'x');
    store.appendMessage('u1', c.id, { role: 'assistant', text: 'We agreed on teal buttons.' });
    store.appendMessage('u1', c.id, { role: 'user', text: 'thanks' });
    store.appendMessage('u1', c.id, { role: 'assistant', text: 'You are welcome.' });
    arc.archiveChat('u1', c.id);
    expect(arc.searchArchive('u1', 'locked', 'teal buttons')[0]).toMatchObject({ id: c.id, where: 'full text' });
  });

  it('unlocked chats go to the hidden memory; a locked chat never finds them', async () => {
    const secret = fakeChat('Night pictures', 'unlocked', 'make the moonlit pictures', 'Made 4 moonlit pictures.');
    const res = await app.inject({ method: 'POST', url: '/api/chats/archive', headers: bearer(), payload: { ids: [secret.id] } });
    const a = (res.json() as { archived: { path: string; hidden: boolean }[] }).archived[0];
    expect(a.hidden).toBe(true);
    expect(existsSync(join(dataDir, 'memory-hidden', 'u1', a.path))).toBe(true);
    expect(existsSync(join(dataDir, 'memory', 'u1', a.path))).toBe(false);
    expect(arc.searchArchive('u1', 'locked', 'moonlit pictures')).toEqual([]);
    expect(arc.searchArchive('u1', 'unlocked', 'moonlit pictures')[0]?.id).toBe(secret.id);
    // The hidden list needs unlock mode.
    expect((await app.inject({ method: 'GET', url: '/api/chat-archive?space=unlocked', headers: bearer() })).statusCode).toBe(403);
  });

  it('a better summary replaces the plain one, keeping the head and the files', () => {
    const c = fakeChat('Summary swap', 'locked', 'question', 'answer');
    const r = arc.archiveChat('u1', c.id);
    expect(arc.replaceSummary('u1', r.space, r.path, '- The user wanted X\n- Decided Y', 'p/desk')).toBe(true);
    const md = readFileSync(join(dataDir, 'memory', 'u1', r.path), 'utf8');
    expect(md).toMatch(/summary by p\/desk/);
    expect(md).toMatch(/## Summary\n\n- The user wanted X\n- Decided Y\n/);
    expect(md).toMatch(/## Files and pictures/);
    expect(md).not.toMatch(/### What was asked/);
  });

  it('the "saved to memory" step links to the fact on the Memory page', async () => {
    const t = agent.memoryTools(deps.defaultChatDeps().chatMemory!, 'u1', 'locked');
    const r = await tool(t, 'memory_save').run({ name: 'Favourite colour', fact: 'Purple' }, sig);
    expect(r.link).toBe('/?tab=memory&chatmem=locked&fact=favourite-colour.md');
  });
});
