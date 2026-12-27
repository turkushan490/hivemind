// R229 (2026-12-27): a cartoon television got both legs and both antennas in the same place, a round screen like a drum,
// and the viewer said "matches". (The helpers themselves were run in Blender on the server: pictures looked at.)
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

let blender: typeof import('../src/services/blender.js');
let tool: typeof import('../src/agent/model3dTool.js');
beforeAll(async () => {
  blender = await import('../src/services/blender.js');
  tool = await import('../src/agent/model3dTool.js');
});
const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8');

describe('R229: a thing with a face, arms and legs', () => {
  it('mascot and disc exist on both sides, with the same options, and stand above the list of helpers', () => {
    for (const h of ['mascot', 'disc']) {
      expect(blender.BLENDER_HELPERS[h]).toBeTruthy();
      expect(py.indexOf(`\ndef ${h}(`)).toBeGreaterThan(0);
      expect(py.indexOf(`\ndef ${h}(`)).toBeLessThan(py.indexOf('\nHELPERS = {'));
    }
    const args = /\ndef mascot\((.*)\):/.exec(py)![1];
    for (const w of ['face_on', 'glove', 'shoe', 'pose', 'arms', 'legs', 'feet', 'hands', 'eyes', 'smile']) {
      expect(args).toContain(`${w}=`);
      expect(blender.BLENDER_HELPERS.mascot).toContain(`${w}=`);
    }
    expect(blender.blenderGuide()).toMatch(/A THING THAT CAME ALIVE/);
    expect(blender.blenderExample('mascot')).toMatch(/mascot\("radio"/);
  });

  it('a mascot is no loose body of blocks', () => {
    expect(tool.looseBody('head = ball("head", (0,0,9), 9)\nbody = ball("body", (0,0,3), 9)\narm = limb("arm", [(0,0,1),(0,0,2)], [1,1])')).toBe(true);
    expect(tool.looseBody('head = ball("head", (0,0,9), 9)\nbody = ball("body", (0,0,3), 9)\narm = limb("arm", [(0,0,1),(0,0,2)], [1,1])\nm = mascot("m", [body, head])')).toBe(false);
  });

  it('parts in the same place are refused, parts inside another one are named', () => {
    expect(py).toMatch(/are at exactly the same place/);
    expect(py).toMatch(/lies completely inside/);
  });

  it('the viewer counts first; the count itself is no fault', () => {
    const q = tool.figureQuestion('a television with 2 antennas', ['ant_l', 'ant_r']);
    expect(q).toMatch(/SEEN:/);
    expect(q).toMatch(/at most 6 faults/);
    expect(tool.faultsOf('SEEN: antennas 1, legs 0, screen 1\n- antenna: one is missing\n- legs: missing', 6)).toEqual(['antenna: one is missing', 'legs: missing']);
    expect(tool.faultsOf('SEEN: antennas 2, legs 2\nyes, it matches', 6)).toEqual([]);
    expect(tool.faultsOf('SEEN: antennas 2, legs 2', 6)).toEqual([]);
    expect(tool.sideQuestion('x', 'front', [])).toMatch(/at most 3 faults/);
  });
});
