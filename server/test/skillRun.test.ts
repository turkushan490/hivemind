// R340: a skill that brings its own Python programs works in a chat.
import { spawnSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const py = ['python3', 'python'].find((b) => spawnSync(b, ['-c', 'print(1)']).stdout?.toString().trim() === '1');
let m: typeof import('../src/agent/skillRun.js');
let skills: typeof import('../src/services/skills.js');
let user: { id: string; username: string; role: string };
let chat: never;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const MAKE = `import os, sys, time
step, pic, out = sys.argv[1:4]
os.makedirs(out + '/work', exist_ok=True)
if step == 'bad':
    raise SystemExit('no good picture')
open(out + '/work/inside.txt', 'w').write('x')
open(out + '/work/sheet.png', 'wb').write(open(pic, 'rb').read())
open(out + '/' + sys.argv[5] + '.obj', 'w').write(open(sys.argv[7]).read() if len(sys.argv) > 7 else 'v 0 0 0')
print('look at', out + '/work/sheet.png')
`;
const files = (make = MAKE) => [
  { path: 'SKILL.md', data: Buffer.from('---\nname: to-3d\ndescription: picture to 3d\n---\nRun python scripts/make.py STEP PICTURE OUT --name NAME') },
  { path: 'scripts/make.py', data: Buffer.from(make) },
];
let id = '';
beforeAll(async () => {
  if (py) process.env.PYTHON_BIN = py;
  await testApp('skillrun', [['a1', 'admin']]);
  [m, skills] = await Promise.all([import('../src/agent/skillRun.js'), import('../src/services/skills.js')]);
  const [store, folder] = await Promise.all([import('../src/services/chatStore.js'), import('../src/services/chatFolder.js')]);
  user = { id: 'a1', username: 'a1', role: 'admin' };
  chat = store.createChat('a1', { title: 'R340', lock: 'locked' }) as never;
  folder.saveInChatFolder('a1', chat, 'robot.png', PNG, { sub: 'made' });
  id = skills.saveSkill(user as never, files()).skill.id;
}, 60_000);
const go = (a: Record<string, unknown>, now?: string, role = 'admin', more: object = {}) =>
  m.skillRunTool({ user: { ...user, role } as never, chat, chatPictures: [], answers: [m.YES_RUN, 'No'], ...more, ...(now !== undefined && { now }) })[0].run({ skill: 'to-3d', job: 'Robot', ...a }, new AbortController().signal);

describe('the command', () => {
  it('fills in the places and never needs a shell', () => {
    const at = { picture: '/p/x.png', out: '/o' };
    expect(m.commandOf('python scripts/make.py sides PICTURE OUT --text "a \\"red\\" robot; rm -rf /"', ['scripts/make.py', 'scripts/mesh.py'], at)).toEqual({ program: 'scripts/make.py', args: ['sides', '/p/x.png', '/o', '--text', 'a "red" robot; rm -rf /'] });
    // R345: as small models write it.
    const job = { ...at, job: 'rhinoknight' };
    for (const c of ['sides picture-1 rhinoknight', 'sides 1 work', 'sides rhino.png OUT', 'sides PICTURE output/']) expect(m.commandOf(`scripts/make.py ${c} --name rhinoknight --seeds 5`, ['scripts/make.py'], job).args).toEqual(['sides', '/p/x.png', '/o', '--name', 'rhinoknight', '--seeds', '5']);
    expect(() => m.commandOf('../../etc/x.py', ['scripts/make.py', 'scripts/mesh.py'], at)).toThrow(/Start the command/);
    expect(() => m.commandOf('make.py sides PICTURE OUT', ['scripts/make.py'], { out: '/o' })).toThrow(/Give picture/);
  });
});

describe.skipIf(!py)('a skill with programs', () => {
  it('runs only after the yes of the user, asked again when a program changed', async () => {
    await expect(go({ command: 'make.py a PICTURE OUT' }, 'x', 'user')).rejects.toThrow(/admin/);
    await expect(go({ command: 'make.py a PICTURE OUT' })).rejects.toThrow(/allow/);
    const first = await go({ command: 'scripts/make.py sides PICTURE OUT --name robot', picture: 'robot.png' }, 'make it');
    expect(first.event).toMatchObject({ type: 'ask', buttons: [m.YES_RUN, 'No'] });
    const r = await go({ command: 'scripts/make.py sides PICTURE OUT --name robot', picture: 'robot.png' }, m.YES_RUN);
    expect(r.failed).toBeUndefined();
    expect(r.text).toContain('robot.obj');
    expect(r.text).not.toContain('inside.txt');
    expect(r.shots).toHaveLength(1);
    // The next step: the picture is still there, and a text file can be given.
    expect((await go({ command: 'scripts/make.py paint PICTURE OUT --name two --look TEXT', text_file: 'red horns' }, 'go on')).text).toContain('two.obj');
    // R346: a picture the user sends now is the one used, also when the model says "1", and it gets its own work folder.
    const folder = await import('../src/services/chatFolder.js');
    const old = folder.saveInChatFolder('a1', chat, 'old.png', PNG, { sub: 'made' });
    const sent = folder.saveInChatFolder('a1', chat, 'sent.png', Buffer.concat([PNG, Buffer.from('mine')]), { sub: 'made' });
    const more = { sent: [sent], chatPictures: [{ n: 1, path: old }] };
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { filesDir } = await import('../src/services/files.js');
    for (const picture of ['1', undefined, 'picture-1']) {
      const s = await go({ command: 'scripts/make.py sides PICTURE OUT --name robot', ...(picture && { picture }) }, 'use this', 'admin', more);
      expect(readFileSync(join(filesDir, s.shots![0])).toString('latin1')).toContain('mine');
    }
    const named = await go({ command: 'scripts/make.py sides PICTURE OUT --name robot', picture: 'old.png' }, 'use the old one', 'admin', more);
    expect(readFileSync(join(filesDir, named.shots![0])).toString('latin1')).not.toContain('mine');
    const bad = await go({ command: 'scripts/make.py bad PICTURE OUT' }, 'go on');
    expect(bad.failed).toBe(true);
    expect(bad.text).toContain('no good picture');
    skills.saveSkill(user as never, files(`${MAKE}\n# changed`), { replaceId: id });
    expect((await go({ command: 'scripts/make.py sides PICTURE OUT --name robot' }, 'go on')).event).toMatchObject({ type: 'ask' });
  });
  it('R347: a program asks the model that sees, only about its own pictures', async () => {
    const ASK = `import json, os, sys, time
step, pic, out = sys.argv[1:4]
if 'EYES' not in os.environ:
    raise SystemExit('nobody can look')
print('EYES', json.dumps({'id': 1, 'question': 'what is it?', 'pictures': [__file__ if step == 'code' else os.path.abspath(sys.argv[4]) if step == 'outside' else pic]}), flush=True)
while not os.path.exists(os.environ['EYES'] + '/1.txt'):
    time.sleep(0.05)
print('answer', open(os.environ['EYES'] + '/1.txt').read())
`;
    skills.saveSkill(user as never, files(ASK), { replaceId: id });
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const outside = join(mkdtempSync(join((await import('node:os')).tmpdir(), 'eyes-')), 'secret.png');
    writeFileSync(outside, PNG);
    const seen: [number, string][] = [];
    const events: { type: string; text?: string }[] = [];
    const more = { onEvent: (e: never) => void events.push(e), lookAt: async (images: Buffer[], q: string) => (seen.push([images.length, q]), 'a red robot') };
    const command = 'scripts/make.py sides PICTURE OUT';
    await go({ command, picture: 'robot.png', job: 'eyes' }, 'go on', 'admin', more);
    const r = await go({ command, picture: 'robot.png', job: 'eyes' }, m.YES_RUN, 'admin', more);
    expect(r.text).toContain('answer a red robot');
    expect(r.text).not.toContain('EYES');
    expect(seen).toEqual([[1, 'what is it?']]);
    expect(events).toContainEqual({ type: 'status', text: 'The skill looks at its pictures' });
    for (const c of [`scripts/make.py outside PICTURE OUT "${outside.replace(/\\/g, '/')}"`, 'scripts/make.py code PICTURE OUT']) expect((await go({ command: c, job: 'eyes' }, 'go on', 'admin', more)).text).toContain('answer ERROR: ');
    expect(seen).toHaveLength(1);
    expect((await go({ command, job: 'eyes' }, 'go on')).text).toContain('nobody can look');
  });
  it('R357: a typed yes counts like the button, only as the answer to that question', async () => {
    for (const t of ['yes', 'Ja', 'ja, is goed', 'doe maar', 'ok', m.YES_RUN]) expect(m.saysYes(t), t).toBe(true);
    for (const t of ['no', 'yes but what do they do', 'ok, wait', 'ja, maar niet nu', 'ok?', 'make it red', 'yesterday']) expect(m.saysYes(t), t).toBe(false);
    skills.saveSkill(user as never, files("print('typed yes')"), { replaceId: id });
    const a = { command: 'scripts/make.py sides PICTURE OUT', picture: 'robot.png', job: 'typed' };
    expect((await go(a, 'ja')).event).toBeTruthy(); // a yes before the question is none
    expect((await go(a, 'ja', 'admin', { answers: ['Red', 'Blue'] })).event).toBeTruthy(); // nor one to another question
    expect((await go(a, 'ja, is goed')).text).toContain('typed yes');
  });
  it('R358: after the yes the same call waits, and "yes" twice is two answers', async () => {
    skills.saveSkill(user as never, files(`import json, os, sys
if os.environ.get('AGREED') != 'q1':
    print('ASK', json.dumps({'id': 'q1', 'question': 'Right?'})); raise SystemExit(0)
print('second step')
`), { replaceId: id });
    const a = { command: 'scripts/make.py start PICTURE OUT --again --name x', picture: 'robot.png', job: 'twice' };
    await go(a, 'make it', 'admin', { nowId: 'm1' });
    expect(m.skillCallAfterYes((chat as { id: string }).id, [m.YES_RUN, 'No'], 'no')).toBeUndefined();
    expect(m.skillCallAfterYes((chat as { id: string }).id, ['Red'], 'yes')).toBeUndefined();
    const next = m.skillCallAfterYes((chat as { id: string }).id, [m.YES_RUN, 'No'], 'yes')!;
    expect(next).toMatchObject({ skill: 'to-3d', job: 'twice', command: 'scripts/make.py start PICTURE OUT --name x' });
    const q = await go(next, 'yes', 'admin', { nowId: 'm2' });
    expect(q.event).toMatchObject({ question: 'Right?' });
    const buttons = [m.YES_STEP, 'No, something must be different'];
    expect((await go(next, 'yes', 'admin', { nowId: 'm2', answers: buttons })).event).toBeTruthy(); // the same message is no new answer
    expect((await go(m.skillCallAfterYes((chat as { id: string }).id, buttons, 'yes')!, 'yes', 'admin', { nowId: 'm3', answers: buttons })).text).toContain('second step');
  });
  it('R356: a program asks the user; only their own words from a later message are a yes', async () => {
    const ASK = `import glob, json, os, sys
step, pic, out = sys.argv[1:4]
print('pictures', len(glob.glob(out + '/work/also/*')), 'args', len(sys.argv))
if os.environ.get('AGREED') != 'seen-1':
    open(out + '/sides.png', 'wb').write(open(pic, 'rb').read())
    print('ASK', json.dumps({'id': 'seen-1', 'question': 'Is this right?'}))
    raise SystemExit(0)
print('goes on')
`;
    skills.saveSkill(user as never, files(ASK), { replaceId: id });
    const folder = await import('../src/services/chatFolder.js');
    const sent = ['one', 'two'].map((n) => folder.saveInChatFolder('a1', chat, `${n}.png`, Buffer.concat([PNG, Buffer.from(n)]), { sub: 'made' }));
    const a = { command: 'scripts/make.py sides PICTURE OUT --also two.png', job: 'asks' };
    const more = { sent };
    await go(a, 'make these', 'admin', more);
    const q = await go(a, m.YES_RUN, 'admin', more);
    expect(q.event).toMatchObject({ type: 'ask', buttons: [m.YES_STEP, 'No, something must be different'] });
    expect((q.event as { question: string }).question).toMatch(/!\[sides.*\]\(.*\)\s+Is this right\?/);
    expect(q.text).toContain('pictures 1 args 4');
    // Not in the same message, not with words the user never said, not without any.
    for (const [words, now] of [[m.YES_RUN, m.YES_RUN], ['yes', 'make the hair red'], [undefined, 'ja hoor']]) expect((await go({ ...a, user_agreed: words }, now, 'admin', more)).event).toBeTruthy();
    const r = await go({ ...a, user_agreed: 'ja, is goed' }, 'Ja, is  goed zo', 'admin', more);
    expect(r.event).toBeUndefined();
    expect(r.text).toContain('goes on');
    await expect(go({ ...a, command: 'scripts/make.py sides PICTURE OUT --lora secret.safetensors:0.8' }, 'go', 'admin', more)).rejects.toThrow(/There is no LoRA "secret.safetensors"/);
  });
  it('its text names the tool, not pages of Python', () => {
    const text = skills.skillsForRun(user as never).load('to-3d')!;
    expect(text).toContain('run_skill');
    expect(text).not.toContain('import os, sys');
  });
});
