// R319: the checklist (made by the AI, counted by code), edits of only the options, the look line by line, the honest end.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askedParts, character3d, checklist, colourNames, editHelp, listAnswers, listQuestion, listReport, measureList, notMiscounted, setOptions, withoutPerfect } from '../src/agent/checklist3d.js';
import { withoutLeft } from '../src/agent/keep3d.js';
import { viewsOf } from '../src/agent/referencePics.js';

const seen = (name: string, n: number, long: number, color = '#51b161', high = long) => ({ name, any: 1, front: 1, n, long, color, min: [0, 0, 0], max: [10, 10, high] });
const SCRIPT = 'body = creature("m", height=160, color="green", horn=0.15, legs=0.24, # big, ones\n  claws=3)\nm = blend("m", body)';
const FIGURE = [seen('m_head', 1, 70, '#51b161', 44), seen('m_horn', 1, 30, '#f1e6cd'), seen('m_leg', 2, 70), seen('m_claw', 2, 14), seen('m_claw_2', 2, 14), seen('m_claw_3', 2, 14), seen('m_tail', 1, 40)];

describe('the list', () => {
  it('reads the numbers of parts from the words of the user, nothing else', () => {
    expect([...askedParts('make 3 versions, 160 mm, with two horns, three sharp claws and one tail')]).toEqual([['horn', 2], ['claw', 3], ['tail', 1]]);
    expect([...askedParts('met twee hoorns en 3 klauwen')]).toEqual([['horn', 2], ['claw', 3]]);
  });
  it('counts, measures and names the option and its value, worst first', () => {
    const list = checklist(['horns | 1 | top | 0.18 | cream | curved', 'tail | 1 | back | 0.7 | purple | thick', 'eyes | 1 | face | 0.05 | white | round'], 'two horns and three claws');
    expect(list[0]).toMatchObject({ count: 2, asked: true });
    const { states, faults } = measureList(list, FIGURE, SCRIPT, 160);
    expect(faults[0]).toMatchObject({ asked: true, wrong: 'only 1 horn made, 2 asked', set: { horns: 0.15, horn: 0 } });
    expect(faults.map((f) => f.rank)).toEqual([...faults.map((f) => f.rank)].sort());
    expect(faults.some((f) => /tail too small/.test(f.wrong))).toBe(true);
    expect(faults.some((f) => /tail is green, not purple/.test(f.wrong))).toBe(true);
    expect(states.find((s) => s.item.part === 'claw')?.ok).toBe(true);
  });
  it('says nothing about what it cannot know', () => {
    const list = checklist(['cheek marks | 2 | face | 0.03 | red | round'], '');
    expect(measureList(list, FIGURE, SCRIPT, 160).states[0].ok).toBeUndefined();
    expect(measureList(checklist([], 'two horns'), [], SCRIPT, 160)).toMatchObject({ faults: [], states: [{ item: { part: 'horn' } }] });
  });
  it('R325: a viewer who counts fewer than code did is not believed, other faults stay', () => {
    const { states } = measureList(checklist([], 'three claws'), FIGURE, SCRIPT, 160);
    expect(notMiscounted(['Hands: only 2 claws visible on each hand; need 3.', 'Hands: the claws are too thin', 'only 1 horn'], states)).toEqual(['Hands: the claws are too thin', 'only 1 horn']);
  });
  it('knows a colour by its basic names', () => {
    expect(colourNames('#51b161')).toContain('green');
    expect(colourNames('#8b4513')).toContain('brown');
    expect(colourNames('#f1e6cd')).toContain('cream');
    expect(colourNames('#2a1a24')).toContain('black');
  });
});

