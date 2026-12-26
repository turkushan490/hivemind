// R196: measuring a 3D model against the user's pictures, not only looking. Blender draws the model's outline from one
// side (a mask in mm, see hm_blender.py render_sides); the user's picture of that side is cut out here (plain
// background: the colour at the border, by colour distance), scaled to the model's height, and both are compared:
// the overlap (IoU) plus WHERE they differ, in words the AI can act on ("at 60-75% of the height the model is 12 mm too
// narrow on the picture's left (-x)"). Pure code: no dependency, no files.

export type OutlineSide = 'front' | 'back' | 'left' | 'right';
export const OUTLINE_SIDES: readonly OutlineSide[] = ['front', 'back', 'left', 'right'];

/** A yes/no grid, top row first. mm: millimetres per cell (only the model's mask has it). */
export interface Mask {
  w: number;
  h: number;
  bits: Uint8Array;
  mm?: number;
}

/** What the picture's left and right edge are on the model, seen from that side (the camera stands on that side). */
const EDGES: Record<OutlineSide, [string, string]> = {
  front: ["the picture's left (-x)", "the picture's right (+x)"],
  back: ["the picture's left (+x)", "the picture's right (-x)"],
  left: ['the back (+y)', 'the front (-y)'],
  right: ['the front (-y)', 'the back (+y)'],
};

/** hm_blender.py's mask: rows of bits in hex (numpy packbits, the first bit is the leftmost cell). */
export function maskFromHex(m: { w: number; h: number; mm?: number; rows: readonly string[] }): Mask {
  const w = Math.max(0, Math.min(4096, Math.floor(m.w)));
  const h = Math.max(0, Math.min(4096, Math.floor(m.h), m.rows.length));
  const bits = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = String(m.rows[y] ?? '');
    for (let x = 0; x < w; x++) {
      const byte = parseInt(row.slice((x >> 3) * 2, (x >> 3) * 2 + 2), 16) || 0;
      bits[y * w + x] = (byte >> (7 - (x & 7))) & 1;
    }
  }
  return { w, h, bits, ...(m.mm && Number.isFinite(m.mm) && m.mm > 0 && { mm: m.mm }) };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/**
 * The subject of a picture with a plain background: a transparent border means the picture is already cut out;
 * otherwise everything clearly different from the border's colour, the largest piece only, its holes filled.
 */
export function cutOut(rgba: Uint8Array, w: number, h: number): Mask {
  const bits = new Uint8Array(w * h);
  if (w < 3 || h < 3 || rgba.length < w * h * 4) return { w, h, bits };
  const border: number[] = [];
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
  for (let y = 1; y < h - 1; y++) border.push(y * w, y * w + w - 1);
  const clear = border.filter((i) => rgba[i * 4 + 3] < 128).length;
  if (clear > border.length / 2) {
    for (let i = 0; i < w * h; i++) bits[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;
  } else {
    const bg = [0, 1, 2].map((c) => median(border.map((i) => rgba[i * 4 + c])));
    const dist = (i: number) => Math.hypot(rgba[i * 4] - bg[0], rgba[i * 4 + 1] - bg[1], rgba[i * 4 + 2] - bg[2]);
    const bd = border.map(dist).sort((a, b) => a - b);
    const limit = Math.max(30, bd[Math.floor(bd.length * 0.9)] * 1.5 + 10);
    for (let i = 0; i < w * h; i++) bits[i] = dist(i) > limit ? 1 : 0;
  }
  return { w, h, bits: fillHoles(largest(bits, w, h), w, h) };
}

/** The pieces of 1s (4-neighbours): only the largest stays (a speck of dust is no part of the subject). */
function largest(bits: Uint8Array, w: number, h: number): Uint8Array {
  const label = new Int32Array(w * h);
  let best = 0;
  let bestSize = 0;
  let next = 0;
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!bits[s] || label[s]) continue;
    next++;
    let size = 0;
    label[s] = next;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop()!;
      size++;
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < w * h && bits[j] && !label[j]) {
          label[j] = next;
          stack.push(j);
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      best = next;
    }
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = label[i] === best && best ? 1 : 0;
  return out;
}

