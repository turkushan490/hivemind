// R75: "shows Snorlax, not Side; missing realistic" — a capitalized common word became the character, the wrong
// references' style became a required tag, a liked anime model beat "realistic", another subject leaked from memory,
// and a failed test picture ended in an error instead of a question.
import { describe, expect, it } from 'vitest';
import { ANYWAY_CHOICE, ANYWAY_RX, pictureSummary, summaryButtons } from '../src/agent/chatAgent.js';
import { loraSubject, namedSubject, pictureCandidates, runPictureJob, type JobPicture } from '../src/agent/picturePlan.js';
import { askedLook, bestPref, parsePrefs, prefLine, prefsForMessage } from '../src/agent/picturePrefs.js';
import { characterTags, judgeLocal } from '../src/agent/pictureVerdict.js';

describe('R75 — the subject is a name, never a common word', () => {
  it('"Side view…" never makes "Side" the character', () => {
    expect(namedSubject('Side view of snorlax, realistic')).toBeUndefined();
    expect(namedSubject('Side view of Snorlax, realistic')).toBe('Snorlax');
    expect(namedSubject('Full Body shot of Pikachu')).toBe('Pikachu');
    expect(namedSubject('Close up. Realistic Gengar in a forest')).toBe('Gengar');
    expect(namedSubject('Zijkant van Snorlax, realistisch')).toBe('Snorlax');
    expect(namedSubject('Front view, left side, top')).toBeUndefined();
  });

  it('keeps the names it found before', () => {
    expect(namedSubject('make 4 pictures of Snorlax eating')).toBe('Snorlax');
    expect(namedSubject('Make me a picture of Hatsune Miku singing')).toBe('Hatsune Miku');
    expect(namedSubject('Snorlax eating a cake')).toBe('Snorlax');
    expect(namedSubject('NSFW Snorlax sleeping')).toBe('Snorlax');
    expect(namedSubject('make a cat picture')).toBeUndefined();
  });

  it('a lower-case name an installed LoRA has counts; generic LoRA words do not', () => {
    const loras = ['detail_slider.safetensors', 'char/Snorlax__-_Pokemon_Illustrious.safetensors'];
    expect(loraSubject('side view of snorlax, realistic', loras)).toBe('Snorlax');
    expect(loraSubject('a pokemon in illustrious style', loras)).toBeUndefined();
    expect(loraSubject('a cat on a chair', loras)).toBeUndefined();
  });

  it('the check of a Snorlax picture asked as "Side view of snorlax" never says "shows Snorlax, not Side"', () => {
    const v = judgeLocal({ caption: 'Digital illustration of the Pokémon character Snorlax sitting', clipText: 0.3 }, { subject: 'Side view of snorlax, realistic' });
    expect(v.problems.join(' ')).not.toMatch(/not Side/);
    expect(v.ok).not.toBe(false);
  });

  it('the references\' drawing style is never required ("missing realistic")', () => {
    const common = [
      { tag: 'realistic', share: 1, score: 0.9 },
      { tag: 'photorealistic', share: 0.8, score: 0.8 },
      { tag: 'blue_skin', share: 0.9, score: 0.9 },
    ];
    expect(characterTags(common).map((t) => t.tag)).toEqual(['blue_skin']);
    const v = judgeLocal({ tags: { blue_skin: 0.9 }, clipRefs: [0.8, 0.8, 0.8] }, { common });
    expect(v.problems.join(' ')).not.toMatch(/realistic/);
  });
});

describe('R75 — "realistic" beats a liked anime model', () => {
  const checkpoints = ['realgood/waiIllustriousSDXL_v170.safetensors', 'irl/realisticIllustrious_v2.safetensors'];
  const prefs = parsePrefs(
    [
      prefLine({ kind: 'liked', model: 'realgood/waiIllustriousSDXL_v170.safetensors', loras: [], style: 'anime', for: 'Snorlax', date: '2026-12-12' }),
      prefLine({ kind: 'picked', model: 'irl/realisticIllustrious_v2.safetensors', loras: [], style: 'realistic', for: 'pictures', date: '2026-12-10' }),
    ].join('\n'),
  );

  it('askedLook reads the user\'s own words (EN/NL)', () => {
    expect(askedLook('side view of snorlax, realistic')).toBe('realistic');
    expect(askedLook('maak een realistisch plaatje')).toBe('realistic');
    expect(askedLook('an anime girl')).toBe('anime');
    expect(askedLook('a cat')).toBeUndefined();
  });

  it('bestPref skips a liked model of another look', () => {
    expect(bestPref(prefs, { subject: 'Snorlax', installed: checkpoints })?.model).toMatch(/waiIllustrious/);
    expect(bestPref(prefs, { subject: 'Snorlax', installed: checkpoints, style: 'realistic' })?.model).toMatch(/realisticIllustrious/);
    expect(bestPref(prefs.slice(0, 1), { subject: 'Snorlax', installed: checkpoints, style: 'realistic' })).toBeUndefined();
  });

  it('a subject LoRA asked "realistic" stays on the realistic checkpoint of its family, not the anime preferred one', () => {
    const loras = [{ name: 'char/Snorlax__-_Pokemon_Illustrious.safetensors', family: 'illustrious' as const, triggers: ['snorlax'] }];
    const c = pictureCandidates({ request: 'side view of snorlax, realistic', asks: 'side view of snorlax, realistic', checkpoints, loras, preferred: 'waiIllustriousSDXL_v170', named: 'Snorlax', sfw: true });
    expect(c.list[0].model).toMatch(/realisticIllustrious/);
    expect(c.list[0].loras?.[0]?.name).toMatch(/Snorlax/);
    const anime = pictureCandidates({ request: 'side view of snorlax', asks: 'side view of snorlax', checkpoints, loras, preferred: 'waiIllustriousSDXL_v170', named: 'Snorlax', sfw: true });
    expect(anime.list[0].model).toMatch(/waiIllustrious/);
  });
});