describe('a small repair', () => {
  it('changes only the options that are named', () => {
    expect(setOptions('body = creature("m", height=160, # big, ones\n  horn=0.15, pose="out")', { horns: 0.15, horn: null, pose: 'down' })).toBe('body = creature("m", height=160, pose="down", horns=0.15)');
    expect(setOptions('eye = ball("a(b", (0, 0, 5), 3)', { color: 'red' })).toBe('eye = ball("a(b", (0, 0, 5), 3, color="red")');
    expect(setOptions('body = creature("m")', { 'x;y': 1 })).toBeUndefined();
  });
  it('the edit keeps every other line and option, also when the name of the figure is given', async () => {
    const { applyEdits } = await import('../src/agent/model3dTool.js');
    for (const part of ['body', 'm', 'creature']) {
      const r = applyEdits(SCRIPT, [{ part, set: { horns: 0.15, horn: 0 } }]);
      expect(r.ok && r.script).toBe('body = creature("m", height=160, color="green", horn=0, legs=0.24, # big, ones\n  claws=3, horns=0.15)\nm = blend("m", body)');
    }
    expect(applyEdits(SCRIPT, [{ part: 'wing', set: { r: 1 } }])).toMatchObject({ ok: false });
  });
  it('shows the line and the ready call', () => {
    const { faults } = measureList(checklist([], 'two horns'), FIGURE, SCRIPT, 160);
    expect(editHelp(SCRIPT, 'm', faults).join()).toContain('[{"part":"body","set":{"horns":0.15,"horn":0}}]');
  });
});

describe('the look and the end', () => {
  it('asks per line, reads yes and no per number, an unanswered line is not checked', () => {
    const items = checklist(['tail | 1 | back | 0.5 | green | thick', 'horns | 2 | top | 0.1 | cream | curved'], '');
    const q = listQuestion('a dragon', ['the MODEL from the left', 'the reference from the left'], items);
    expect(q).toMatch(/HEAD:\n2\. horns[\s\S]*TAIL:\n1\. tail/);
    expect(listAnswers('1: yes\n2: no, straight\n9: yes', 3)).toEqual(new Map([[1, { ok: true }], [2, { ok: false, why: 'straight' }]]));
    expect(viewsOf('VIEWS: front, left\n- head | 1')).toEqual(['front', 'left']);
    const [a, b] = items;
    const text = listReport('m', 2, [{ item: a, ok: true }, { item: b }], [], false);
    expect(text).toMatch(/✓ tail[\s\S]*\? horns[\s\S]*not checked[\s\S]*1 of 2 points were not checked/);
    // The list is written by code: it never goes back to the AI as its own words.
    expect(withoutLeft(`Done.\n\n${text}`)).toBe('Done.');
    expect(withoutPerfect('It is done. It is a perfect match!')).toBe('It is done.');
  });
  it('a character is a name in the request, not a program or a file', () => {
    expect(character3d('make a 3D model of Nidoking in Blender, as STL')).toBe('Nidoking');
    expect(character3d('Maak een 3D model van de pokemon Nidoking')).toBe('Nidoking');
    for (const t of ['make a 3D model of a green monster in Blender', 'make a 3D model of a phone stand for Anna', 'Monster with two horns, 160 mm']) expect(character3d(t), t).toBeUndefined();
  });
});