/** Background that does not reach the border is a hole in the subject (an eye the colour of the wall): filled. */
function fillHoles(bits: Uint8Array, w: number, h: number): Uint8Array {
  const outside = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!bits[i] && !outside[i]) {
      outside[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = outside[i] ? 0 : 1;
  return out;
}

/** The mask cut to its subject (empty: undefined). */
function crop(m: Mask): Mask | undefined {
  let x0 = m.w;
  let x1 = -1;
  let y0 = m.h;
  let y1 = -1;
  for (let y = 0; y < m.h; y++)
    for (let x = 0; x < m.w; x++)
      if (m.bits[y * m.w + x]) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
  if (x1 < 0) return undefined;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const bits = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bits[y * w + x] = m.bits[(y + y0) * m.w + x + x0];
  return { w, h, bits, ...(m.mm && { mm: m.mm }) };
}

/** Nearest-cell scaling to h rows, keeping the shape's proportions. */
function scaleTo(m: Mask, h: number): Mask {
  const k = h / m.h;
  const w = Math.max(1, Math.round(m.w * k));
  const bits = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bits[y * w + x] = m.bits[Math.min(m.h - 1, Math.floor(y / k)) * m.w + Math.min(m.w - 1, Math.floor(x / k))];
  return { w, h, bits };
}

const centreX = (m: Mask) => {
  let s = 0;
  let n = 0;
  for (let i = 0; i < m.bits.length; i++)
    if (m.bits[i]) {
      s += i % m.w;
      n++;
    }
  return n ? s / n : m.w / 2;
};

export interface OutlineResult {
  side: OutlineSide;
  /** Overlap of the two outlines, 0 to 1 (1 = the same). */
  iou: number;
  /** Where they differ, the biggest first, in words with mm. */
  lines: string[];
}

/**
 * The model's outline (with mm per cell) against the picture's subject of the same side. The picture is scaled to the
 * model's height and both stand on the same ground, centred on their middle; so a wrong height never shows here
 * (code checks the asked sizes), only wrong proportions and shapes.
 */
export function compareOutline(model: Mask, picture: Mask, side: OutlineSide, bands = 8): OutlineResult | undefined {
  const a = crop(model);
  const b0 = crop(picture);
  if (!a || !b0 || a.h < 8 || b0.h < 8) return undefined;
  const mm = model.mm ?? 1;
  const b = scaleTo(b0, a.h);
  const h = a.h;
  // Both on one canvas: the same ground (the bottom row) and the same middle.
  const ca = centreX(a);
  const cb = centreX(b);
  const left = Math.ceil(Math.max(ca, cb)) + 1;
  const W = left + Math.ceil(Math.max(a.w - ca, b.w - cb)) + 1;
  const oa = Math.round(left - ca);
  const ob = Math.round(left - cb);
  const at = (m: Mask, o: number, x: number, y: number) => (x - o >= 0 && x - o < m.w ? m.bits[y * m.w + x - o] : 0);
  let both = 0;
  let any = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < W; x++) {
      const p = at(a, oa, x, y);
      const q = at(b, ob, x, y);
      both += p & q;
      any += p | q;
    }
  const iou = any ? both / any : 0;
  const limit = Math.max(2, h * mm * 0.03);
  const [L, R] = EDGES[side];
  const found: { mm: number; text: string }[] = [];
  const edges = (m: Mask, o: number, y: number) => {
    let l = -1;
    let r = -1;
    for (let x = 0; x < m.w; x++)
      if (m.bits[y * m.w + x]) {
        if (l < 0) l = x;
        r = x;
      }
    return l < 0 ? undefined : [l + o, r + o + 1];
  };
  for (let k = 0; k < bands; k++) {
    // Bands count from the ground up: row h-1 is the ground.
    const yTop = Math.round(h - (h * (k + 1)) / bands);
    const yBot = Math.round(h - (h * k) / bands);
    const where = `at ${Math.round((k * 100) / bands)}-${Math.round(((k + 1) * 100) / bands)}% of the height`;
    let dl = 0;
    let dr = 0;
    let n = 0;
    let onlyPic = 0;
    let onlyModel = 0;
    for (let y = yTop; y < yBot; y++) {
      const ea = edges(a, oa, y);
      const eb = edges(b, ob, y);
      if (ea && eb) {
        dl += ea[0] - eb[0];
        dr += eb[1] - ea[1];
        n++;
      } else if (eb) onlyPic++;
      else if (ea) onlyModel++;
    }
    const rows = yBot - yTop;
    if (onlyPic > rows / 2) {
      found.push({ mm: onlyPic * mm, text: `${where} the picture has shape and the model has nothing: about ${Math.round(onlyPic * mm)} mm of height is missing there` });
      continue;
    }
    if (onlyModel > rows / 2) {
      found.push({ mm: onlyModel * mm, text: `${where} the model has shape and the picture has nothing: about ${Math.round(onlyModel * mm)} mm too much there` });
      continue;
    }
    if (!n) continue;
    // + = the model is narrower than the picture on that edge, - = it sticks out further.
    const l = (dl / n) * mm;
    const r = (dr / n) * mm;
    const say = (v: number, edge: string) => (v > 0 ? `${Math.round(v)} mm too narrow on ${edge}` : `${Math.round(-v)} mm too wide on ${edge}`);
    if (Math.abs(l) >= limit && Math.abs(r) >= limit && Math.sign(l) !== Math.sign(r) && Math.abs(Math.abs(l) - Math.abs(r)) < Math.max(Math.abs(l), Math.abs(r)) * 0.5) {
      // One edge in, the other out by about as much: the whole part is shifted.
      const by = (Math.abs(l) + Math.abs(r)) / 2;
      found.push({ mm: by, text: `${where} the model sits ${Math.round(by)} mm too far towards ${l > 0 ? R : L}` });
    } else if (Math.abs(l) >= limit && Math.abs(r) >= limit && Math.sign(l) === Math.sign(r)) {
      found.push({ mm: Math.abs(l + r), text: `${where} the model is ${Math.round(Math.abs(l + r))} mm too ${l > 0 ? 'narrow' : 'wide'} (${say(l, L)}, ${say(r, R)})` });
    } else {
      if (Math.abs(l) >= limit) found.push({ mm: Math.abs(l), text: `${where} the model is ${say(l, L)}` });
      if (Math.abs(r) >= limit) found.push({ mm: Math.abs(r), text: `${where} the model is ${say(r, R)}` });
    }
  }
  // The whole shape: as wide as the picture for its height? Then bands that only say the same again are left out.
  const ratio = a.w / Math.max(1, b.w);
  const whole = Math.abs(ratio - 1) > 0.12 ? Math.abs(a.w - b.w) * mm : 0;
  const lines = found
    .filter((f) => !whole || Math.abs(f.mm - whole) > whole * 0.3)
    .sort((x, y) => y.mm - x.mm)
    .slice(0, 5)
    .map((f) => f.text);
  if (whole) lines.unshift(`seen from the ${side}, the whole model is ${Math.round(Math.abs(ratio - 1) * 100)}% too ${ratio > 1 ? 'wide' : 'narrow'} for its height (model ${Math.round(a.w * mm)} mm wide, the picture ${Math.round(b.w * mm)} mm at the same height)`);
  return { side, iou: Math.round(iou * 1000) / 1000, lines: lines.slice(0, 5) };
}

