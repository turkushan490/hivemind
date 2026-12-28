// R301 A: a word about pictures is no order; what the user sends is the reference; Blender builds.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { asksForPictures, countIn, heuristicPlan, intentsOf, loraDownloadAsk, pictureOnlyAsk } from '../src/agent/chatAgent.js';
import { readRefusals } from '../src/agent/promptClean.js';
import { pickedNumbers, referencesIn, referencesNote, wantsPictureWay, withOwn } from '../src/agent/referencePics.js';
import { readWishes } from '../src/agent/wishes.js';
import { rangeOf, sendFile } from '../src/services/sendFile.js';

const LONG = 'Okay so this is the creature I mean, please keep the horn and the tail. You can base it on the number 7 image. I can give you some images too, here they are, and a 3D file you can cheat on. You can take the file out if you need. It must be made in Blender.';

describe('R301 A1: what is ordered', () => {
  it.each([
    [LONG, false],
    ['make a workflow for looking at 5 images', false],
    ['write me a list, then make a list of all my images', false],
    ['make a 3D model from these pictures', false],
    ['create a story from these photos', false],
    ['make a text for the pictures', false],
    ['generate a description of the image', false],
    ['maak een workflow om plaatjes te bekijken', false],
    ['maak een 3D-model van deze plaatjes', false],
    ['maak een lijst van mijn foto\'s', false],
    ['ik geef je wat plaatjes', false],
    ['ik kan je een paar foto\'s geven', false],
    ['kun je een tekst bij de foto\'s maken', false],
    ['make a new version from this picture', true],
    ['make a website with 3 pictures', true],
    ['maak een website met 3 plaatjes', true],
    ['maak 3 plaatjes van een vos', true],
    ['wil je twee mooie plaatjes van een vos maken?', true],
    ['geef me een plaatje van een draak', true],
    ['make a picture for the project', true],
  ])('%s → %s', (t, yes) => expect(asksForPictures(t)).toBe(yes));
  it('reaches everything that uses it', () => {
    const t = 'make a workflow for looking at 5 images';
    expect(intentsOf(t)).not.toContain('pictures');
    expect(heuristicPlan(t, false).action).toBe('answer');
    expect(pictureOnlyAsk(t)).toBe(false);
    expect(pictureOnlyAsk('maak 3 plaatjes van een vos')).toBe(true);
    expect(loraDownloadAsk('download the fox lora')).toBe(true);
    expect(heuristicPlan(LONG, false).action).toBe('answer');
    expect(countIn('base it on the number 7 image')).toBeUndefined();
    expect(readWishes('make number 7 image in 3D').some((w) => w.kind === 'count')).toBe(false);
  });
});

describe('R301 A3: the pictures the user means', () => {
  it.each([
    [LONG, [7]],
    ['I like image number 3 and it should be tall', [3]],
    ['use pictures 2 and 4 for the shape please, thank you', [2, 4]],
    ['make it like the 5th picture but bigger', [5]],
    ['neem nummer 6 plaatje als voorbeeld voor het beest', [6]],
    ['make 7 pictures of a fox', []],
    ['picture 7 is wrong, make it again', []],
    ['the horn must be 7 mm in the picture', []],
    ['use the picture 7 cm wide', []],
    ['2 and 4', [2, 4]],
  ])('%s', (t, want) => expect(pickedNumbers(t)).toEqual(want));
  it('puts own pictures on the card after the known numbers, and first in use', () => {
    const found = { subject: 'horned beast', paths: Array.from({ length: 10 }, (_, i) => `r${i + 1}.png`) };
    const set = withOwn(found, ['a.png', 'b.png', 'c.png']);
    expect(set.paths[6]).toBe('r7.png');
    expect(set.own).toEqual([11, 12, 13]);
    const h = [
      { role: 'assistant', events: [{ type: 'references', ...found }] },
      { role: 'user', text: LONG },
      { role: 'assistant', events: [{ type: 'references', ...set }] },
    ];
    const r = referencesIn(h);
    expect(r.chosen).toEqual([11, 12, 13, 7]);
    expect(referencesNote(r.set, r.chosen, false)).toMatch(/SENT picture 11, picture 12, picture 13 THEMSELVES/);
    expect(withOwn(undefined, ['a.png']).own).toEqual([1]);
  });
  it('reads leave as leave, not as a wish', () => {
    expect(readRefusals('You can take the file out if you need')).toEqual([]);
    expect(readRefusals(LONG)).toEqual([]);
    expect(readRefusals('take the hat off').map((r) => r.thing)).toEqual(['hat']);
    expect(readRefusals('remove the ice cream')).toHaveLength(1);
  });
});

describe('R301 C1: Blender builds', () => {
  it.each([
    [['make a 3D model of a beast'], false],
    [['make it in Blender', 'here are my pictures, make it 3D'], false],
    [['make it in Blender', 'try it with ComfyUI then'], true],
    [['use ComfyUI', 'no, in Blender'], false],
    [['make a 3D model straight from this picture'], true],
    [['use image to 3D for this one'], true],
    [['maak het rechtstreeks van de foto'], true],
  ])('%j → picture way %s', (t, yes) => expect(wantsPictureWay(t)).toBe(yes));
});

describe('R301 A3f: a film in parts', () => {
  it('reads the part that is asked for', () => {
    expect(rangeOf('bytes=0-1', 10)).toEqual({ start: 0, end: 1 });
    expect(rangeOf('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
    expect(rangeOf('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(rangeOf('bytes=10-', 10)).toBe('bad');
    expect(rangeOf(undefined, 10)).toBeUndefined();
    expect(rangeOf('bytes=0-1,3-4', 10)).toBeUndefined();
  });
  it('sends it', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'r301-')), 'x.mp4');
    writeFileSync(f, '0123456789');
    const app = Fastify();
    app.get('/x', async (req, reply) => sendFile(req, reply, f, 10));
    const part = await app.inject({ url: '/x', headers: { range: 'bytes=2-4' } });
    expect([part.statusCode, part.body, part.headers['content-range']]).toEqual([206, '234', 'bytes 2-4/10']);
    const all = await app.inject('/x');
    expect([all.statusCode, all.body, all.headers['accept-ranges']]).toEqual([200, '0123456789', 'bytes']);
    expect((await app.inject({ url: '/x', headers: { range: 'bytes=20-' } })).statusCode).toBe(416);
    await app.close();
  });
});
