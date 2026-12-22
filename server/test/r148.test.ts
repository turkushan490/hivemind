// R148: the picture check looks at the details (eyes, teeth, colours, the head in the picture). No GPU here: the vision
// model's answers are fakes. What these tests cannot show: how well a real vision model answers the questions.
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkedLine, verdictEvent, verdictText, type PictureVerdict } from '../src/agent/chatAgent.js';
import {
  boxOf,
  colourOf,
  cropPng,
  decodePng,
  encodePng,
  forgetLooks,
  headPrompt,
  isDetailFact,
  judgeDetails,
  lineOf,
  lookFromTags,
  mergeLook,
  pictureDetails,
  referenceLook,
  withDetails,
  type DetailAsk,
  type Img,
  type RefLook,
} from '../src/agent/pictureDetails.js';
import { detailParts, fixStep, newPictureFix } from '../src/agent/pictureFix.js';
import { learnFrom, runPictureJob, type JobPicture, type PictureJobDeps, type Verdict } from '../src/agent/picturePlan.js';
import { judgeLocal, type CommonTag } from '../src/agent/pictureVerdict.js';
import type { PictureCheckResult } from '../src/services/pictureCheck.js';

/** Nidoking-like references: red eyes, fangs, one horn, a tail, purple skin, eyes open in all of them. */
const ref = (extra: Record<string, number> = {}, caption = 'A purple creature with a horn, fangs and a long tail.'): PictureCheckResult => ({
  tags: { no_humans: 0.9, solo: 0.9, red_eyes: 0.7, fangs: 0.6, single_horn: 0.8, horn: 0.8, tail: 0.85, purple_skin: 0.7, claws: 0.6, 'pokemon_(creature)': 0.9, ...extra },
  caption,
  characters: ['nidoking'],
});
const REFS = [ref(), ref({ open_mouth: 0.6 }), ref({ standing: 0.7 }), ref()];
const NIDO_LOOK: RefLook = { eyesOpen: true, iris: 'red', sclera: 'white', teeth: 'fangs', horns: 1, tail: true, claws: true, colour: 'purple', legs: 2, arms: 2 };

describe('R148 — why a shut or pink eye passed with 91%: how the score is built', () => {
  // judgeLocal (pictureVerdict.ts): 0.5 × CLIP to the references (best three, 0.45→0 … 0.85→1), 0.15 × CLIP to the
  // text (0.15→0 … 0.32→1), 0.35 × the share-weighted reference tags it has. "closed eyes" is a SCENE tag (R71): never
  // compared. An eye colour is one of up to 15 tags. So the eyes are worth almost nothing.
  const common: CommonTag[] = [
    { tag: 'nidoking', share: 1, score: 0.9, character: true },
    { tag: 'red_eyes', share: 0.75, score: 0.7 },
    { tag: 'single_horn', share: 1, score: 0.8 },
    { tag: 'tail', share: 1, score: 0.85 },
    { tag: 'purple_skin', share: 1, score: 0.7 },
    { tag: 'claws', share: 0.75, score: 0.6 },
  ];
  const pic = (tags: Record<string, number>): PictureCheckResult => ({ tags, clipRefs: [0.82, 0.8, 0.81], clipText: 0.3, characters: ['nidoking'] });
  const right = { nidoking: 0.9, red_eyes: 0.7, single_horn: 0.8, tail: 0.8, purple_skin: 0.7, claws: 0.6 };

  it('a picture with the eyes shut scores exactly what the same picture with open eyes scores', () => {
    const open = judgeLocal(pic(right), { common, subject: 'Nidoking' });
    const shut = judgeLocal(pic({ ...right, closed_eyes: 0.9 }), { common, subject: 'Nidoking' });
    expect(open.score).toBe(93);
    expect(shut.score).toBe(93);
    expect(shut.ok).toBe(true);
  });

  it('a pink eye instead of a red one costs a few points: it still passes', () => {
    const { red_eyes: _r, ...rest } = right;
    const pink = judgeLocal(pic({ ...rest, pink_eyes: 0.6 }), { common, subject: 'Nidoking' });
    expect(pink.ok).toBe(true);
    expect(pink.score).toBeGreaterThanOrEqual(88);
  });
});

