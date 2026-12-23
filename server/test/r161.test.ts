// R161: a chat about a 3D model, with the user's own messages of 2026-12-23.
import { describe, expect, it } from 'vitest';
import { about3d, asksFile3d, hideHelpers, onlyFile3d, scriptInText, asksOnly, astray3d, isHollow, recentCard, wantsSolid, withoutShell } from '../src/agent/talk3d.js';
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
    const h = [answer([{ type: 'model3d', model: card }]), { role: 'user', text: 'x' }, answer(), answer()];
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
  it('the tools that led it astray are gone, its own stay', () => {
    for (const t of ['create_project', 'copy_chat_file', 'read_file', 'list_files', 'list_projects', 'make_pictures', 'todo']) expect(astray3d(t), t).toBe(true);
    for (const t of ['make_3d_model', 'ask_user', 'look_at', 'web_search']) expect(astray3d(t), t).toBe(false);
  });
});
