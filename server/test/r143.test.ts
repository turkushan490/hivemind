import { describe, expect, it } from 'vitest';
import type { PictureStyle } from '../src/agent/chatImages.js';
import { askedSize, sizeFor } from '../src/agent/chatImages.js';
import { buildPrompt, fixStep, levelIn, missingParts, newPictureFix } from '../src/agent/pictureFix.js';
import { learnFrom, runPictureJob, type JobPicture, type PictureJobDeps, type Verdict } from '../src/agent/picturePlan.js';
import { captionHas, judgeLocal, otherCharacter, subjectName } from '../src/agent/pictureVerdict.js';

const WAI: PictureStyle = { model: 'waiIllustriousSDXL_v170.safetensors' };

/** A fake ComfyUI + checker: it records every prompt and setting rendered; the checker decides per picture. */
function studio(check: (p: JobPicture) => Verdict, o: { fallback?: PictureStyle[] } = {}) {
  const renders: { prompt: string; style?: PictureStyle }[] = [];
  const notes: string[] = [];
  const learned: string[] = [];
  const left = [...(o.fallback ?? [])];
  let n = 0;
  const deps: PictureJobDeps = {
    render: async (prompt, style) => {
      renders.push({ prompt, style });
      return { n: ++n, path: `p${n}.png`, prompt };
    },
    check: async (p) => check(p),
    note: (t) => notes.push(t),
    learned: (_p, c) => learned.push(c),
    fallback: () => left.shift(),
    signal: new AbortController().signal,
  };
  return { deps, renders, notes, learned };
}
const key = (r: { prompt: string; style?: PictureStyle }) => JSON.stringify([r.prompt, r.style?.model, r.style?.negative, r.style?.loras]);