describe('R148 — what the references agree on', () => {
  it('reads the look from the reference tags: open eyes, iris colour, fangs, one horn, tail, claws, body colour', () => {
    expect(lookFromTags(REFS)).toEqual({ eyesOpen: true, iris: 'red', teeth: 'fangs', horns: 1, tail: true, claws: true, colour: 'purple' });
  });

  it('never claims what they do not agree on: eyes closed in some, two eye colours, too few references', () => {
    const mixed = [ref({ closed_eyes: 0.8 }), ref({ closed_eyes: 0.8 }), ref(), ref()];
    expect(lookFromTags(mixed).eyesOpen).toBeUndefined();
    const colours = [ref(), { ...ref(), tags: { tail: 0.9, blue_eyes: 0.8 } }, { ...ref(), tags: { tail: 0.9, green_eyes: 0.8 } }];
    expect(lookFromTags(colours).iris).toBeUndefined();
    expect(lookFromTags([ref()])).toEqual({});
  });

  it('the tags and the vision model: what both say or one says counts, what they say differently is dropped', () => {
    const m = mergeLook({ eyesOpen: true, iris: 'red', tail: true }, { iris: 'blue', sclera: 'white', tail: true, legs: 2 });
    expect(m).toEqual({ eyesOpen: true, tail: true, sclera: 'white', legs: 2 });
  });

  it('colour words fold to one name', () => {
    expect(colourOf('Crimson')).toBe('red');
    expect(colourOf('light pink')).toBe('pink');
    expect(colourOf('off-white')).toBe('white');
    expect(colourOf('unsure')).toBeUndefined();
  });

  it('the look of the references is read once per subject (kept), and the reference head is cut out', async () => {
    forgetLooks();
    let calls = 0;
    const png = encodePng(40, 40, Buffer.alloc(40 * 40 * 3, 200));
    const ask: DetailAsk = async () => {
      calls++;
      return '{"eyes_open":"yes","iris":"red","sclera":"white","teeth":"two fangs","horns":1,"tail":"yes","legs":2,"face_box":[100,100,500,500]}';
    };
    const a = await referenceLook('o:nidoking', 'Nidoking', [{ data: png, ext: 'png' }], { iris: 'red' }, ask);
    const b = await referenceLook('o:nidoking', 'Nidoking', [{ data: png, ext: 'png' }], { iris: 'red' }, ask);
    expect(calls).toBe(1);
    expect(b).toBe(a);
    expect(a.look).toMatchObject({ eyesOpen: true, iris: 'red', sclera: 'white', horns: 1, tail: true, legs: 2 });
    expect(a.refHead && decodePng(a.refHead.data)).toBeTruthy();
  });

  it('no answer from the vision model: the tags alone, and nothing is kept (it is asked again next time)', async () => {
    forgetLooks();
    let calls = 0;
    const ask: DetailAsk = async () => (calls++, '');
    const img: Img = { data: Buffer.from('x'), ext: 'jpg' };
    expect((await referenceLook('o:x', 'X', [img], { tail: true }, ask)).look).toEqual({ tail: true });
    await referenceLook('o:x', 'X', [img], { tail: true }, ask);
    expect(calls).toBe(2);
  });
});

