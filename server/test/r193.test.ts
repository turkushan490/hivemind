// R193: a lid of a plate and a rim is one object of its own; two objects that only touch stay two.
import { describe, expect, it } from 'vitest';
import { blocksToScript, BLOCKS_GUIDE } from '../src/agent/blocks3d.js';

const tray = { name: 'tray', shape: 'box', x: [-40, 40], y: [-30, 30], z: [0, 40] };
const lid = { name: 'lid', shape: 'box', x: [-40, 40], y: [-30, 30], z: [54, 58], separate: true };
const rim = (z: number[], name = 'lid_rim') => ({ name, shape: 'box', x: [-37.7, 37.7], y: [-27.7, 27.7], z, separate: true });
const cuts = [{ name: 'inside', shape: 'box', x: [-38, 38], y: [-28, 28], z: [2, 41] }];
const make = (parts: unknown[]) => {
  const r = blocksToScript({ parts, cuts }, { name: 'box' });
  if (!r.ok) throw new Error(r.text);
  return r;
};

describe('R193: a lid with a rim', () => {
  it('overlapping, or touching with the name of the lid: one object, only the box is hollowed', () => {
    for (const z of [[50, 55], [50, 54]]) {
      const r = make([tray, lid, rim(z)]);
      expect(r.blender).toContain('p_lid = join("lid", p_lid, p_lid_rim)');
      expect(r.blender.match(/# separate: /g)).toHaveLength(1);
      expect(r.blender.match(/^cut\(/gm)).toHaveLength(1);
      expect(r.script).toContain('lid = _lid\n  | add(_lid_rim)');
    }
  });
  it('two objects that only touch stay two', () => {
    const r = make([tray, lid, rim([50, 54], 'spacer')]);
    expect(r.blender).not.toContain('join("lid"');
    expect(r.blender.match(/# separate: /g)).toHaveLength(2);
    expect(r.boxes.find((b) => b.name === 'spacer')!.max[2]).toBe(54);
  });
  it('a cut right through the lid is refused, with the cut that leaves a top', () => {
    const cap = { name: 'lid_outer', shape: 'box', x: [-41, 41], y: [-31, 31], z: [40, 45], separate: true };
    const r = blocksToScript({ parts: [tray, cap], cuts: [...cuts.map((c) => ({ ...c, z: [2, 40] })), { name: 'lid_inner', shape: 'box', x: [-40.3, 40.3], y: [-30.3, 30.3], z: [40, 45] }] }, { name: 'box' });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.text).toContain('"z":[40,43]');
    const fixed = blocksToScript({ parts: [tray, cap], cuts: [{ name: 'lid_inner', shape: 'box', x: [-40.3, 40.3], y: [-30.3, 30.3], z: [40, 43] }] }, { name: 'box' });
    expect(fixed.ok).toBe(true);
  });
  it('a lid that is not its own object is refused; "solid" is not a lid', () => {
    const r = blocksToScript({ parts: [tray, { ...lid, z: [40, 44], separate: false }], cuts }, { name: 'box' });
    expect(!r.ok && r.text).toContain('"separate": true');
    expect(blocksToScript({ parts: [tray, { ...lid, name: 'solid_top', z: [40, 44], separate: false }], cuts }, { name: 'box' }).ok).toBe(true);
  });
  it('a lid drawn closed keeps its rim: the hollow of the box does not cut it', () => {
    const top = { ...lid, name: 'lid_top', z: [40, 44] };
    const r = make([tray, top, rim([36, 40])]);
    expect(r.blender.match(/^cut\(/gm)).toEqual(['cut(']);
    expect(r.blender).toMatch(/^cut\(model, /m);
    expect(r.blender).toContain('p_lid_top = join("lid_top", p_lid_top, p_lid_rim)');
    expect(r.script.match(/\| cut\(/g)).toHaveLength(1);
  });
  it('a rim wider than the opening is refused with the place; one that fits is not', () => {
    const top = { ...lid, name: 'lid_top', z: [40, 44] };
    const wide = blocksToScript({ parts: [tray, top, { ...rim([36, 40]), x: [-39, 39] }], cuts }, { name: 'box' });
    expect(!wide.ok && wide.text).toContain('lid_rim and tray fill the same space (x -39 to -38');
    // A lid with its own hollow, drawn down over the walls of the box (seen live).
    const over = blocksToScript({ parts: [tray, { ...lid, z: [36, 42] }], cuts: [...cuts, { name: 'lid_void', shape: 'box', x: [-35.5, 35.5], y: [-25.5, 25.5], z: [36, 40] }] }, { name: 'box' });
    expect(!over.ok && over.text).toContain('lid and tray fill the same space');
    // A cap around the box fits.
    const cap = blocksToScript({ parts: [tray, { ...lid, x: [-42.3, 42.3], y: [-32.3, 32.3], z: [34, 42] }], cuts: [...cuts, { name: 'lid_void', shape: 'box', x: [-40.3, 40.3], y: [-30.3, 30.3], z: [33, 40] }] }, { name: 'box' });
    expect(cap.ok).toBe(true);
  });
  it('the example in the guide builds', () => {
    const json = BLOCKS_GUIDE.trim().split('\n').pop()!;
    const r = make((JSON.parse(json) as { parts: unknown[] }).parts);
    expect(r.blender).toContain('join("lid"');
  });
});