describe('make_3d_model with a list', () => {
  const run = vi.fn();
  const built = (shown: object[], joints: object[] = []) => ({ ok: true, parts: [{ name: 'm', watertight: true, bboxMin: [0, 0, 0], bboxMax: [80, 60, 160] }], size: [80, 60, 160], unit: 'mm', files: {}, warnings: [], ms: 1, shown, joints, sides: ['front', 'angle', 'left'].map((side) => ({ side, png: Buffer.from(side) })) });
  const tool = async (o: object = {}) => {
    vi.resetModules();
    vi.doMock('../src/services/blender.js', async (orig) => ({ ...(await orig<object>()), blenderAvailable: () => true, runBlender: run }));
    vi.doMock('../src/services/chatFolder.js', async (orig) => ({ ...(await orig<object>()), saveInChatFolder: (_u: string, _c: object, name: string, _d: unknown, x: { sub: string }) => `chats/c319/${x.sub}/${name}` }));
    const { model3dTool } = await import('../src/agent/model3dTool.js');
    return model3dTool({ user: { id: 'u' }, chat: { id: 'c319', lock: 'locked' }, request: () => 'a monster, 160 mm, two horns', ...o });
  };
  const go = new AbortController().signal;
  beforeEach(() => run.mockReset());

  it('one horn where two were asked is measured, shown as one edit, and the edit keeps the rest', async () => {
    const t = await tool();
    run.mockResolvedValue(built(FIGURE));
    const r = await t.run({ name: 'm', script: SCRIPT }, go);
    expect(r.text).toMatch(/only 1 horn made, 2 asked: set horns=0\.15 and horn=0 in creature\(\)/);
    expect(r.text).toContain('edit: [{"part":"body","set":{"horns":0.15,"horn":0}}]');
    expect(t.open()?.user).toContain('only 1 horn made, 2 asked');
    run.mockResolvedValue(built([...FIGURE.filter((s) => s.name !== 'm_horn'), seen('m_horns', 2, 30, '#f1e6cd')]));
    await t.run({ name: 'm', edit: [{ part: 'body', set: { horns: 0.15, horn: 0 } }] }, go);
    expect(run.mock.calls[1][0].script).toContain('height=160, color="green", horn=0, legs=0.24');
    expect(t.open()).toBeUndefined();
    expect(t.checklist()?.states).toMatchObject([{ ok: true }]);
  });
  it('a repair that loses the joints is thrown back', async () => {
    const t = await tool({ request: () => 'a monster' });
    run.mockResolvedValue(built(FIGURE, [{ name: 'arm', kind: 'ball', ok: true }, { name: 'shin', kind: 'hinge', ok: true }]));
    await t.run({ name: 'm', script: SCRIPT }, go);
    run.mockResolvedValue(built(FIGURE, [{ name: 'arm', kind: 'ball', ok: true }]));
    const r = await t.run({ name: 'm', script: SCRIPT.replace('0.24', '0.2') }, go);
    expect(r.failed).toBe(true);
    expect(r.text).toMatch(/the joints shin moved on version 1/);
    expect(t.made()).toHaveLength(1);
  });
  it('R324: a body that rests on its jointed lower legs has the full height and hangs nowhere, a loose hat still does', async () => {
    const { stlOf } = await import('../src/agent/bench3dMeasure.js');
    const box = (a: number[], b: number[]) => {
      const v = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]] as [number, number, number]);
      return [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4], [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]].map((f) => f.map((i) => v[i]) as [(typeof v)[0], (typeof v)[0], (typeof v)[0]]);
    };
    const parts: [string, number[], number[]][] = [['m', [0, 0, 14], [80, 60, 160]], ['shin_l', [5, 0, 0], [25, 60, 13]], ['shin_r', [55, 0, 0], [75, 60, 13]]];
    const model = (extra: typeof parts = []) => {
      const all = [...parts, ...extra];
      return { ...built([], [{ name: 'shin_l', kind: 'hinge', ok: true }, { name: 'shin_r', kind: 'hinge', ok: true }]), parts: all.map(([name, bboxMin, bboxMax]) => ({ name, watertight: true, bboxMin, bboxMax })), files: { stl: stlOf(new Float32Array(all.flatMap(([, x, y]) => box(x, y)).flat(2))) } };
    };
    const script = 'body = creature("m", height=160)\nmain, l = joint(body, "shin_l", at="left_shin", kind="hinge")\nmain, r = joint(main, "shin_r", at="right_shin", kind="hinge")';
    const { readMeasurements } = await import('../src/agent/measurements.js');
    const o = { request: () => 'a monster, 160 mm high', measures: readMeasurements('a monster, 160 mm high') };
    run.mockResolvedValue(model());
    const good = await tool(o);
    const r = await good.run({ name: 'm', script }, go);
    expect(r.text).not.toMatch(/made: 146|loose in the air/);
    expect(good.open()).toBeUndefined();
    run.mockResolvedValue(model([['hat', [30, 20, 165], [50, 40, 175]]]));
    const bad = await tool(o);
    expect((await bad.run({ name: 'm', script }, go)).text).toMatch(/hat[^\n]* loose in the air/);
  });
  it('R326: a hole through the middle is looked for in the made shape', async () => {
    const { middleHole } = await import('../src/agent/talk3d.js');
    // A plate of 40 x 30 x 3 with a square opening of `d` at x, y: enough for the rays.
    const plate = (x: number, y: number, d: number) => {
      const out: number[] = [];
      const wall = (x0: number, x1: number, y0: number, y1: number) => {
        for (const z of [0, 3]) out.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z);
        for (const x of [-20, 20]) out.push(x, -15, 0, x, 15, 0, x, 15, 3, x, -15, 0, x, 15, 3, x, -15, 3);
        for (const y of [-15, 15]) out.push(-20, y, 0, 20, y, 0, 20, y, 3, -20, y, 0, 20, y, 3, -20, y, 3);
      };
      wall(-20, x - d / 2, -15, 15);
      wall(x + d / 2, 20, -15, 15);
      wall(x - d / 2, x + d / 2, -15, y - d / 2);
      wall(x - d / 2, x + d / 2, y + d / 2, 15);
      return new Float32Array(out);
    };
    const ask = 'a flat plate of 40 x 30 x 3 mm with one round hole of 5 mm through the middle';
    expect(middleHole(ask, plate(0, 0, 5))).toBeUndefined();
    expect(middleHole(ask, plate(0, -12, 5))).toContain('{"axis":"z","x":0,"y":0,"z":1.5,"diameter":5}');
    expect(middleHole(ask, plate(0, 0, 9))).toMatch(/not 5 mm wide/);
    expect(middleHole('een plaat met een gat van 5 mm in het midden', plate(0, -12, 5))).toMatch(/no hole right through/);
    for (const t of ['a plate with a hole of 5 mm in each corner', 'a box with a hole in the middle of the side', 'a mug']) expect(middleHole(t, plate(0, -12, 5)), t).toBeUndefined();
  });
  it('R326: "make … in Blender" is 3D work, a question, a script or a picture is not', async () => {
    const { asks3d } = await import('../src/agent/model3dTool.js');
    for (const t of ['Make an original creature of your own in Blender, about 100 mm high, that I can pose.', 'maak een draak met blender', 'can you make Grubbik with two horns in Blender']) expect(asks3d(t), t).toBe(true);
    for (const t of ['What is new in Blender 5?', 'make a python script that renames objects in Blender', 'make a picture of a man working in Blender', 'make a smoothie in the blender']) expect(asks3d(t), t).toBe(false);
  });
  it('R324: an edit that stops halfway is named before anything is built', async () => {
    const { applyEdits } = await import('../src/agent/model3dTool.js');
    expect(applyEdits(SCRIPT, [{ part: 'body', code: 'body = creature(\n  "m", height=166,' }])).toMatchObject({ ok: false, error: expect.stringContaining('"set"') });
  });
  it('a script that failed is repaired with an edit of that script', async () => {
    const t = await tool();
    run.mockResolvedValueOnce({ ok: false, kind: 'script', error: 'boom', line: 1 }).mockResolvedValue(built(FIGURE));
    const bad = await t.run({ name: 'm', script: SCRIPT }, go);
    expect(bad.text).toMatch(/again with "edit"/);
    expect(bad.text).not.toMatch(/WHOLE/);
    await t.run({ name: 'm', edit: [{ part: 'body', set: { legs: 0.3 } }] }, go);
    expect(run.mock.calls[1][0].script).toContain('legs=0.3');
  });
  it('looks at the same side of model and reference, line by line, at most twice', async () => {
    const lookAt = vi.fn(async (_i: unknown[], q: string) => (/VIEWS/.test(q) ? 'VIEWS: left\n- tail | 1 | back | 0.25 | green | thick\n- cheek marks | 2 | face | 0.03 | red | round' : '1: yes\n2: no, not there at all'));
    const t = await tool({ request: () => 'a monster', lookAt, references: () => ({ subject: 'Monster', pics: [{ n: 1, data: Buffer.from('ref'), ext: 'png' }] }) });
    expect((await t.run({ name: 'm', script: SCRIPT }, go)).text).toMatch(/NOT BUILT YET/);
    run.mockResolvedValue(built(FIGURE));
    for (const legs of ['0.24', '0.25', '0.26', '0.27']) await t.run({ name: 'm', script: SCRIPT.replace('0.24', legs) }, go);
    const looks = lookAt.mock.calls.filter((c) => /numbered line/.test(c[1]));
    expect(looks).toHaveLength(2);
    expect(looks[0][1]).toMatch(/Picture 1: the MODEL from the left\. Picture 2: the reference from the left/);
    expect(run.mock.calls[0][0].views).toContain('left');
    expect(t.checklist()?.states).toHaveLength(2);
  });
});