/** The measured outlines in short lines for the tool result. */
export function outlineReport(results: readonly OutlineResult[]): string[] {
  if (!results.length) return [];
  const mean = results.reduce((s, r) => s + r.iou, 0) / results.length;
  return [
    `MEASURED against the user's picture${results.length > 1 ? 's' : ''} (outline overlap, IoU: 1 = the same; the picture is scaled to the model's height, so this is about proportions and shape, not size): ${results.map((r) => `${r.side} ${r.iou.toFixed(2)}`).join(', ')}${results.length > 1 ? ` (mean ${mean.toFixed(2)})` : ''}.`,
    ...results.map((r) => (r.lines.length ? `${r.side}: ${r.lines.join('; ')}.` : `${r.side}: no difference bigger than 3% of the height.`)),
  ];
}

/** The model's width and depth per slice of its height (from hm_blender.py), in one line. */
export function profileLine(profile: readonly { from: number; to: number; x: readonly number[]; y: readonly number[] }[] | undefined): string {
  if (!profile?.length) return '';
  const r = (v: number) => Math.round(v);
  return `Width x depth per slice of the height, from the ground up (mm): ${profile.map((p) => `${r(p.from * 100)}-${r(p.to * 100)}%: ${r(p.x[1] - p.x[0])} x ${r(p.y[1] - p.y[0])}`).join('; ')}.`;
}