describe('R143 — a wrong picture is fixed by what is wrong with it', () => {
  it('a checker that keeps saying "tail" is missing sees a different prompt every try (never the same one twice)', async () => {
    const s = studio(() => ({ ok: false, problems: ['missing "tail"'] }));
    const r = await runPictureJob({ prompts: ['masterpiece, best quality, nidoking, purple, horn, tail, standing'], style: WAI, subject: 'nidoking', testTries: 4 }, s.deps);
    const keys = s.renders.map(key);
    for (let i = 1; i < keys.length; i++) expect(keys[i]).not.toBe(keys[i - 1]);
    // Already in the prompt → behind the subject at 1.25, then 1.45, never more.
    expect(s.renders[1].prompt).toMatch(/nidoking, \(tail:1\.25\)/);
    expect(s.renders[2].prompt).toMatch(/\(tail:1\.45\)/);
    expect(s.renders.map((x) => x.prompt).join(' ')).not.toMatch(/tail:1\.[6-9]/);
    // At the top and still missing with no other model: it says so, and that only the seed is new.
    expect(s.learned.some((t) => /'tail' still missing at the top weight \(1\.45\)/.test(t) && /only the seed is new/.test(t))).toBe(true);
    expect(r.good).toEqual([]);
  });

  it('a test picture that keeps missing "tail" climbs the same ladder', async () => {
    const s = studio(() => ({ ok: false, problems: ['missing "tail"'] }));
    const r = await runPictureJob({ prompts: ['nidoking, tail', 'nidoking, tail, sitting'], style: WAI, subject: 'nidoking' }, s.deps);
    expect(r.testFailed).toBe(true);
    expect(s.renders.map((x) => x.prompt)).toEqual(['nidoking, tail', 'nidoking, (tail:1.25), accurate character design, full body', 'nidoking, (tail:1.45), accurate character design, full body']);
  });

  it('a model that keeps failing is switched; the ladder goes on there and no two renders are the same', async () => {
    const other: PictureStyle = { model: 'noobaiXL.safetensors' };
    const s = studio(() => ({ ok: false, problems: ['missing "tail"'] }), { fallback: [other] });
    const r = await runPictureJob({ prompts: ['nidoking, tail'], style: WAI, subject: 'nidoking', testTries: 5 }, s.deps);
    expect(r.switched).toContain('noobaiXL.safetensors');
    expect(s.learned.some((t) => /switching to another model \(noobaiXL/.test(t))).toBe(true);
    // The learned negative goes along to the new model.
    expect(s.renders.find((x) => x.style?.model === 'noobaiXL.safetensors')?.style?.negative).toMatch(/close-up/);
    // A render the same as the one before only when nothing is left to change, and then the note says exactly that.
    const keys = s.renders.map(key);
    for (let i = 1; i < keys.length; i++) if (keys[i] === keys[i - 1]) expect(s.learned[i - 1]).toMatch(/nothing else is left to change and no other model fits: only the seed is new/);
    expect(s.learned.some((t) => /still missing at the top weight/.test(t))).toBe(true);
  });

  it('the note names only what is NEW in this try', async () => {
    const s = studio((p) => (p.n < 3 ? { ok: false, problems: ['missing "tail"'] } : { ok: true, problems: [] }));
    await runPictureJob({ prompts: ['nidoking, standing'], style: WAI, subject: 'nidoking' }, s.deps);
    expect(s.learned[0]).toMatch(/prompt \+ "[^"]*tail/);
    // The second time "tail" is already in the prompt: only the new weight is named, not the old addition again.
    expect(s.learned[1]).toMatch(/'tail' stronger \(1\.25\)/);
    expect(s.learned[1]).not.toMatch(/prompt \+ "[^"]*tail/);
    expect(s.learned[1]).not.toMatch(/accurate character design/);
  });

  it('a contradiction is taken out and its opposite goes into the negative ("closed eyes or small fangs")', () => {
    const fix = newPictureFix();
    const l = learnFrom(['missing "black eyes"', 'missing "fangs"'], WAI, fix, true, false, { made: 'nidoking, closed eyes or small fangs, purple', asked: 'make nidoking 512x512' });
    const next = buildPrompt('nidoking, closed eyes or small fangs, purple', [], fix);
    expect(next).not.toMatch(/closed eyes/);
    expect(next).toMatch(/small fangs/);
    expect(next).toMatch(/black eyes/);
    expect(l.style?.negative).toMatch(/closed eyes/);
    expect(l.note).toMatch(/took out "closed eyes"/);
  });

  it('never fights what the user asked for: a sleeping Snorlax keeps closed eyes', () => {
    const fix = newPictureFix();
    const l = learnFrom(['missing "black eyes"'], WAI, fix, true, false, { made: 'snorlax, sleeping, closed eyes', asked: 'a sleeping Snorlax' });
    expect(buildPrompt('snorlax, sleeping, closed eyes', [], fix)).toBe('snorlax, sleeping, closed eyes, accurate character design');
    expect(l.style?.negative ?? '').not.toMatch(/closed eyes/);
    expect(l.note).toMatch(/'black eyes' left as it is: you asked for "sleeping"/);
  });

  it('a close-up is taken out for a missing tail; the user asking for a portrait keeps it', () => {
    const fix = newPictureFix();
    fixStep(['missing "tail"'], fix, { made: 'nidoking, close-up, tail' });
    expect(buildPrompt('nidoking, close-up, tail', [], fix)).toBe('nidoking, (tail:1.25), full body');
    const mine = newPictureFix();
    fixStep(['missing "tail"'], mine, { made: 'nidoking, portrait', asked: 'a portrait of Nidoking' });
    expect(buildPrompt('nidoking, portrait', [], mine)).toBe('nidoking, portrait');
  });

  it('another character: the wanted name first and stronger, the wrong one in the negative (not when both were asked)', () => {
    const fix = newPictureFix();
    const l = learnFrom(['shows Nidoqueen, not Nidoking'], WAI, fix, true, false, { made: 'masterpiece, nidoking, purple', asked: 'nidoking please' });
    expect(buildPrompt('masterpiece, nidoking, purple', [], fix)).toBe('(Nidoking:1.25), masterpiece, purple');
    expect(l.style?.negative).toMatch(/nidoqueen/);
    expect(l.note).toMatch(/'Nidoking' first and stronger \(1\.25\)/);
    // The next wrong one goes to 1.45.
    fixStep(['shows Nidoqueen, not Nidoking'], fix, { made: '(Nidoking:1.25), masterpiece, purple' });
    expect(fix.lead).toEqual({ name: 'Nidoking', weight: 1.45 });
    const both = newPictureFix();
    fixStep(['shows Nidoqueen, not Nidoking'], both, { made: 'nidoking and nidoqueen', asked: 'Nidoking and Nidoqueen together' });
    expect([...both.negative]).not.toContain('nidoqueen');
  });

  it('FLUX.2 gets plain words, never the weight syntax', async () => {
    const flux: PictureStyle = { model: 'flux-2-klein-9b.safetensors', arch: 'flux2' };
    const s = studio(() => ({ ok: false, problems: ['missing "tail"'] }));
    await runPictureJob({ prompts: ['a nidoking standing, tail'], style: flux, subject: 'nidoking', testTries: 3 }, s.deps);
    expect(s.renders.map((r) => r.prompt).join(' ')).not.toMatch(/:\d/);
    expect(s.renders[1].prompt).not.toBe(s.renders[0].prompt);
  });

  it('free-form problems of the vision model count: "missing the tail", "has no tail", "the tail is not visible"', () => {
    expect(missingParts(['missing the tail'])).toEqual(['tail']);
    expect(missingParts(['the creature has no tail'])).toEqual(['tail']);
    expect(missingParts(['the tail is not visible'])).toEqual(['tail']);
    expect(missingParts(['main subject is missing (the man is not present)', 'extra or missing limbs'])).toEqual([]);
  });

  it('a remake in a later turn reads the level back from the stored prompt', () => {
    expect(levelIn('nidoking, (tail:1.25), purple', 'tail')).toBe(1.25);
    const fix = newPictureFix();
    const st = fixStep(['missing "tail"'], fix, { made: 'nidoking, (tail:1.25), purple' });
    expect(st.changes).toContain("'tail' stronger (1.45)");
    expect(buildPrompt('nidoking, (tail:1.25), purple', [], fix)).toBe('nidoking, (tail:1.45), purple, full body');
    // With the subject known, it goes right behind it.
    expect(buildPrompt('masterpiece, purple, nidoking, (tail:1.25)', [], fix, { subject: 'Nidoking' })).toBe('masterpiece, purple, nidoking, (tail:1.45), full body');
  });

  it('what one job learned carries over to the next job of the turn (the shared fix)', async () => {
    const fix = newPictureFix();
    const a = studio((p) => (p.n === 1 ? { ok: false, problems: ['missing "tail"'] } : { ok: true, problems: [] }));
    await runPictureJob({ prompts: ['nidoking, tail'], style: WAI, fix, subject: 'nidoking' }, a.deps);
    const b = studio(() => ({ ok: true, problems: [] }));
    await runPictureJob({ prompts: ['nidoking, tail, sitting'], style: WAI, fix, subject: 'nidoking' }, b.deps);
    expect(b.renders[0].prompt).toMatch(/\(tail:1\.25\)/);
  });
});

