// R210: the user's own pictures for a 3D model are measured before anything is built (not only described in words): the
// outline per slice of the height and the main colours there. Every picture they sent counts, each for the side it shows,
// and a fault the viewer names is looked at a second time before the model is changed for it.
import { runBlender } from '../services/blender.js';
import { cutOut, OUTLINE_SIDES, type OutlineSide } from '../services/outline3d.js';

export interface Pic3d {
  data: Buffer;
  ext: string;
}
export type PicSide = OutlineSide | 'angle';

export const MAX_PICS_3D = 4;

/** The second look at faults somebody named, without a picture of the user next to it. */
export const AGAIN_QUESTION = (faults: readonly string[]) =>
  `These pictures show one 3D model from different sides. Somebody named these faults:\n${faults.map((f, i) => `${i + 1}. ${f}`).join('\n')}\nLook again at each one. Write one line per number: "true" when the fault is really there, "false" when it is not. Example: "1: false". Nothing else.`;

export const SIDE_QUESTION = (n: number) =>
  `There ${n === 1 ? 'is 1 picture' : `are ${n} pictures`} of one object or figure. From which side does each picture show it? front = straight from the front, back = straight from behind, faces-left = a side view with its nose or front pointing to the LEFT edge of the picture, faces-right = a side view with it pointing to the RIGHT edge, angle = turned (you see the front and a side at once), from above, or you are not sure. Write ${n} line${n === 1 ? '' : 's'}, only the number and one word, e.g. "1: front".`;

/**
 * The viewer's lines as sides. The camera on the figure's -x side ("left" in the outline code) sees the front at the
 * picture's RIGHT edge, so faces-right is "left" and faces-left is "right". Not said clearly: angle (never measured, so no made-up numbers).
 */
export function sidesFrom(said: string, n: number): PicSide[] {
  const out: PicSide[] = Array.from({ length: n }, () => 'angle');
  const SIDE: Record<string, PicSide> = { front: 'front', back: 'back', angle: 'angle', 'faces-left': 'right', 'faces-right': 'left' };
  for (const m of said.replace(/\*/g, '').matchAll(/^\W*(?:picture\s*)?(\d+)\s*[:.)-]\s*\W*(front|back|faces[- ](?:left|right)|angle)\b/gim)) {
    const i = Number(m[1]) - 1;
    if (i >= 0 && i < n) out[i] = SIDE[m[2].toLowerCase().replace(' ', '-')];
  }
  return out;
}