describe('R148 — the answers are judged by code', () => {
  const full = (x: Record<string, unknown> = {}) => ({ face_box: [300, 100, 600, 400], face_cut_off: 'no', tail: 'yes', claws: 'yes', legs: 2, arms: 2, main_colour: 'purple', ...x });
  const head = (x: Record<string, unknown> = {}) => ({ eyes_open: 'yes', iris: 'red', sclera: 'white', teeth_match: 'same', teeth_or_jaw_broken: 'no', horns: 1, ...x });

  it('#71: an eye squeezed shut while the references have them open is WRONG — "eyes closed, should be open"', () => {
    const r = judgeDetails(NIDO_LOOK, full(), head({ eyes_open: 'no' }));
    expect(r.checked && r.wrong).toEqual(['eyes closed, should be open']);
    expect(r.line).toMatch(/^details: .*eyes ✕ closed, should be open/);
  });

  it('#74: an eye pink instead of white is WRONG — "eye pink, should be white"', () => {
    const r = judgeDetails(NIDO_LOOK, full(), head({ sclera: 'pink' }));
    expect(r.checked && r.wrong).toEqual(['eye pink, should be white (sclera)']);
    expect(r.line).toBe('details: eyes ✕ pink, should be white · teeth ✓ · horns ✓ · tail ✓ · claws ✓ · arms ✓ · legs ✓ · colour ✓');
  });

  it('#71: teeth and jaw that do not add up are WRONG', () => {
    const r = judgeDetails(NIDO_LOOK, full(), head({ teeth_match: 'different', teeth_or_jaw_broken: 'yes' }));
    expect(r.checked && r.wrong).toEqual(['teeth or jaw malformed', 'teeth do not match the references (should be: fangs)']);
  });

  it('#75: a face partly outside the picture is WRONG, with the edge — also when only the tagger saw it', () => {
    const r = judgeDetails(NIDO_LOOK, full({ face_cut_off: 'left' }), head());
    expect(r.checked && r.wrong).toEqual(['face cut off on the left']);
    const t = judgeDetails(NIDO_LOOK, full({ face_box: [0, 100, 300, 400] }), head(), { tags: { head_out_of_frame: 0.7 } });
    expect(t.checked && t.wrong).toEqual(['face cut off on the left']);
  });

  it('an extra limb is WRONG; fewer limbs (hidden by the pose) are not', () => {
    expect((judgeDetails(NIDO_LOOK, full({ legs: 3 }), head()) as { wrong: string[] }).wrong).toEqual(['extra limb: 3 legs, should be 2']);
    expect((judgeDetails(NIDO_LOOK, full({ legs: 1 }), head()) as { wrong: string[] }).wrong).toEqual([]);
  });

  it("what the user asked for wins: a sleeping character has closed eyes, an asked eye colour replaces the references'", () => {
    const sleeping = judgeDetails(NIDO_LOOK, full(), head({ eyes_open: 'no' }), { asked: 'Nidoking sleeping under a tree' });
    expect(sleeping.checked && sleeping.wrong).toEqual([]);
    expect(sleeping.checked && sleeping.unsure).toEqual([]);
    const blue = judgeDetails(NIDO_LOOK, full(), head({ iris: 'blue' }), { asked: 'Nidoking with blue eyes' });
    expect(blue.checked && blue.wrong).toEqual([]);
    const crop = judgeDetails(NIDO_LOOK, full({ face_cut_off: 'top' }), head(), { asked: 'an extreme close-up of his claws' });
    expect(crop.checked && crop.wrong).toEqual([]);
  });

  it('never demands a detail the references do not agree on', () => {
    const r = judgeDetails({ tail: true }, full(), head({ eyes_open: 'no', iris: 'green', sclera: 'pink', teeth_match: 'different' }));
    expect(r.checked && r.wrong).toEqual([]);
    expect(r.line).toBe('details: tail ✓');
  });

  it('uncertain is "not sure", never a pass: an answer of "unsure" or colours that sit close (red or pink)', () => {
    const r = judgeDetails(NIDO_LOOK, full(), head({ eyes_open: 'unsure' }));
    expect(r.checked && r.unsure).toEqual(['eyes']);
    const close = judgeDetails(NIDO_LOOK, full(), head({ iris: 'pink' }));
    expect(close.checked && close.wrong).toEqual([]);
    expect(close.checked && close.unsure).toEqual(['eyes']);
    expect(close.line).toMatch(/eyes \? pink or red\? not sure/);
  });

  it('a small part missing (a tail) shows in the line but never fails the picture by itself (R53)', () => {
    const r = judgeDetails(NIDO_LOOK, full({ tail: 'no' }), head());
    expect(r.checked && r.wrong).toEqual([]);
    expect(r.checked && r.soft).toEqual(['missing "tail"']);
    expect(r.line).toMatch(/tail ✕ missing/);
  });

  it('no answer at all: "details not checked", said as such', () => {
    const r = judgeDetails(NIDO_LOOK, undefined, undefined);
    expect(r).toEqual({ checked: false, why: 'the vision model gave no answer', line: 'details not checked (the vision model gave no answer)' });
    const half = judgeDetails(NIDO_LOOK, full(), undefined);
    expect(half.line).toMatch(/eyes, teeth not checked/);
  });

  it('the questions are short and separate, only about what the references agree on', () => {
    const q = headPrompt({ eyesOpen: true, sclera: 'white' }, 'Nidoking', true);
    expect(q).toMatch(/"eyes_open"/);
    expect(q).toMatch(/"sclera"/);
    expect(q).not.toMatch(/"iris"|"horns"|good/);
    expect(q).toMatch(/FIRST image is the head of Nidoking in a REFERENCE/);
  });
});