describe('R143 — the check reads its own caption and a lower-case subject', () => {
  const common = [
    { tag: 'tail', share: 0.9, score: 0.9 },
    { tag: 'horn', share: 0.9, score: 0.9 },
    { tag: 'solo', share: 0.9, score: 0.9 },
  ];
  it('a part the caption clearly names counts as present; "without a tail" does not; "solo" never from a caption', () => {
    expect(captionHas('A purple creature with a long tail and a horn.', 'tail')).toBe(true);
    expect(captionHas('A purple creature without a tail.', 'tail')).toBe(false);
    expect(captionHas('Its tail is not visible.', 'tail')).toBe(false);
    expect(captionHas('Its eyes are closed.', 'black_eyes')).toBe(false);
    expect(captionHas('A solo creature.', 'solo')).toBe(false);
    const v = judgeLocal({ clipRefs: [0.8, 0.8, 0.8], tags: { horn: 0.9, solo: 0.9 }, caption: 'Nidoking with a long tail' }, { common, subject: 'nidoking' });
    expect(v.problems.join()).not.toMatch(/tail/);
  });

  it('a lower-case subject names the character, so Nidoqueen in the caption is another character', () => {
    expect(subjectName('nidoking')).toBe('Nidoking');
    expect(subjectName('nidoking pokemon')).toBe('Nidoking');
    expect(subjectName('a blue turtle')).toBeUndefined();
    expect(otherCharacter({ caption: 'Digital illustration of Nidoqueen standing.' }, 'nidoking')).toBe('Nidoqueen');
    const v = judgeLocal({ clipRefs: [0.75, 0.75, 0.75], tags: { tail: 0.9, horn: 0.9, solo: 0.9 }, caption: 'Digital illustration of Nidoqueen' }, { common, subject: 'nidoking' });
    expect(v.ok).toBe(false);
    expect(v.problems[0]).toBe('shows Nidoqueen, not Nidoking');
  });

  it('R53 still holds: a LoRA made for the subject makes a look-alike name no proof', () => {
    const v = judgeLocal({ clipRefs: [0.8, 0.8, 0.8], tags: { tail: 0.9, horn: 0.9, solo: 0.9 }, caption: 'Digital illustration of Nidoqueen' }, { common, subject: 'nidoking', loras: ['char/Nidoking_Pokemon_IL.safetensors'] });
    expect(v.ok).not.toBe(false);
  });
});

describe('R143 — the picture size', () => {
  it('a square request gives a square picture, at 1024 on SDXL; another shape keeps its shape', () => {
    expect(askedSize('make 4 of nidoking 512x512')).toEqual({ width: 512, height: 512 });
    expect(askedSize('512 by 512 by using wai')).toEqual({ width: 512, height: 512 });
    expect(askedSize('a square one')).toEqual({ width: 1024, height: 1024 });
    expect(askedSize('make 3 pictures')).toBeUndefined();
    expect(sizeFor({ width: 512, height: 512 })).toEqual({ width: 1024, height: 1024 });
    expect(sizeFor({ width: 512, height: 512 }, true)).toEqual({ width: 512, height: 512 });
    expect(sizeFor({ width: 1216, height: 832 })).toEqual({ width: 1216, height: 832 });
    const wide = sizeFor({ width: 640, height: 360 });
    expect(wide.width).toBeGreaterThan(wide.height);
    expect(wide.width * wide.height).toBeGreaterThan(900_000);
  });
});
