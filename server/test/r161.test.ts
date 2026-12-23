// R161: a chat about a 3D model, with the user's own messages of 2026-12-23.
import { describe, expect, it } from 'vitest';
import { about3d, asksFile3d, callInText, noHoles, wantsHoles, newObject3d, sameObject, hideHelpers, onlyFile3d, scriptInText, asksOnly, astray3d, isHollow, recentCard, wantsSolid, withoutShell } from '../src/agent/talk3d.js';
import { offer3d, shapeNo } from '../src/agent/model3dTool.js';

const FIRST = 'can u make me small stl file od 3 d mdoel 10cm by 10cm by 5 cm';
const BUCKET = 'There needs to be a full square, like not an empty space, not like a bucket.';
const HIS = 'units("mm")\n_body = box(100, 100, 50, z0=0) | bevel(vertical, 2, segs=3) | shell(1.5, open_top=true)\nmodel = _body';
const card = { name: 'cube', version: 1, unit: 'mm', size: [100, 100, 50], parts: [], files: [], script: 'x' };
const answer = (events: unknown[] = []) => ({ role: 'assistant', text: 'a', events });

describe('R161: talking about a 3D model', () => {
  it('his messages keep the 3D tool as long as a card is near', () => {
    for (const t of [FIRST, BUCKET, 'gif me fiel proplery', 'Geef me their files properly.', 'this side is wrong', 'why is it empty inside', 'nee dit klopt niet, hij is hol'])
      expect(offer3d(t, true, true, true), t).toBe(true);
    for (const t of ['thanks!', 'ok', 'dankjewel', 'make a picture of a cat', 'maak een website over honden', 'what is the weather in Utrecht?', 'explain that again please', 'what is PLA?']) expect(about3d(t), t).toBe(false);
    // Far from a model nothing changes: R157's words decide.
    expect(offer3d(BUCKET, false, true, false)).toBe(false);
  });
  it('the newest card of the last four answers', () => {
    const h = [answer([{ type: 'model3d', model: card }]), { role: 'user', text: 'what is PLA?' }, answer(), answer()];
    expect(recentCard(h)?.name).toBe('cube');
    expect(recentCard([...h, answer(), answer()])).toBeUndefined();
  });
  it('solid: his words, and the newest message decides', () => {
    expect(wantsSolid([FIRST])).toBe(false);
    expect(wantsSolid([FIRST, BUCKET])).toBe(true);
    expect(wantsSolid([FIRST, BUCKET, 'gif me fiel proplery'])).toBe(true);
    expect(wantsSolid([BUCKET, 'now make a mug'])).toBe(false);
    for (const t of ['maak hem massief', 'niet hol', 'no empty space inside', 'it must be solid']) expect(wantsSolid([t]), t).toBe(true);
    for (const t of ['a box full of holes', 'make a bucket', 'an open box']) expect(wantsSolid([t]), t).toBe(false);
  });
  it('shell() goes out of his script, the rest stays', () => {
    expect(isHollow(HIS)).toBe(true);
    expect(withoutShell(HIS)).toBe('units("mm")\n_body = box(100, 100, 50, z0=0) | bevel(vertical, 2, segs=3)\nmodel = _body');
    expect(withoutShell('a = box(1,1,1)')).toBeUndefined();
    expect(withoutShell('a = box(9,9,9) | shell((1 + 2) / 2) | flat()')).toBe('a = box(9,9,9) | flat()');
  });
  it('asks for the file, only asks, wants a change', () => {
    for (const t of ['gif me fiel proplery', 'Geef me their files properly.', 'give me the stl', 'where is the file?', 'send it to me', 'stl please']) expect(asksFile3d(t), t).toBe(true);
    for (const t of [BUCKET, 'I want it to be higher', 'make it 2 cm longer', 'show it with a bigger handle']) expect(asksFile3d(t), t).toBe(false);
    expect(asksOnly('how heavy is it?')).toBe(true);
    expect(asksOnly('can you make it solid?')).toBe(false);
  });
  it('"a rectangle, not a square" is no fault when the sizes were measured and right', () => {
    const said = 'no Front view is a rectangle, not a square.';
    expect(shapeNo(said)).toBe(true);
    expect(shapeNo(said, true)).toBe(false);
    expect(shapeNo('No, the handle is missing.', true)).toBe(true);
    expect(shapeNo('No, it is a box without the two holes.', true)).toBe(true);
  });
  it('only the file: code shows the card; anything more goes to the model', () => {
    const c = { files: [{ format: 'stl', path: 'x', bytes: 1 }, { format: 'glb', path: 'y', bytes: 1 }] } as never;
    for (const t of ['gif me fiel proplery', 'Geef me their files properly.', 'give me the stl', "where's the file?", 'send me the stl file please']) expect(onlyFile3d(t, c), t).toBe(true);
    for (const t of ['give me an stl file of a mug', 'give me the file but bigger', 'give me the step file', BUCKET]) expect(onlyFile3d(t, c), t).toBe(false);
  });
  it('a helper shape is hidden, a real second part stays', () => {
    const box = (name: string, bboxMin = [-50, -50, 0], bboxMax = [50, 50, 50]) => ({ name, bboxMin, bboxMax });
    expect(hideHelpers('body = box(100, 100, 50, z0=0)\nsolid_box = body\nsolid_box', [box('body'), box('solid_box')])).toBe('_body = box(100, 100, 50, z0=0)\nsolid_box = _body\nsolid_box');
    expect(hideHelpers('body = box(100, 100, 50)\nbracket = body | cut(cyl(5, 60))', [box('body'), box('bracket')])).toBe('_body = box(100, 100, 50)\nbracket = _body | cut(cyl(5, 60))');
    // A lid next to the box, and a moved copy: both are real parts.
    expect(hideHelpers('base = box(9, 9, 9)\nlid = box(9, 9, 1) | on(base)', [box('base'), box('lid', [-50, -50, 50], [50, 50, 52])])).toBeUndefined();
    expect(hideHelpers('a = box(9, 9, 9)\nb = a | move(200, 0, 0)', [box('a'), box('b', [150, -50, 0], [250, 50, 50])])).toBeUndefined();
  });
  it('a script written as text is found, other code is not', () => {
    const said = 'Here:\n```sculta\nunits("mm")\n# Solid\ncube = box(100, 100, 50)\ncube\n```\nTo generate the STL file, call `make_3d_model` with this script.';
    expect(scriptInText(said)).toEqual({ script: 'units("mm")\n# Solid\ncube = box(100, 100, 50)\ncube', name: 'cube' });
    expect(scriptInText('```python\nbox = make(1)\nx = box(1)\n```')).toBeUndefined();
    expect(scriptInText('Done, version 2 is solid.')).toBeUndefined();
  });
  it('blocks written as JSON text are found too', () => {
    const said = 'Design:\n```json\n{ "name": "coat-hook", "parts": [{ "name": "plate", "shape": "box", "x": [-15, 15], "y": [0, 5], "z": [0, 80] }] }\n```\nDownloads: the card.';
    expect(callInText(said)).toMatchObject({ name: 'coat-hook', args: { parts: [{ name: 'plate' }] } });
    expect(callInText('```json\n{ "a": 1 }\n```')).toBeUndefined();
    expect(callInText('```sculta\nx = box(1, 1, 1)\n```')).toMatchObject({ name: 'x', args: { script: 'x = box(1, 1, 1)' } });
  });
  it('another object takes nothing over from the box before it; a change does', () => {
    for (const t of ['make a wall hook for a coat, 8 cm high and 3 cm wide, with two screw holes', 'make me a stand for my phone', 'maak een beker van 9 cm']) expect(newObject3d(t), t).toBe(true);
    for (const t of ['make a hole in it', 'make a round hole of 2 cm', 'make a thicker wall', 'make a second hole of 5 mm', 'make a bigger handle', 'make it 2 cm higher', 'maak een gat', BUCKET, 'put a hole through the middle']) expect(newObject3d(t), t).toBe(false);
    expect(sameObject(['make a box 10 cm deep', 'solid'], 'make a wall hook')).toEqual([]);
    expect(sameObject(['make a box 10 cm deep', 'make a wall hook, 3 cm wide', 'thicker'], 'and longer')).toEqual(['make a wall hook, 3 cm wide', 'thicker']);
    expect(sameObject([FIRST], BUCKET)).toEqual([FIRST]);
  });
  it('a mark on half of the top: the exact place, and a whole raised top is noticed', async () => {
    const { applyMarks, checkMarks, partLine } = await import('../src/agent/model3dMarks.js');
    const box = (z: number, x0 = -50, x1 = 50) => {
      const [a, b] = [[x0, -50, 0], [x1, 50, z]];
      const v = (i: number) => [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]];
      const q = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
      return q.flatMap(([i, j, k, l]) => [[v(i), v(j), v(k)], [v(i), v(k), v(l)]]);
    };
    const stl = (tris: number[][][]) => {
      const out = Buffer.alloc(84 + tris.length * 50);
      out.writeUInt32LE(tris.length, 80);
      tris.forEach((t, i) => t.flat().forEach((x, k) => out.writeFloatLE(x, 84 + i * 50 + 12 + k * 4)));
      return out;
    };
    const r = { n: 1, color: 'green' as const, side: 'top' as const, center: [25, 0, 50], min: [0, -50, 50], max: [50, 50, 50], normal: [0, 0, 1], area: 5000, share: 0.5, points: [[10, -30, 50], [25, 0, 50], [40, 30, 50], [15, 20, 50]] } as never;
    expect(partLine(r)).toContain('ONLY this part of the side: x 0..50, y -50..50');
    expect(partLine({ ...(r as object), share: 1 } as never)).toBe('');
    const m = { path: 'x', label: 'box v1', model: 'box', version: 1, regions: [r] };
    expect(checkMarks(m, stl(box(70)), stl(box(50)))!.spilled).toHaveLength(1);
    const half = checkMarks(m, stl([...box(50, -50, 0), ...box(70, 0)]), stl(box(50)))!;
    expect(half.results[0].changed).toBe(true);
    expect(half.spilled).toHaveLength(0);
    const src = 'units("mm")\nbox1 = box(100, 100, 50, z0=0)\n';
    expect(applyMarks(m, 'this side needs to be 2 cm higher', src)).toContain('box1 = box1 | add(box(50, 100, 20.1) | move(25, 0, 59.95))');
    expect(applyMarks(m, 'higher please', src)).toBeUndefined();
    expect(applyMarks(m, 'a hole of 2 cm here', src)).toBeUndefined();
    expect(applyMarks({ ...m, regions: [{ ...(r as object), color: 'red' } as never] }, '2 cm', src)).toBeUndefined();
  });
  it('a thing with a size is 3D work in a new chat too', () => {
    for (const t of ['make a wall hook for a coat, 8 cm high and 3 cm wide, with two screw holes', 'maak een beker van 9 cm hoog']) expect(offer3d(t, false, true), t).toBe(true);
    for (const t of ['make a poster of 50 cm', 'make a button 2 cm wide', 'make a picture of a man of 180 cm', 'how much is 8 cm in inches?', 'make a wall hook']) expect(offer3d(t, false, true), t).toBe(false);
  });
  it('asked holes that are not there are noticed', () => {
    expect(wantsHoles(['make a wall hook with two screw holes', 'thicker please'])).toBe(true);
    expect(wantsHoles(['make a hook with two holes', 'remove the holes'])).toBe(false);
    expect(wantsHoles(['maak een haak met twee schroefgaten'])).toBe(true);
    expect(wantsHoles([BUCKET])).toBe(false);
    expect(noHoles('_a = box(30, 10, 68)\n_b = box(30, 7, 12)\nhook = _a\n  | add(_b)')).toBe(true);
    expect(noHoles('hook = _a\n  | cut(_hole_1)')).toBe(false);
    expect(noHoles('# a cut(x) in a comment\nx = box(1, 1, 1) | move(0, 0, -3)')).toBe(true);
  });
  it('the tools that led it astray are gone, its own stay', () => {
    for (const t of ['create_project', 'copy_chat_file', 'read_file', 'list_files', 'list_projects', 'make_pictures', 'todo']) expect(astray3d(t), t).toBe(true);
    for (const t of ['make_3d_model', 'ask_user', 'look_at', 'web_search']) expect(astray3d(t), t).toBe(false);
  });
});