describe('R75 — a remembered subject never enters a new picture', () => {
  const text = [
    prefLine({ kind: 'liked', model: 'waiIllustriousSDXL_v170', loras: ['char/Snorlax__-_Pokemon_Illustrious.safetensors', 'detail_slider'], style: 'anime', for: 'Snorlax', settings: '832x1216, 28 steps, cfg 6', prompt: 'snorlax, sleeping, forest', date: '2026-12-12' }),
    prefLine({ kind: 'picked', model: 'epiCRealismXL', loras: [], style: 'realistic', for: 'pictures', date: '2026-12-11' }),
    'Some free note',
  ].join('\n');

  it('another subject\'s name, prompt and LoRA are dropped; the model and settings stay', () => {
    const out = prefsForMessage(text, 'a realistic woman on a beach');
    expect(out).not.toMatch(/snorlax/i);
    expect(out).toMatch(/model=waiIllustriousSDXL_v170/);
    expect(out).toMatch(/loras=detail_slider/);
    expect(out).toMatch(/settings=832x1216/);
    expect(out).toMatch(/for=another subject/);
    expect(out).toMatch(/model=epiCRealismXL/);
    expect(out).toMatch(/Some free note/);
  });

  it('kept whole when this message names the subject', () => {
    expect(prefsForMessage(text, 'side view of snorlax')).toBe(text);
  });
});

describe('R75 — a failed test picture asks, it is no error', () => {
  const r = { good: [], bad: [{ pic: { n: 1 }, problems: ['does not look like the references'] }, { pic: { n: 2 }, problems: ['broken anatomy'] }], replaced: [{ n: 1 }], unchecked: [], learned: [], switched: [], testFailed: true };
  const verdicts = new Map([
    [1, { ok: false, problems: ['does not look like the references'], score: 40 }],
    [2, { ok: false, problems: ['broken anatomy'], score: 55 }],
  ]);

  it('the summary says the rest was not made and asks with "Make them anyway"', () => {
    const sum = pictureSummary(r, verdicts, new Map(), 4);
    expect(sum.text).toMatch(/test picture failed every try/);
    expect(sum.text).toMatch(/other 3 were not made/);
    expect(sum.ask).toMatch(/anyway/);
    expect(sum.testFailed).toBe(true);
    const buttons = summaryButtons(sum, 'Try another model or LoRA');
    expect(buttons).toEqual(['Try another model or LoRA', ANYWAY_CHOICE, 'Keep picture 2 (55%)', 'Stop here']);
    expect(summaryButtons({ best: sum.best }, 'Try another model or LoRA')).not.toContain(ANYWAY_CHOICE);
  });

  it('"Make them anyway" (EN/NL) is understood', () => {
    expect(ANYWAY_RX.test(ANYWAY_CHOICE)).toBe(true);
    expect(ANYWAY_RX.test('maak ze toch')).toBe(true);
    expect(ANYWAY_RX.test('make them look happier')).toBe(false);
  });

  it('skipTest makes every picture without the test-picture gate (each still checked)', async () => {
    let n = 0;
    const checked: number[] = [];
    const ctl = new AbortController();
    const res = await runPictureJob(
      { prompts: ['a', 'b', 'c'], skipTest: true },
      {
        render: async (prompt): Promise<JobPicture> => ({ n: ++n, path: `/p/${n}.png`, prompt }),
        check: async (p) => {
          checked.push(p.n);
          return { ok: true, problems: [] };
        },
        note: () => {},
        signal: ctl.signal,
      },
    );
    expect(res.testFailed).toBeFalsy();
    expect(res.good.length).toBe(3);
    expect(checked.length).toBe(3);
  });
});