describe('R148 — the verdict: a wrong detail makes it WRONG whatever the score, under the bar', () => {
  it('91% with a shut eye → wrong, 79% shown, the fact first', () => {
    const r = judgeDetails(NIDO_LOOK, { face_box: [300, 100, 600, 400], face_cut_off: 'no' }, { eyes_open: 'no', teeth_or_jaw_broken: 'no' });
    const v = withDetails({ ok: true, score: 91, problems: [] as string[] }, r, 80);
    expect(v.ok).toBe(false);
    expect(v.score).toBe(79);
    expect(v.problems[0]).toBe('eyes closed, should be open');
  });

  it('94% not sure about the eye colour → not a pass (no verdict, "not sure"), shown under the bar', () => {
    const r = judgeDetails(NIDO_LOOK, { face_box: [300, 100, 600, 400], face_cut_off: 'no' }, { eyes_open: 'yes', iris: 'unsure', sclera: 'white', teeth_match: 'same', teeth_or_jaw_broken: 'no', horns: 1 });
    const v = withDetails({ ok: true, score: 94, problems: [] as string[] }, r, 80);
    expect(v.ok).toBeUndefined();
    expect(v.unsure).toBe(true);
    expect(v.score).toBe(79);
    expect(verdictText(74, v)).toMatch(/NOT SURE \(79%, under the bar\)/);
    expect(checkedLine(74, v)).toMatch(/not sure \(79% alike\).*eye colour not sure/);
  });

  it('all details right: the verdict stays as it was, with the line', () => {
    const r = judgeDetails({ eyesOpen: true }, { face_box: [300, 100, 600, 400], face_cut_off: 'no' }, { eyes_open: 'yes', teeth_or_jaw_broken: 'no' });
    const v = withDetails({ ok: true, score: 91, problems: [] as string[] }, r, 80);
    expect(v).toEqual({ ok: true, score: 91, problems: [], details: 'details: eyes ✓' });
  });

  it('the line under the picture: the details line first, the facts not said twice', () => {
    const v: PictureVerdict = { ok: false, score: 79, problems: ['eye pink, should be white (sclera)', 'missing "tail"'], details: 'details: eyes ✕ pink, should be white · tail ✕ missing', by: 'local' };
    const e = verdictEvent({ n: 74, path: 'p74.png' }, v);
    expect(e.problems).toEqual(['details: eyes ✕ pink, should be white · tail ✕ missing', 'missing "tail"']);
    expect(isDetailFact('eye pink, should be white (sclera)')).toBe(true);
    const unsure = verdictEvent({ n: 74, path: 'p74.png' }, { problems: [], unsure: true, details: 'details: eyes ? not sure if open' });
    expect(unsure.next).toMatch(/not sure about the details/);
  });

  it('#75: a picture with no verdict says why ("not checked: …"), never only "the checker gave no answer"', () => {
    const v: PictureVerdict = { problems: ['not checked: the check failed (vision model crashed)'] };
    expect(verdictText(75, v)).toMatch(/NOT checked \(the check failed \(vision model crashed\)\)/);
    expect(checkedLine(75, v)).toBe('Picture 75: not checked — the check failed (vision model crashed). Ask again to check it.');
    expect(verdictEvent({ n: 75, path: 'p75.png' }, v).next).toMatch(/^not checked: the check failed/);
  });

  it('lineOf: the worst answer of a part wins', () => {
    expect(lineOf([{ part: 'eyes', state: 'ok', hard: true }, { part: 'eyes', state: 'wrong', hard: true, short: 'pink, should be white' }])).toBe('eyes ✕ pink, should be white');
  });
});