const hex = (c: readonly number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** The one or two main colours of some pixels (grouped roughly, then the average of the group). */
export function mainColours(rgb: readonly (readonly number[])[], most = 2): string[] {
  const groups = new Map<string, { n: number; sum: number[] }>();
  for (const c of rgb) {
    const key = c.map((v) => Math.round(v / 48)).join();
    const g = groups.get(key) ?? { n: 0, sum: [0, 0, 0] };
    g.n++;
    for (let i = 0; i < 3; i++) g.sum[i] += c[i];
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.n - a.n)
    .filter((g, i) => i === 0 || g.n >= rgb.length * 0.18)
    .slice(0, most)
    .map((g) => hex(g.sum.map((v) => v / g.n)));
}

export interface Slice3d {
  from: number;
  to: number;
  /** Fractions of the height, 0 = the middle of the subject's ground box. */
  left: number;
  right: number;
  /** Separate pieces next to each other (two legs, arms beside a body). */
  pieces: number;
  colours: string[];
}

/** The subject's outline in slices from the ground up; undefined when the background is not plain enough to cut it out. */
export function slicesOf(rgba: Uint8Array, w: number, h: number, bands = 10): { ratio: number; slices: Slice3d[] } | undefined {
  const m = cutOut(rgba, w, h);
  const filled = m.bits.reduce((s, b) => s + b, 0) / Math.max(1, m.bits.length);
  if (filled < 0.03 || filled > 0.85) return undefined;
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let i = 0; i < m.bits.length; i++)
    if (m.bits[i]) {
      const x = i % w, y = Math.floor(i / w);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  const H = y1 - y0 + 1;
  if (H < bands * 2) return undefined;
  const mid = (x0 + x1 + 1) / 2;
  const slices: Slice3d[] = [];
  for (let k = 0; k < bands; k++) {
    const top = Math.round(y1 + 1 - (H * (k + 1)) / bands);
    const bottom = Math.round(y1 + 1 - (H * k) / bands);
    const ls: number[] = [], rs: number[] = [], ps: number[] = [];
    const px: number[][] = [];
    for (let y = top; y < bottom; y++) {
      let l = -1, r = -1, runs = 0, run = 0;
      for (let x = x0; x <= x1 + 1; x++) {
        const on = x <= x1 && m.bits[y * w + x];
        if (on) {
          if (l < 0) l = x;
          r = x;
          run++;
          const i = (y * w + x) * 4;
          px.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
        } else {
          if (run > H * 0.02) runs++;
          run = 0;
        }
      }
      if (l >= 0) ls.push(l), rs.push(r + 1), ps.push(runs);
    }
    if (!ls.length) continue;
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    slices.push({ from: k / bands, to: (k + 1) / bands, left: (med(ls) - mid) / H, right: (med(rs) - mid) / H, pieces: Math.max(1, med(ps)), colours: mainColours(px) });
  }
  return { ratio: (x1 - x0 + 1) / H, slices };
}

/** The measured slices as lines for the model. */
export function slicesText(side: string, r: { ratio: number; slices: Slice3d[] }): string {
  const f = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2);
  const depth = side === 'left' || side === 'right';
  return `Seen from the ${side}: whole ${depth ? 'depth' : 'width'} ${r.ratio.toFixed(2)} x the height.\n${r.slices
    .map((s) => `${Math.round(s.from * 100)}-${Math.round(s.to * 100)}%: ${(s.right - s.left).toFixed(2)} ${depth ? 'deep' : 'wide'}, edges ${f(s.left)} to ${f(s.right)}${s.pieces > 1 ? `, ${s.pieces} separate pieces` : ''}, colours ${s.colours.join(' and ')}`)
    .join('\n')}`;
}

/** Measures the pictures that show a straight side ('' when there is nothing to measure). Blender only decodes them. */
export async function measurePictures(refs: readonly { side: OutlineSide; data: Buffer; ext: string }[], signal?: AbortSignal): Promise<string> {
  if (!refs.length) return '';
  const r = await runBlender({ script: 'box("measure", (1, 1, 1))', formats: ['stl'], preview: false, refs, ...(signal && { signal }) });
  if (!r.ok) return '';
  const parts = (r.refPixels ?? []).flatMap((p) => {
    const s = (OUTLINE_SIDES as readonly string[]).includes(p.side) ? slicesOf(p.rgba, p.w, p.h) : undefined;
    return s ? [slicesText(p.side, s)] : [];
  });
  return parts.length
    ? `\nMEASURED BY CODE in the user's pictures (exact; from the ground up, 1 = the whole height; the edges include arms, tail and anything that sticks out). Take proportions and colours from here, not from a guess. Multiply by the height for mm:\n${parts.join('\n')}`
    : '';
}

/** The second look: one closed question per fault. */
export const CONFIRM_QUESTION = (faults: readonly string[], modelPics: number) =>
  `The first ${modelPics === 1 ? 'picture is' : `${modelPics} pictures are`} a 3D model, the last picture is what it must look like. Somebody named these faults of the model:\n${faults.map((f, i) => `${i + 1}. ${f}`).join('\n')}\nLook again at each one. Write one line per number: "true" when the fault is really there, "false" when the model already has it or the last picture does not show it. Example: "1: false". Nothing else.`;

/** Leaves out the faults the second look calls false (nothing clear said about one: it stays). */
export function confirmed(faults: readonly string[], said: string): string[] {
  const no = new Set([...said.replace(/\*/g, '').matchAll(/^\W*(\d+)\s*[:.)-]\s*\W*false\b/gim)].map((m) => Number(m[1]) - 1));
  return faults.filter((_, i) => !no.has(i));
}
