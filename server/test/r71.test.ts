// R71: the picture check with references compares the character, not the scene; "check picture N" checks only those.
import { describe, expect, it } from 'vitest';
import { characterTags, hasOthers, judgeLocal, promptFromTags, type CommonTag } from '../src/agent/pictureVerdict.js';
import { checkedLine, guardCreature, pictureCheckAsk } from '../src/agent/chatAgent.js';
import { learnFrom } from '../src/agent/picturePlan.js';
import { stopReason } from '../src/api/chats.js';

const tag = (t: string, share = 1, character = false): CommonTag => ({ tag: t, share, score: 0.9, ...(character && { character: true }) });
// The 10 Snorlax references of the chat shared these (2026-12-13).
const SNORLAX: CommonTag[] = [
  tag('snorlax', 1, true),
  tag('no_humans'),
  tag('solo'),
  tag('closed_mouth', 0.8),
  tag('sitting', 0.8),
  tag('smile', 0.7),
  tag('facing_viewer', 0.7),
  tag('closed_eyes', 0.7),
  tag('fat', 0.9),
  tag('claws', 0.7),
  tag('white_background', 0.7),
];

describe('R71: references say what the character looks like, not the scene', () => {
  it('pose, expression, background and count tags are never required', () => {
    const keep = characterTags(SNORLAX, { others: true }).map((t) => t.tag);
    expect(keep).toEqual(['snorlax', 'fat', 'claws']);
    // A lone creature still keeps "solo"/"no humans" (a second copy or a person in a costume is wrong there).
    expect(characterTags(SNORLAX).map((t) => t.tag)).toEqual(['snorlax', 'no_humans', 'solo', 'fat', 'claws']);
  });

  it('a second subject or a human in the request', () => {
    expect(hasOthers('Snorlax with a man')).toBe(true);
    expect(hasOthers('snorlax, 1boy, sitting together')).toBe(true);
    expect(hasOthers('Pikachu and Ash')).toBe(true);
    expect(hasOthers('Mew met een meisje')).toBe(true);
    expect(hasOthers('chubby snorlax sleeping, no humans, solo')).toBe(false);
    expect(hasOthers('Make 10 pictures of Blastoise with two cannons')).toBe(false);
    expect(hasOthers('Gengar in watercolor style')).toBe(false);
  });

  it('Snorlax + a man passes when Snorlax looks right and the man is there', () => {
    const r = { clipRefs: [0.82, 0.8, 0.79], clipText: 0.3, tags: { snorlax: 0.9, fat: 0.8, claws: 0.6, '1boy': 0.9, standing: 0.7, open_mouth: 0.6 } };
    const v = judgeLocal(r, { common: SNORLAX, others: true, subject: 'Snorlax with a man' });
    expect(v.ok).toBe(true);
    expect(v.problems.join(' ')).not.toMatch(/no humans|solo|facing viewer|sitting|smile/);
    expect(v.real).toBeUndefined();
  });

  it('a lone Snorlax with a person in it is still a real problem', () => {
    const r = { clipRefs: [0.8, 0.8, 0.8], clipText: 0.3, tags: { snorlax: 0.9, fat: 0.8, claws: 0.6, '1boy': 0.9 } };
    const v = judgeLocal(r, { common: SNORLAX, subject: 'Snorlax' });
    expect(v.real).toBe(true);
    expect(v.problems.join(' ')).toMatch(/no humans/);
  });

  it('the reference prompt has the look only, never the references\' pose or "no humans, solo"', () => {
    const p = promptFromTags('chubby snorlax', SNORLAX);
    expect(p).toMatch(/snorlax/);
    expect(p).toMatch(/fat/);
    expect(p).not.toMatch(/no humans|solo|sitting|smile|facing viewer|closed eyes|white background/);
  });

  it('the fixer never adds "no humans"/"solo" when a man was asked for', () => {
    const fix = { prompt: new Set<string>(), negative: new Set<string>() };
    learnFrom(['main subject is missing (the man is not present)', 'second copy of the main subject', 'missing "no humans"', 'missing "solo"', 'a person'], undefined, fix, true, true);
    expect([...fix.prompt]).not.toContain('no humans');
    expect([...fix.prompt]).not.toContain('solo');
    expect([...fix.negative]).not.toContain('human');
    const lone = { prompt: new Set<string>(), negative: new Set<string>() };
    learnFrom(['a person in a costume'], undefined, lone, true);
    expect([...lone.prompt]).toContain('no humans');
  });

  it('guardCreature: no "no humans, solo" and no human negative for Snorlax with a man', () => {
    const g = guardCreature({ model: 'm.safetensors' }, 'Snorlax with a man', ['snorlax, no humans, solo, 1boy, a man sitting next to it'], false);
    expect(g.prompts[0]).not.toMatch(/no humans|solo/);
    expect(g.style?.negative ?? '').not.toMatch(/\b1boy\b|\bperson\b/);
    const lone = guardCreature({ model: 'm.safetensors' }, 'Snorlax', ['snorlax sleeping'], false);
    expect(lone.prompts[0]).toMatch(/no humans, solo/);
  });
});

describe('R71: "check picture N"', () => {
  it('finds the pictures to check (NL/EN, lists, ranges, "the last one")', () => {
    expect(pictureCheckAsk('check picture 26', 26)).toEqual({ nums: [26], direct: true });
    expect(pictureCheckAsk('can you recheck pictures 24, 25 and 26?', 26)).toEqual({ nums: [24, 25, 26], direct: true });
    expect(pictureCheckAsk('check pictures 24-26 again', 26)).toEqual({ nums: [24, 25, 26], direct: true });
    expect(pictureCheckAsk('check only the last picture', 26)).toEqual({ nums: [26], direct: true });
    expect(pictureCheckAsk('controleer foto 26', 30)).toEqual({ nums: [26], direct: true });
    expect(pictureCheckAsk('kijk de laatste afbeelding na', 26)).toEqual({ nums: [26], direct: true });
    expect(pictureCheckAsk('check picture 26 and remake it if it is wrong', 26)?.direct).toBe(false);
    expect(pictureCheckAsk('make 4 pictures of Snorlax', 26)).toBeUndefined();
    expect(pictureCheckAsk('check the site', 26)).toBeUndefined();
  });

  it('the answer states only what the check returned', () => {
    expect(checkedLine(26, { ok: true, problems: [], score: 84 })).toBe('Picture 26: ✓ looks right (84% alike).');
    expect(checkedLine(26, { ok: false, problems: ['missing "fat"'], score: 55 })).toMatch(/^Picture 26: ✕ wrong \(55% alike\) — missing "fat"/);
    expect(checkedLine(26, undefined)).toMatch(/not checked/);
    expect(checkedLine(26, { problems: [], busy: true })).toMatch(/not checked — the GPU/);
  });

  it('a typed "stop" says so in the saved reason', () => {
    expect(stopReason('user', { ms: 20_000, word: 'stop' })).toBe('Stopped by you (you wrote "stop") after 20.0 s.');
    expect(stopReason('user', { ms: 20_000 })).toBe('Stopped by you (the Stop button) after 20.0 s.');
  });
});
