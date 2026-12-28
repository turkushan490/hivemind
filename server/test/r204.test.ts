import { expect, test } from 'vitest';
import { blockBody, looseBody } from '../src/agent/model3dTool.js';
import { BLENDER_HELPERS, blenderExample, blenderGuide, blenderHint } from '../src/services/blender.js';

const STICK = 'hips = ball("hips", (0,0,300), (120,100,100))\ntorso = loft("torso", [(300,140,120),(600,60,50)])\nhead = ball("head", (0,-25,860), (90,80,100))\nleft_arm = limb("left_arm", [(80,-10,450),(80,-50,550)], [12,8])\nleft_leg = limb("left_leg", [(80,-10,300),(80,-80,20)], [25,10])';

test('a body placed by hand is recognised, a creature or another thing is not', () => {
  expect(looseBody(STICK)).toBe(true);
  expect(looseBody(`body = creature("nido", height=100)\n${STICK}`)).toBe(false);
  expect(looseBody('head = cylinder("head", (0,0,0), (0,0,5), 8)\nshaft = cylinder("shaft", (0,0,5), (0,0,40), 4)')).toBe(false);
  expect(looseBody('head = ball("head", (0,0,9), 5)\narmour = box("armour", (0,1), (0,1), (0,1))\nbase = open_file("a.glb")')).toBe(false);
});

test('a figure made of blocks is recognised, technical blocks are not', () => {
  const names = (...n: string[]) => n.map((name) => ({ name }));
  expect(blockBody(names('torso', 'head', 'snout', 'left_ear', 'left_arm', 'foot_l', 'tail'))).toBe(true);
  expect(blockBody(names('body', 'Head', 'Left Leg'))).toBe(true);
  expect(blockBody(names('body', 'head', 'shaft'))).toBe(false);
  expect(blockBody(names('base', 'arm', 'clamp', 'foot'))).toBe(false);
  expect(blockBody(names('table_top', 'leg_1', 'leg_2', 'body'))).toBe(false);
  expect(blockBody(undefined)).toBe(false);
});

test('the AI is told about creature(), with an example and a hint', () => {
  expect(blenderGuide()).toContain('START WITH creature');
  expect(blenderGuide()).toMatch(/fast, quick, simple/);
  expect(BLENDER_HELPERS.creature).toContain('leg_thick');
  expect(blenderExample('creature')).toContain('creature("monster"');
  expect(blenderHint("creature() got an unexpected keyword argument 'wings'")).toContain('horn=0');
});

test('R206: the option names in the hint are the ones creature() really has', async () => {
  const { readFileSync } = await import('node:fs');
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8');
  const sig = /def creature_body\(([\s\S]*?)\):/.exec(py)![1];
  const real = [...sig.matchAll(/(\w+)=/g)].map((m) => m[1]).sort();
  const told = BLENDER_HELPERS.creature.split(',').map((x) => x.trim().split('=')[0]).filter(Boolean).sort();
  expect(told).toEqual(real);
  const words = /CREATURE_WORDS = \{([\s\S]*?)\n\}/.exec(py)![1];
  for (const m of words.matchAll(/'\w+': '(\w+)'/g)) expect(real).toContain(m[1]);
});

test('R271: things in the hand and on the head are placed by code, and the AI is told', () => {
  expect(blenderGuide()).toContain('hold(body, sword, hand="right")');
  expect(blenderGuide()).toContain('wear(body, helmet, feather)');
  expect(Object.keys(BLENDER_HELPERS)).toEqual(expect.arrayContaining(['hold', 'wear']));
});
