// Round 4 (v1.0.78): regression tests from the Gengar-site run of 2026-12-11 (R22–R25).
import { describe, expect, it } from 'vitest';
import { autoStyle, matchLoras, pictureCandidates, runPictureJob, type JobPicture, type LoraEntry } from '../src/agent/picturePlan.js';
import { judgeLocal, verdictLine } from '../src/agent/pictureVerdict.js';
import { repeatsAtEnd, toolCallRunaway, TOOL_ARG_MAX_CHARS, TOOL_CALL_MAX_MS } from '../src/agent/runaway.js';

const CK = ['waiIllustriousSDXL_v170.safetensors'];
const GENGAR: LoraEntry = { name: 'Gengar_Pokemon-000006.safetensors', family: 'illustrious', triggers: ['gengar'] };
// The LoRA the Gengar site got on every picture: a generic slider, nothing to do with the subject.
const CONTRAST: LoraEntry = { name: 'contrastslider_vp1_reverse_alpha1.0_rank4_full.safetensors', family: 'illustrious', triggers: ['high contrast'] };
const REQ = 'Make a small Gengar site with 6 pictures: Gengar from below, a reverse view, high contrast night scene, anime style.';

describe('R23 — a generic slider LoRA is never added to the first pick', () => {
  it('the Gengar LoRA alone draws the Gengar pictures, the slider is not added', () => {
    const a = autoStyle({ request: REQ, checkpoints: CK, loras: [GENGAR, CONTRAST], named: 'Gengar', sfw: true });
    expect(a.style?.loras?.map((l) => l.name)).toEqual([GENGAR.name]);
  });
  it('no candidate in the whole list carries the slider', () => {
    const c = pictureCandidates({ request: REQ, checkpoints: CK, loras: [GENGAR, CONTRAST], preferred: 'waiIllustriousSDXL_v170', named: 'Gengar' });
    expect(c.list.flatMap((s) => s.loras ?? []).map((l) => l.name)).not.toContain(CONTRAST.name);
  });
  it('technical words of a LoRA file name ("reverse", "vp1", "rank4", "full") are not a subject match', () => {
    expect(matchLoras('a reverse view, full body, rank 4, vp1', [CONTRAST])).toEqual([]);
  });
});

describe('R22 — a runaway tool call is stopped, and the user is told why', () => {
  it('a tool call streaming for more than 2 minutes without finishing is stopped', () => {
    expect(toolCallRunaway('{"path":"a.html"', TOOL_CALL_MAX_MS + 1)).toMatch(/without finishing/);
    expect(toolCallRunaway('{"path":"a.html"', TOOL_CALL_MAX_MS - 1000)).toBeUndefined();
  });
  it('a tool call that grows past the size cap is stopped (real code is not a loop)', () => {
    const code = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}: value ${i * 7} = compute(${i});\n`).join('');
    expect(toolCallRunaway(code(2000), 1000)).toMatch(/KB/);
    expect(code(2000).length).toBeGreaterThan(TOOL_ARG_MAX_CHARS);
    expect(toolCallRunaway(code(60), 1000)).toBeUndefined();
  });
  it('the same unit repeated at the end is caught early, long before the size cap', () => {
    const looping = `<main>\n${'<div class="row">x</div>\n'.repeat(40)}`;
    expect(repeatsAtEnd(looping)).toBeDefined();
    expect(toolCallRunaway(looping, 1000)).toMatch(/repeating/);
    const code = Array.from({ length: 150 }, (_, i) => `const v${i} = compute(${i});`).join('\n');
    expect(repeatsAtEnd(code)).toBeUndefined();
  });
});

describe('R24 — a score without reference pictures is never a pass', () => {
  it('text-only similarity (no references, no reference tags) is not ok, not 100%', () => {
    const v = judgeLocal({ clipText: 0.4, caption: 'Gengar' }, {});
    expect(v.ok).toBeUndefined();
    expect(v.doubt).toBe(true);
    expect(v.problems).toContain('no reference pictures to compare with');
    const line = verdictLine(1, v);
    expect(line).not.toMatch(/\d+%/);
    expect(line).not.toMatch(/alike|passed|matches/);
    expect(line).toMatch(/no reference pictures/);
  });
  it('with references the score still decides (a real pass stays a pass)', () => {
    expect(judgeLocal({ clipRefs: [0.86, 0.84, 0.8], clipText: 0.31, tags: {} }, {}).ok).toBe(true);
  });
});

describe('R25 — the rest of a batch is queued in ComfyUI at once and checked as one batch', () => {
  const STYLE = { model: 'waiIllustriousSDXL_v170.safetensors' };
  it('one render per picture is not used for the rest: one renderMany call, then one checkAll', async () => {
    const singles: string[] = [];
    const batches: string[][] = [];
    const checked: number[][] = [];
    const r = await runPictureJob(
      { prompts: ['a', 'b', 'c', 'd'], style: STYLE },
      {
        render: async (p): Promise<JobPicture> => {
          singles.push(p);
          return { n: singles.length, path: `p${singles.length}.png`, prompt: p };
        },
        renderMany: async (ps): Promise<JobPicture[]> => {
          batches.push(ps);
          return ps.map((p, i) => ({ n: 10 + i, path: `m${i}.png`, prompt: p }));
        },
        check: async () => ({ ok: true, problems: [] }),
        checkAll: async (pics) => {
          checked.push(pics.map((p) => p.n));
          return pics.map(() => ({ ok: true, problems: [] }));
        },
        together: async () => false,
        note: () => {},
        signal: new AbortController().signal,
      },
    );
    expect(singles).toEqual(['a']);
    expect(batches).toEqual([['b', 'c', 'd']]);
    expect(checked).toEqual([[10, 11, 12]]);
    expect(r.good).toHaveLength(4);
  });
});
