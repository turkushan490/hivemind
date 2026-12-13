// R91 — the vision benchmark's pictures: drawn in code (no files, no installs) so the right answer is known exactly.
// Four kinds of case: count the objects, read the text, name the subject, say what is NOT there.
import { deflateSync } from 'node:zlib';
import type { BenchCase } from './modelBench.js';

type Difficulty = 'easy' | 'normal' | 'hard';
type RGB = [number, number, number];

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

/** A tiny RGB canvas that saves as PNG. */
export class Canvas {
  readonly px: Buffer;
  constructor(
    readonly w: number,
    readonly h: number,
    bg: RGB = [255, 255, 255],
  ) {
    this.px = Buffer.alloc(w * h * 3);
    for (let i = 0; i < w * h; i++) this.px.set(bg, i * 3);
  }
  dot(x: number, y: number, c: RGB) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    this.px.set(c, (Math.floor(y) * this.w + Math.floor(x)) * 3);
  }
  rect(x: number, y: number, w: number, h: number, c: RGB) {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.dot(i, j, c);
  }
  circle(cx: number, cy: number, r: number, c: RGB) {
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r) this.dot(cx + i, cy + j, c);
  }
  /** A triangle pointing up, its base `s` wide. */
  triangle(cx: number, cy: number, s: number, c: RGB) {
    const h = Math.round(s * 0.87);
    for (let j = 0; j < h; j++) {
      const half = (s / 2) * (j / h);
      for (let i = -half; i <= half; i++) this.dot(cx + i, cy - h / 2 + j, c);
    }
  }
  text(s: string, x: number, y: number, scale: number, c: RGB) {
    let cx = x;
    for (const ch of s.toUpperCase()) {
      const g = FONT[ch] ?? FONT[' '];
      g.forEach((row, j) => [...row].forEach((b, i) => b === '1' && this.rect(cx + i * scale, y + j * scale, scale, scale, c)));
      cx += 6 * scale;
    }
  }
  png(): Buffer {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) this.px.copy(raw, y * (this.w * 3 + 1) + 1, y * this.w * 3, (y + 1) * this.w * 3);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  }
}

// 5x7 letters, only the ones the cases use.
const FONT: Record<string, string[]> = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

const RED: RGB = [220, 30, 30];
const BLUE: RGB = [30, 70, 220];
const GREEN: RGB = [30, 170, 60];
const YELLOW: RGB = [235, 200, 20];
const BLACK: RGB = [20, 20, 20];

export interface VisionCase {
  name: string;
  ask: string;
  image: Buffer;
  judge: (answer: string) => BenchCase;
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const firstNumber = (t: string): number | undefined => {
  const m = t.toLowerCase().match(/\b(\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/);
  return m ? (/\d/.test(m[1]) ? Number(m[1]) : WORDS.indexOf(m[1])) : undefined;
};
const clean = (t: string) => t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

/** The four picture cases of one difficulty; each knows its right answer. */
export function visionCases(d: Difficulty): VisionCase[] {
  const out: VisionCase[] = [];
  // 1. Count: N red circles on a grid (hard: smaller, with blue squares in between that must not be counted).
  const n = { easy: 3, normal: 5, hard: 7 }[d];
  {
    const c = new Canvas(400, 240);
    const r = d === 'hard' ? 14 : 22;
    for (let i = 0; i < n; i++) c.circle(50 + (i % 4) * 100, 60 + Math.floor(i / 4) * 110, r, RED);
    if (d === 'hard') for (let i = 0; i < 3; i++) c.rect(85 + i * 100, 150, 24, 24, BLUE);
    const name = `count: ${n} red circles${d === 'hard' ? ' (blue squares in between)' : ''}`;
    out.push({
      name,
      ask: 'How many red circles are in this picture? Answer with just the number.',
      image: c.png(),
      judge: (a) => {
        const got = firstNumber(clean(a));
        return { name, ok: got === n, why: got === n ? 'right' : got === undefined ? 'no number in the answer' : `said ${got}` };
      },
    });
  }
  // 2. Read: black text on white (smaller on hard).
  {
    const word = { easy: 'HIVE 42', normal: 'CAT 7319', hard: 'QZ5 K8W' }[d];
    const scale = { easy: 8, normal: 6, hard: 4 }[d];
    const c = new Canvas(word.length * 6 * scale + 40, 7 * scale + 40);
    c.text(word, 20, 20, scale, BLACK);
    const name = `read the text "${word}"`;
    const norm = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, '');
    out.push({
      name,
      ask: 'What text is written in this picture? Answer with just the text.',
      image: c.png(),
      judge: (a) => {
        const got = norm(clean(a));
        const ok = got.includes(norm(word));
        return { name, ok, why: ok ? 'right' : `read "${clean(a).slice(0, 40)}"` };
      },
    });
  }
  // 3. Subject: one big shape in the middle (hard: with small other shapes around it).
  {
    const [colour, shape] = ({ easy: ['blue', 'square'], normal: ['green', 'triangle'], hard: ['yellow', 'circle'] } as const)[d];
    const c = new Canvas(320, 240);
    const col = { blue: BLUE, green: GREEN, yellow: YELLOW }[colour];
    if (shape === 'square') c.rect(100, 60, 120, 120, col);
    else if (shape === 'triangle') c.triangle(160, 125, 140, col);
    else c.circle(160, 120, 65, col);
    if (d === 'hard') {
      c.rect(15, 15, 18, 18, RED);
      c.triangle(290, 210, 22, BLUE);
    }
    const name = `subject: a big ${colour} ${shape}`;
    out.push({
      name,
      ask: "What is the one big shape in the middle of this picture, and what colour is it? Answer as '<colour> <shape>'.",
      image: c.png(),
      judge: (a) => {
        const t = clean(a).toLowerCase();
        const okC = t.includes(colour);
        const okS = t.includes(shape) || (shape === 'square' && /\b(cube|rectangle|box)\b/.test(t)) || (shape === 'circle' && /\b(disc|disk|dot|ball)\b/.test(t));
        return { name, ok: okC && okS, why: okC && okS ? 'right' : `said "${clean(a).slice(0, 40)}"` };
      },
    });
  }
  // 4. Not there: a red circle and a blue square only — a green triangle and a yellow star are asked about too.
  {
    const c = new Canvas(320, 200);
    c.circle(90, 100, 45, RED);
    c.rect(185, 55, 90, 90, BLUE);
    const name = 'say what is NOT there (green triangle, yellow star)';
    out.push({
      name,
      ask: 'Which of these are NOT in this picture: red circle, blue square, green triangle, yellow star? Answer with only the missing ones, comma separated.',
      image: c.png(),
      judge: (a) => {
        const t = clean(a).toLowerCase();
        const missing = /triangle/.test(t) && /star/.test(t);
        const wrong = /circle|square/.test(t);
        return { name, ok: missing && !wrong, why: missing && !wrong ? 'right' : wrong ? `named something that IS there: "${clean(a).slice(0, 50)}"` : `missed one: "${clean(a).slice(0, 50)}"` };
      },
    });
  }
  return out;
}
