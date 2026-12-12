// Round 3 (v1.0.75): regression tests built from the Gengar-site chat of 2026-12-11 (R17, R18).
import { describe, expect, it } from 'vitest';
import { falseCheckClaim, pictureSummary, SiteFiles, stuckChoice, stuckDiagnosis, GPU_CHOICES } from '../src/agent/chatAgent.js';
import { autoStyle, pictureCandidates, type LoraEntry } from '../src/agent/picturePlan.js';

const CK = ['waiIllustriousSDXL_v170.safetensors', 'illustriousXL_v01.safetensors'];
// The installed LoRAs that matched the site request: neither names Gengar.
const LORAS: LoraEntry[] = [
  { name: 'View_Between_Legs_Fellatio_Dwnsty.safetensors', family: 'illustrious', triggers: ['view between legs', 'from below'] },
  { name: 'contrastslider_vp1_reverse_alpha1.0_rank4_full.safetensors', family: 'illustrious', triggers: ['high contrast'] },
];
const REQ = 'Make a small Gengar site with 6 pictures: Gengar from below, a view from the front, high contrast night scene, anime style.';

describe('R17a — fallbacks never add an unrelated LoRA', () => {
  it('no LoRA fits "Gengar": the main style has no LoRA (not the Fellatio + contrastslider pair)', () => {
    const a = autoStyle({ request: REQ, checkpoints: CK, loras: LORAS, named: 'Gengar', sfw: true });
    expect(a.style?.loras ?? []).toEqual([]);
  });
  it('no picture in the whole fallback list (after "switched model after wrong pictures") carries those LoRAs', () => {
    const c = pictureCandidates({ request: REQ, checkpoints: CK, loras: LORAS, preferred: 'waiIllustriousSDXL_v170', named: 'Gengar', given: { model: 'illustrious' } });
    expect(c.list.flatMap((s) => s.loras ?? []).map((l) => l.name)).toEqual([]);
  });
  it('a LoRA that names the subject is still used', () => {
    const loras = [...LORAS, { name: 'Gengar_Pokemon-000006.safetensors', family: 'illustrious' as const, triggers: ['gengar'] }];
    const a = autoStyle({ request: REQ, checkpoints: CK, loras, named: 'Gengar', sfw: true });
    expect(a.style?.loras?.[0].name).toMatch(/Gengar/);
    expect(a.style?.loras?.some((l) => /Fellatio/.test(l.name))).toBe(false);
  });
});

describe('R17b — the picture summary comes from the real check results', () => {
  const style = { model: 'waiIllustriousSDXL_v170' };
  it('a later check that passed pictures 10–15 wins over the job\'s "not checked (GPU busy)"', () => {
    const verdicts = new Map([
      [10, { ok: true, score: 100, problems: [] }],
      [11, { ok: true, score: 87, problems: [] }],
      [12, { ok: false, score: 56, problems: ['missing "gengar"'] }],
      [16, { busy: true, problems: [] }],
    ]);
    const made = new Map([10, 11, 12, 16].map((n) => [n, style]));
    const r = { good: [], bad: [], replaced: [], unchecked: [10, 11, 12, 16].map((n) => ({ n })), learned: [], switched: [] };
    const t = pictureSummary(r, verdicts, made, 4).list;
    expect(t).toMatch(/Picture 10 — 100%, ✓ good/);
    expect(t).toMatch(/Picture 12 — 56%, ✕ wrong/);
    expect(t).toMatch(/Picture 16 — not checked \(GPU busy\)/);
  });
  it('"all other pictures passed checks" while they were not checked is corrected', () => {
    expect(falseCheckClaim('Picture 12 was remade; all other pictures passed checks.', [10, 11, 13])).toMatch(/NOT checked/);
    expect(falseCheckClaim('The site is ready.', [10])).toBeUndefined();
    expect(falseCheckClaim('All pictures passed checks.', [])).toBeUndefined();
  });
});

describe('R17c — which picture went to which site file is kept in code', () => {
  it('keeps the map, and the latest copy to a file wins (picture 16 replaced 13 in gengar3.png)', () => {
    const f = new SiteFiles();
    f.copied('images/gengar1.png', 10);
    f.copied('images/gengar3.png', 13);
    f.copied('./images/gengar3.png', 16);
    expect(f.holds('images/gengar3.png')).toBe(16);
    expect(f.text()).toBe('images/gengar1.png = picture 10 · images/gengar3.png = picture 16');
  });
});

describe('R18 — a stuck stop says why and offers options that change something', () => {
  // The real end of the turn: picture 10 → gengar1.png twice, then 13 → gengar3.png again; picture 16 never checked.
  const tried = ['copy_chat_picture images/gengar1.png (picture 10)', 'copy_chat_picture images/gengar1.png (picture 10)', 'copy_chat_picture images/gengar3.png (picture 13)'];
  const d = stuckDiagnosis({ step: 27, tried, open: [], unchecked: [16], siteFiles: 'images/gengar1.png = picture 10 · images/gengar3.png = picture 13' });
  it('names the step, what it tried, and the cause', () => {
    expect(d.question).toMatch(/step 27/);
    expect(d.question).toMatch(/copy_chat_picture images\/gengar1\.png \(picture 10\) ×2/);
    expect(d.plan.cause).toMatch(/already done/);
    expect(d.plan.cause).toMatch(/picture 16 could not be checked \(GPU busy\)/);
  });
  it('2–3 concrete options, none of them a plain "Keep going"', () => {
    const labels = d.plan.options.map((o) => o.label);
    expect(labels.length).toBeGreaterThanOrEqual(2);
    expect(labels.length).toBeLessThanOrEqual(3);
    expect(labels).not.toContain('Keep going');
    expect(labels[0]).toMatch(/site pictures as they are/);
    expect(labels).toContain(GPU_CHOICES[1]);
  });
  it('the picked option (or ▶ Continue → the first) is what the next turn does', () => {
    expect(stuckChoice(d.plan, 'Use the site pictures as they are and test the site', false)?.do).toMatch(/Do NOT copy pictures again/);
    expect(stuckChoice(d.plan, '▶ Continue', true)).toBe(d.plan.options[0]);
    expect(stuckChoice(d.plan, 'make it blue', false)).toBeUndefined();
  });
  it('every step failing names the last error', () => {
    const e = stuckDiagnosis({ step: 5, tried: ['test_site failed: 404 images/gengar4.png', 'test_site failed: 404 images/gengar4.png'], open: ['Test the site'], unchecked: [] });
    expect(e.plan.cause).toMatch(/test_site failed: 404/);
  });
});
