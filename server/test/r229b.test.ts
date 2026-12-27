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

  it('a thing with arms and legs put on by hand is sent to mascot, with its own parts', () => {
    const tv = 'body = box("body", (-30,30), (-20,20), (0,80), "brown")\nscreen = cylinder("screen", (0,-20,30), (0,-20,60), 20)\neye_l = ball("eye_l", (-5,-22,40), 5)\nantenna_l = limb("antenna_l", [(5,0,80),(9,0,99)], [2,2])\narm_l = limb("arm_l", [(-30,0,50),(-40,0,30)], [5,5])\nglove_l = ball("glove_l", (-40,0,30), 9)\nleg_l = limb("leg_l", [(15,0,0),(15,0,-20)], [5,5])\nshoe_l = ball("shoe_l", (15,0,-20), 9)\ntv = join("tv", body, screen)';
    expect(tool.looseThing(tv)).toEqual({ thing: ['body', 'screen', 'antenna_l'], front: 'screen' });
    expect(tool.looseThing(`${tv}\nm = mascot("m", [body])`)).toBeUndefined();
    // A chair has legs and arms of its own, but a figure with a head goes to creature.
    expect(tool.looseThing('head = ball("head", (0,0,9), 9)\narm = limb("arm", [(0,0,1),(0,0,2)], [1,1])\nleg = limb("leg", [(0,0,1),(0,0,2)], [1,1])')).toBeUndefined();
    expect(tool.looseThing('seat = box("seat", (0,9), (0,9), (0,1))\nleg = box("leg", (0,1), (0,1), (0,9))')).toBeUndefined();
  });

  it('code reads what the viewer counted, also when it says yes', () => {
    const want = 'a television with a screen, 2 antennas on top, 2 arms with white gloves and two legs with big shoes. 12 cm high';
    const f = (s: string) => tool.countFaults(s, want).map((x) => x.text);
    expect(f('SEEN: body (1), screen (1), eye (2), antenna (1), arm (2), leg (0), shoe (0).\n\nyes')).toEqual(['antenna: only 1 seen, 2 asked', 'leg: not seen from the front', 'shoe: not seen from the front']);
    expect(f('SEEN: body 1, screen 0, antenna 2, arm 2, leg 2\n- screen missing')).toEqual(['screen: not seen from the front']);
    expect(f('**SEEN:**\n- Body: 1\n- Screen: 1\n- Antenna: 2\n- Arm: 2\n- Leg: 2\n\n**yes**\n\n- The body is 0 problem')).toEqual([]);
    expect(f('SEEN: body 1, antenna 2, tip 0, knob 0, leg 2\nyes')).toEqual([]);
    expect(tool.countFaults('SEEN: smile 0, eye 2', 'a tv with a happy face').map((x) => x.text)).toEqual(['smile: not seen from the front']);
    expect(f('yes')).toEqual([]);
    expect(f('No.\n- arm: 0 fingers')).toEqual([]);
  });

  it('R231: an asked part without a part in the script is named once', () => {
    const want = 'a walking television with a round screen, 2 antennas on top, no hat';
    const s = '# Screen: round, on the front\ntv = box("tv", (-40,40), (-30,30), (0,60), "wood")\nant1 = limb("ant1", [(6,0,58),(20,0,90)], [2,2])\nm = mascot("m", [tv, ant1])';
    expect(tool.forgotten(s, want)).toHaveLength(1);
    expect(tool.forgotten(s, want)[0]).toMatch(/^screen: disc/);
    expect(tool.forgotten(s.replace('ant1 =', 'screen = disc("screen", (0,-30,30), 20, 3)\nant1 ='), want)).toEqual([]);
    expect(tool.forgotten('tv = box("tv", (0,1), (0,1), (0,1))', want)).toEqual([]);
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
