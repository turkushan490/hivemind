import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

describe('HiveMind map and chat Markdown copies', () => {
  it('maps the whole HiveMind and one chat, and keeps every chat as Markdown', async () => {
    const { app } = await testApp('map');
    const store = await import('../src/services/chatStore.js');
    const { mirrorChat } = await import('../src/services/chatMirror.js');
    const locked = store.createChat('u1', { title: 'Snorlax site', lock: 'locked' });
    const open = store.createChat('u1', { title: 'Night talk', lock: 'unlocked' });
    store.appendMessage('u1', locked.id, { role: 'user', text: 'make a site' });
    store.appendMessage('u1', locked.id, {
      role: 'assistant',
      text: 'Done',
      meta: { model: 'ollama/qwen3.5:4b', stats: { outputTokens: 10, inputTokens: 90, seconds: 3 } } as never,
      events: [
        { type: 'watch', level: 'info', note: '🔀 Team for this task — qwen3.5:4b (fast) plans, looks around · OmniCoder (coding model) writes every code file · qwen3-vl (vision) checks pictures and screenshots. Why: x' },
        { type: 'tool', name: 'OmniCoder writes index.html (the coding model writes every code file)', status: 'done', link: '/api/projects/preview/P1.123.sig/index.html' },
        { type: 'tool', name: 'Testing Snorlax in a browser', status: 'done' },
      ] as never,
    });
    store.appendMessage('u1', open.id, { role: 'user', text: 'hi' });
    const { db } = await import('../src/db/index.js');
    await import('../src/services/skills.js');
    db.prepare("INSERT INTO skills (id, owner_id, name, folder, hidden) VALUES ('s1', 'u1', 'Normal skill', 'skills/s1', 0), ('s2', 'u1', 'Locked skill', 'skills/s2', 1)").run();
    const mem = await import('../src/services/memoryFiles.js');
    mem.write('u1', 'notes/me.md', '# Mine', { by: 'owner' });
    mem.write('u1', 'characters/jarvis/facts.md', '# Facts', { by: 'night' });
    mem.write('u1', 'archive/deleted/old.md', '# Old', { by: 'owner' });
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('w1', 'u1', 'Research', ?)").run(JSON.stringify({ nodes: [{ id: 'n1', type: 'llm', label: 'Writer', position: { x: 0, y: 0 }, config: { model: { providerId: 'ollama', model: 'omni:9b' }, skills: ['Normal skill'] } }], edges: [] }));
    const all = (await app.inject({ method: 'GET', url: '/api/map', headers: bearer() })).json() as { nodes: { id: string; kind: string; lock?: string; info: string }[]; links: { source: string; target: string }[]; tree: { label: string }[] };
    expect(all.nodes.find((n) => n.id === `chat:${locked.id}`)?.lock).toBe('locked');
    // Unlock mode is off: the unlocked area is not on the map at all.
    expect(all.nodes.some((n) => n.id === `chat:${open.id}` || n.id === 'hub:unlocked')).toBe(false);
    expect((await app.inject({ method: 'GET', url: `/api/chats/${open.id}/map`, headers: bearer() })).statusCode).toBe(403);
    expect(all.nodes.some((n) => n.id === 'skill:s1')).toBe(true);
    expect(all.nodes.some((n) => n.id === 'skill:s2')).toBe(false);
    expect(all.nodes.some((n) => n.id === 'model:ollama/qwen3.5:4b')).toBe(true);
    expect(all.nodes.some((n) => n.id === 'tool:Browser tests' && n.kind === 'helper')).toBe(true);
    expect(all.tree.map((t) => t.label)).toEqual(['Locked chats', 'Projects', 'Workflows', 'Memory', 'Models', 'Skills']);
    // Each chat apart: conversation, Markdown copy, files it made.
    expect(all.nodes.some((n) => n.id === `chat:${locked.id}:conv` && n.kind === 'conversation')).toBe(true);
    expect(all.nodes.some((n) => n.id === `chat:${locked.id}:md` && n.kind === 'mdfile')).toBe(true);
    expect(all.nodes.some((n) => n.id === 'file:P1/index.html')).toBe(true);
    // Memory: yours and the merged one (linked to its agent); never the deleted archive.
    expect(all.nodes.find((n) => n.id === 'mem:notes/me.md')?.info).toMatch(/written by you/);
    expect(all.nodes.find((n) => n.id === 'mem:characters/jarvis/facts.md')?.info).toMatch(/merged by night/);
    expect(all.links).toContainEqual(expect.objectContaining({ source: 'mem:characters/jarvis/facts.md', target: 'agent:night' }));
    expect(all.nodes.some((n) => n.id.startsWith('mem:archive/'))).toBe(false);
    // Workflow agent blocks on their own, linked to model and skill.
    expect(all.links).toContainEqual(expect.objectContaining({ source: 'block:w1:n1', target: 'model:ollama/omni:9b' }));
    expect(all.links).toContainEqual(expect.objectContaining({ source: 'block:w1:n1', target: 'skill:s1' }));
    const one = (await app.inject({ method: 'GET', url: `/api/chats/${locked.id}/map`, headers: bearer() })).json() as { nodes: { id: string; kind: string; info: string }[]; tree: { label: string; children?: { label: string }[] }[] };
    expect(one.nodes.find((n) => n.kind === 'core')?.info).toMatch(/Saved as chats-md\/user_u1\/locked\//);
    expect(one.nodes.some((n) => n.kind === 'file' && n.id.endsWith('index.html'))).toBe(true);
    expect(one.nodes.some((n) => n.id === 'tool:Coding model writes code')).toBe(true);
    expect(one.tree.find((t) => t.label.startsWith('Why it switched'))?.children?.[0].label).toMatch(/Team for this task/);
    const user = { id: 'u1', username: 'user_u1', role: 'admin' as const };
    mirrorChat(user, locked.id);
    const file = join(process.env.DATA_DIR!, 'chats-md', 'user_u1', 'locked', locked.createdAt.slice(0, 7), `Snorlax site-${locked.id}.md`);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('make a site');
    store.setLock('u1', locked.id, 'unlocked');
    mirrorChat(user, locked.id);
    expect(existsSync(file)).toBe(false);
    await app.close();
  });
});