describe('R148 — the findings go to the fix (R143 ladder)', () => {
  const made = 'masterpiece, best quality, nidoking, purple skin, closed eyes, single horn, close-up';

  it('"eyes closed, should be open": open eyes in, "closed eyes" out and into the negative; then stronger', () => {
    const fix = newPictureFix();
    const s = fixStep(['eyes closed, should be open'], fix, { made });
    expect(fix.prompt.has('open eyes')).toBe(true);
    expect(fix.drop?.has('closed eyes')).toBe(true);
    expect(fix.negative.has('closed eyes')).toBe(true);
    expect(s.changes.join('; ')).toMatch(/prompt \+ "open eyes"/);
    const s2 = fixStep(['eyes closed, should be open'], fix, { made: `${made.replace('closed eyes, ', '')}, open eyes` });
    expect(fix.boost?.get('open eyes')).toBe(1.25);
    expect(s2.changes.join('; ')).toMatch(/'open eyes' stronger \(1\.25\)/);
  });

  it('"eye pink, should be white": white sclera in, "pink eyes" into the negative', () => {
    const fix = newPictureFix();
    fixStep(['eye pink, should be white (sclera)'], fix, { made });
    expect(fix.prompt.has('white sclera')).toBe(true);
    expect(fix.negative.has('pink eyes')).toBe(true);
    expect(fix.negative.has('closed eyes')).toBe(true);
  });

  it('"face cut off on the left": more room (zoomed out), the close-up out, "out of frame" in the negative', () => {
    const fix = newPictureFix();
    fixStep(['face cut off on the left'], fix, { made });
    expect(fix.prompt.has('zoomed out')).toBe(true);
    expect(fix.drop?.has('close-up')).toBe(true);
    expect(fix.negative.has('head out of frame')).toBe(true);
  });

  it('never fights what the user asked for: "closed eyes" stays when they asked for a sleeping one', () => {
    const fix = newPictureFix();
    const s = fixStep(['eyes closed, should be open'], fix, { made, asked: 'Nidoking sleeping' });
    expect(fix.prompt.has('open eyes')).toBe(false);
    expect(s.changes.join(' ')).toMatch(/left as it is: you asked for "sleeping"/);
  });

  it('detailParts reads every fact the detail check writes', () => {
    expect(detailParts(['iris pink, should be red', 'teeth or jaw malformed', 'teeth do not match the references (should be: fangs)', '2 horns, should be 1'])).toEqual({
      parts: ['red eyes', 'fangs', 'single horn'],
      negative: ['pink eyes', 'bad teeth', 'deformed mouth'],
    });
  });

  it('learnFrom names what is new for the next try', () => {
    const fix = newPictureFix();
    const r = learnFrom(['eyes closed, should be open', 'eye pink, should be white (sclera)'], { model: 'wai.safetensors' }, fix, true, false, { made });
    expect(r.note).toMatch(/open eyes/);
    expect(r.note).toMatch(/white sclera/);
    expect(r.style?.negative).toMatch(/closed eyes/);
    expect(r.style?.negative).toMatch(/pink eyes/);
  });

  it('a whole job: the shut-eye picture is made again with open eyes and without "closed eyes"', async () => {
    const prompts: string[] = [];
    let n = 0;
    const deps: PictureJobDeps = {
      render: async (prompt) => (prompts.push(prompt), { n: ++n, path: `p${n}.png`, prompt }),
      check: async (p: JobPicture): Promise<Verdict> => (p.n === 1 ? { ok: false, problems: ['eyes closed, should be open'] } : { ok: true, problems: [] }),
      note: () => {},
      signal: new AbortController().signal,
    };
    const r = await runPictureJob({ prompts: ['masterpiece, nidoking, purple skin, closed eyes, standing'], style: { model: 'wai.safetensors' }, subject: 'Nidoking' }, deps);
    expect(r.good.map((p) => p.n)).toEqual([2]);
    expect(prompts[1]).toMatch(/open eyes/);
    expect(prompts[1]).not.toMatch(/closed eyes/);
  });

  it('#75: a check that throws leaves the picture "not checked" (not passed, not silently dropped)', async () => {
    const deps: PictureJobDeps = {
      render: async (prompt) => ({ n: 1, path: 'p1.png', prompt }),
      check: async () => {
        throw new Error('vision model crashed');
      },
      note: () => {},
      signal: new AbortController().signal,
    };
    const r = await runPictureJob({ prompts: ['nidoking'], style: { model: 'wai.safetensors' } }, deps);
    expect(r.unchecked.map((p) => p.n)).toEqual([1]);
  });
});

