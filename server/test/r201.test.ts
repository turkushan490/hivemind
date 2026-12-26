// R201: a 3D file the user drops in the chat (GLB, STL, OBJ, FBX) can be the start of a model.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.fn();
vi.mock('../src/services/blender.js', async (orig) => ({ ...(await orig<object>()), blenderAvailable: () => true, model3dAvailable: () => true, runBlender: (o: unknown) => run(o) }));
const { droppedModels, model3dNote, model3dTool, turnHasFile3d } = await import('../src/agent/model3dTool.js');
const { safePath } = await import('../src/services/files.js');

const put = (path: string, data: string) => {
  const p = safePath(path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
};
const sig = () => new AbortController().signal;
const file = (name: string) => ({ files: [{ name, path: `chats/x/files/${name}` }] });

describe('a dropped 3D file', () => {
  beforeEach(() => run.mockReset().mockResolvedValue({ ok: false, error: 'boom' }));

  it('makes the turn about 3D, now or shortly after when the words fit', () => {
    expect(turnHasFile3d({ text: 'use this', meta: file('Nido.GLB') }, [], true)).toBe(true);
    expect(turnHasFile3d({ text: 'hello', meta: file('notes.txt') }, [], true)).toBe(false);
    const before = [{ role: 'user', meta: file('nido.stl') }, { role: 'assistant' }];
    expect(turnHasFile3d({ text: 'take the horn off' }, before, true)).toBe(true);
    expect(turnHasFile3d({ text: 'write a poem about cats' }, before, true)).toBe(false);
    expect(turnHasFile3d({ text: 'use this', meta: file('nido.glb') }, [], false)).toBe(false);
  });

  it('the AI is told which files there are; models made here are not in that list', () => {
    put('chats/c201/files/nido.glb', 'GLB');
    put('chats/c201/files/notes.txt', 'x');
    put('chats/c201/3d/box-v1/box.glb', 'x');
    expect(droppedModels('c201').map((f) => f.name)).toEqual(['nido.glb']);
    const note = model3dNote('c201');
    expect(note).toContain('open_file("nido.glb"');
    expect(note).toContain('take(model');
    expect(model3dNote('c201-none')).not.toContain('3D FILES THE USER PUT');
  });

  it('gives Blender the file the script opens, and says which files there are for a wrong name', async () => {
    put('chats/c201/files/nido.glb', 'GLB');
    const t = model3dTool({ user: { id: 'u' }, chat: { id: 'c201', lock: 'locked' } });
    await t.run({ name: 'nido', script: 'model = open_file("Nido.glb", height=120)' }, sig());
    expect(run).toHaveBeenCalledTimes(1);
    const files = (run.mock.calls[0][0] as { files: { name: string; ext: string; data: Buffer }[] }).files;
    expect(files.map((f) => [f.name, f.ext, f.data.toString()])).toEqual([['Nido.glb', 'glb', 'GLB']]);
    const wrong = await t.run({ name: 'nido', script: 'model = open_file("dragon.stl")' }, sig());
    expect(wrong.failed).toBe(true);
    expect(wrong.text).toMatch(/no file "dragon\.stl"[\s\S]*nido\.glb/);
    const text = await t.run({ name: 'nido', script: 'model = open_file("../../secret.key")' }, sig());
    expect(text.failed).toBe(true);
    const loose = await t.run({ name: 'nido', script: 'n = "nido.glb"\nmodel = open_file(n)' }, sig());
    expect(loose.text).toMatch(/written out/);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