describe('R148 — the head is cut out at a higher resolution (no image library)', () => {
  /** A 100×80 picture: grey, with a red square at x 40-59, y 20-39 (the "head"). */
  const picture = () => {
    const w = 100;
    const h = 80;
    const rgb = Buffer.alloc(w * h * 3, 128);
    for (let y = 20; y < 40; y++) for (let x = 40; x < 60; x++) rgb.set([255, 0, 0], (y * w + x) * 3);
    return { data: encodePng(w, h, rgb), ext: 'png' };
  };

  it('a PNG is read back the same as it was written', () => {
    const p = decodePng(picture().data)!;
    expect([p.w, p.h]).toEqual([100, 80]);
    expect([...p.rgb.subarray((25 * 100 + 45) * 3, (25 * 100 + 45) * 3 + 3)]).toEqual([255, 0, 0]);
  });

  it('reads the PNG row filters (sub, paeth) and RGBA laid on white', () => {
    // 2×2 RGBA: row 1 with filter 1 (sub), row 2 with filter 4 (paeth) — all zero, so it repeats the row above.
    // Sub adds the pixel to the left to every byte, the alpha too: 255 + 1 wraps to 0 (fully see-through).
    const raw = Buffer.from([1, 10, 20, 30, 255, 5, 5, 5, 1, 4, 0, 0, 0, 0, 0, 0, 0, 0]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const crcOf = (b: Buffer) => {
      let c = -1;
      for (const x of b) {
        c ^= x;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return (c ^ -1) >>> 0;
    };
    const chunk = (kind: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crcOf(body), body.length + 4);
      return out;
    };
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    const p = decodePng(png)!;
    // (0,0) = 10,20,30 opaque; (1,0) = 15,25,35 at alpha 0 → white; the second row repeats the first (paeth of zeros).
    expect([...p.rgb.subarray(0, 3)]).toEqual([10, 20, 30]);
    expect([...p.rgb.subarray(3, 6)]).toEqual([255, 255, 255]);
    expect([...p.rgb.subarray(6, 9)]).toEqual([10, 20, 30]);
  });

  it('the head box (0-1000) is cut out with room around it and made bigger', () => {
    const box = boxOf([400, 250, 600, 500])!;
    expect(box).toEqual([0.4, 0.25, 0.6, 0.5]);
    const c = cropPng(picture(), box)!;
    const p = decodePng(c.data)!;
    // 20×20 head + 20% on each side = 28×28, made 3× bigger (the most).
    expect([p.w, p.h]).toEqual([84, 84]);
    const mid = (42 * 84 + 42) * 3;
    expect([...p.rgb.subarray(mid, mid + 3)]).toEqual([255, 0, 0]);
  });

  it('no box, a box of nothing or a picture that is no PNG: no crop (the whole picture is asked about)', () => {
    expect(boxOf(undefined)).toBeUndefined();
    expect(boxOf([10, 10, 11, 11])).toBeUndefined();
    expect(boxOf([0.1, 0.1, 0.5, 0.5])).toEqual([0.1, 0.1, 0.5, 0.5]);
    expect(boxOf([200, 100, 1600, 500], { w: 2000, h: 1000 })).toEqual([0.1, 0.1, 0.8, 0.5]);
    expect(cropPng({ data: Buffer.from('jpeg'), ext: 'jpg' }, [0, 0, 1, 1])).toBeUndefined();
  });

  it('one picture: the whole picture first, then the head crop next to the reference head; the answers judged', async () => {
    const seen: (string | undefined)[][] = [];
    const refHead: Img = { data: encodePng(30, 30, Buffer.alloc(30 * 30 * 3, 90)), ext: 'png' };
    const size = (i: Img) => {
      const p = decodePng(i.data);
      return p ? `${p.w}x${p.h}` : undefined;
    };
    const ask: DetailAsk = async (prompt, images) => {
      seen.push(images.map(size));
      return /face_box/.test(prompt) ? '{"face_box":[400,250,600,500],"face_cut_off":"no","tail":"yes"}' : '<think>hmm</think>{"eyes_open":"yes","sclera":"pink","teeth_or_jaw_broken":"no"}';
    };
    const r = await pictureDetails(picture(), { eyesOpen: true, sclera: 'white', tail: true }, 'Nidoking', refHead, ask);
    expect(seen).toEqual([['100x80'], ['30x30', '84x84']]);
    expect(r.checked && r.wrong).toEqual(['eye pink, should be white (sclera)']);
    expect(r.line).toBe('details: eyes ✕ pink, should be white · tail ✓');
  });
});
