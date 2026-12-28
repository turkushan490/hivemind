// R294: a flowchart or a schedule from plain lines ("Start -> Check: yes"), laid out by code: steps in layers, arrows that go
// around the boxes. The drawing is a list of shapes; from the same list come the SVG (made here) and the PNG (Pillow).
import { esc } from './workbook.js';

export type Shape =
  | { k: 'box'; x: number; y: number; w: number; h: number; r: number; fill: string; line?: string }
  | { k: 'poly'; pts: [number, number][]; fill: string; line?: string }
  | { k: 'path'; pts: [number, number][]; line: string; wide: number }
  | { k: 'text'; x: number; y: number; t: string; size: number; bold?: boolean; color: string; at?: 'middle' | 'start' };
export interface Drawing {
  w: number;
  h: number;
  shapes: Shape[];
}

const INK = '#1f2937';
const EDGE = '#64748b';
const wide = (t: string, size: number) => [...t].reduce((n, c) => n + (/[ilj.,:;'|! ]/.test(c) ? 0.3 : /[mwMW@]/.test(c) ? 0.92 : /[A-Z]/.test(c) ? 0.7 : c > '\u2e80' ? 1 : 0.56), 0) * size;
function wrap(t: string, max: number, size: number): string[] {
  const out: string[] = [''];
  for (const w of t.split(/\s+/)) {
    const next = out.at(-1) ? `${out.at(-1)} ${w}` : w;
    if (wide(next, size) <= max || !out.at(-1)) out[out.length - 1] = next;
    else out.push(w);
  }
  return out.slice(0, 6);
}

// ---- A flowchart -----------------------------------------------------------------------------------------------------
export interface Edge {
  from: string;
  to: string;
  label: string;
}
/** "A -> B: yes" or "A -> B -> C"; a line without an arrow is a step on its own. */
export function readFlow(lines: string[]): { nodes: string[]; edges: Edge[] } {
  const nodes: string[] = [];
  const seen = new Map<string, string>();
  const node = (t: string) => {
    const name = t.trim().replace(/^["'[(]+|["'\])]+$/g, '').trim();
    if (!name) throw new Error('A step has no name: write each line as "First step -> Next step"');
    const key = name.toLowerCase();
    if (!seen.has(key)) (seen.set(key, name.slice(0, 120)), nodes.push(seen.get(key)!));
    return seen.get(key)!;
  };
  const edges: Edge[] = [];
  for (const l of lines) {
    const parts = l.split(/\s*(?:-+>|=+>|→)\s*/);
    if (parts.length < 2) {
      if (l.trim()) node(l);
      continue;
    }
    // "A -> B: yes": the words on the arrow; also "A -> |yes| B".
    let label = '';
    const last = /^(.*?[^\s:]):\s+(\S.*)$/.exec(parts.at(-1)!);
    if (last && parts.length === 2) (parts[1] = last[1]), (label = last[2]);
    for (let i = 0; i + 1 < parts.length; i++) {
      const bar = /^\|([^|]*)\|\s*(.*)$/.exec(parts[i + 1]);
      if (bar) parts[i + 1] = bar[2];
      edges.push({ from: node(parts[i]), to: node(parts[i + 1]), label: (bar?.[1] ?? label).trim().slice(0, 60) });
    }
  }
  return { nodes, edges };
}

interface Spot {
  name?: string;
  text: string[];
  /** Size along the layer and across it. */
  a: number;
  b: number;
  layer: number;
  pos: number;
  at: number;
}

export function flowchart(lines: string[], o: { title?: string; right?: boolean } = {}): Drawing {
  const { nodes, edges: all } = readFlow(lines);
  const edges = all.filter((e) => e.from !== e.to);
  if (nodes.length < 2) throw new Error('Give at least two steps, one line per arrow: "First step -> Next step" or "Question? -> Step: yes"');
  if (nodes.length > 60 || edges.length > 120) throw new Error(`${nodes.length} steps and ${edges.length} arrows are too many for one picture (60 and 120): make two drawings`);

  // Which arrows go back (a loop): they are turned around for the layers only.
  const next = new Map<string, Edge[]>(nodes.map((n) => [n, edges.filter((e) => e.from === n)]));
  const back = new Set<Edge>();
  const state = new Map<string, number>();
  const visit = (n: string) => {
    state.set(n, 1);
    for (const e of next.get(n)!) {
      if (state.get(e.to) === 1) back.add(e);
      else if (!state.has(e.to)) visit(e.to);
    }
    state.set(n, 2);
  };
  const into = (n: string) => edges.filter((e) => e.to === n).length;
  for (const n of [...nodes].sort((x, y) => Number(into(x) > 0) - Number(into(y) > 0) || nodes.indexOf(x) - nodes.indexOf(y))) if (!state.has(n)) visit(n);
  const fwd = edges.map((e) => (back.has(e) ? { from: e.to, to: e.from, e } : { from: e.from, to: e.to, e }));
  const layer = new Map(nodes.map((n) => [n, 0]));
  for (let i = 0; i < nodes.length; i++) for (const f of fwd) layer.set(f.to, Math.max(layer.get(f.to)!, layer.get(f.from)! + 1));

  const right = !!o.right;
  const SIZE = 15;
  const spots = new Map<string, Spot>();
  const layers: Spot[][] = [];
  const put = (s: Spot) => (layers[s.layer] ??= []).push(s);
  for (const n of nodes) {
    const ask = n.endsWith('?');
    const text = wrap(n, ask ? 130 : 170, SIZE);
    const w = Math.max(...text.map((t) => wide(t, SIZE))) * (ask ? 1.7 : 1) + (ask ? 30 : 36);
    const h = text.length * SIZE * 1.3 * (ask ? 1.9 : 1) + 24;
    const s: Spot = { name: n, text, a: right ? h : w, b: right ? w : h, layer: layer.get(n)!, pos: 0, at: 0 };
    spots.set(n, s);
    put(s);
  }
  // A long arrow gets a place in every layer it passes, so it never runs through a box.
  const chains = fwd.map((f) => {
    const [from, to] = [spots.get(f.from)!, spots.get(f.to)!];
    const mid = Array.from({ length: to.layer - from.layer - 1 }, (_, i): Spot => ({ text: [], a: 16, b: 0, layer: from.layer + 1 + i, pos: 0, at: 0 }));
    mid.forEach(put);
    return { e: f.e, chain: [from, ...mid, to] };
  });
  const near = new Map<Spot, { up: Spot[]; down: Spot[] }>();
  const of = (s: Spot) => {
    if (!near.has(s)) near.set(s, { up: [], down: [] });
    return near.get(s)!;
  };
  for (const c of chains)
    for (let i = 0; i + 1 < c.chain.length; i++) {
      of(c.chain[i]).down.push(c.chain[i + 1]);
      of(c.chain[i + 1]).up.push(c.chain[i]);
    }

  const GAP = 34;
  const center = (l: Spot[]) => {
    let x = 0;
    for (const s of l) {
      s.pos = x + s.a / 2;
      x += s.a + GAP;
    }
    for (const s of l) s.pos -= (x - GAP) / 2;
  };
  layers.forEach(center);
  const mean = (l: Spot[], or: number) => (l.length ? l.reduce((n, s) => n + s.pos, 0) / l.length : or);
  for (let round = 0; round < 12; round++) {
    const down = round % 2 === 0;
    for (const l of down ? layers : [...layers].reverse()) {
      const want = new Map(l.map((s) => [s, mean(down ? of(s).up : of(s).down, s.pos)]));
      l.sort((x, y) => want.get(x)! - want.get(y)!);
      center(l);
    }
  }
  // Then each box moves towards its neighbours, as far as the ones next to it allow.
  for (let round = 0; round < 20; round++)
    for (const l of layers) {
      l.forEach((s) => (s.pos = s.pos * 0.3 + 0.7 * mean([...of(s).up, ...of(s).down], s.pos)));
      for (let i = 1; i < l.length; i++) {
        const short = (l[i - 1].a + l[i].a) / 2 + GAP - (l[i].pos - l[i - 1].pos);
        if (short <= 0) continue;
        for (let k = 0; k < l.length; k++) l[k].pos += (k < i ? -short : short) / 2;
      }
    }
  const between = right ? 40 + Math.max(24, ...edges.map((e) => wide(e.label, 12.5) + 20)) : 62;
  let y = 0;
  for (const l of layers) {
    const tall = Math.max(...l.map((s) => s.b));
    for (const s of l) s.at = y + tall / 2;
    y += tall + between;
  }
  const PAD = 36;
  const titleRoom = o.title ? 44 : 0;
  const every = layers.flat();
  const low = Math.min(...every.map((s) => s.pos - s.a / 2));
  const high = Math.max(...every.map((s) => s.pos + s.a / 2));
  const [longA, longB] = [high - low, y - between];
  const w = Math.max((right ? longB : longA) + 2 * PAD, o.title ? wide(o.title, 23) + 2 * PAD : 0);
  const h = (right ? longA : longB) + 2 * PAD + titleRoom;
  const shift = (w - (right ? longB : longA)) / 2;
  const xy = (a: number, b: number): [number, number] => (right ? [shift + b, PAD + titleRoom + a - low] : [shift + a - low, PAD + titleRoom + b]);

  const shapes: Shape[] = [];
  const labels: Shape[] = [];
  // Several arrows at one box: each its own place on the side, in the order of where they go.
  const port = (s: Spot, side: 'up' | 'down', to: Spot, nth: number) => {
    if (!s.name) return s.pos;
    const list = [...of(s)[side]].sort((p, q) => p.pos - q.pos);
    const same = list.map((x, i) => (x === to ? i : -1)).filter((i) => i >= 0);
    const i = same[Math.min(nth, same.length - 1)] ?? 0;
    return s.pos + (i - (list.length - 1) / 2) * Math.min(34, (s.a * (s.name.endsWith('?') ? 0.7 : 0.8)) / Math.max(1, list.length));
  };
  type Hop = { s: Spot; t: Spot; a1: number; a2: number; track: number };
  const bends: Hop[][] = layers.map(() => []);
  const ways: { e: Edge; hops: Hop[] }[] = [];
  const used = new Map<string, number>();
  for (const { e, chain } of chains) {
    const key = `${chain[0].name}\n${chain.at(-1)!.name}`;
    const nth = used.get(key) ?? 0;
    used.set(key, nth + 1);
    const hops = chain.slice(1).map((t, i) => {
      const s = chain[i];
      const hop = { s, t, a1: port(s, 'down', t, nth), a2: port(t, 'up', s, nth), track: -1 };
      if (Math.abs(hop.a1 - hop.a2) > 1) (bends[t.layer] ??= []).push(hop);
      return hop;
    });
    ways.push({ e, hops });
  }
  // Bends between the same two layers lie next to each other, never on one line.
  const tracks = bends.map((l) => {
    const rows: Hop[][] = [];
    for (const h of [...l].sort((p, q) => Math.abs(p.a1 - p.a2) - Math.abs(q.a1 - q.a2))) {
      const [x1, x2] = [Math.min(h.a1, h.a2) - 8, Math.max(h.a1, h.a2) + 8];
      const at = rows.findIndex((r) => r.every((o2) => Math.max(o2.a1, o2.a2) < x1 || Math.min(o2.a1, o2.a2) > x2));
      h.track = at < 0 ? rows.push([h]) - 1 : (rows[at].push(h), at);
    }
    return rows.length;
  });
  const paths: { e: Edge; pts: [number, number][]; color: string }[] = [];
  for (const { e, hops } of ways) {
    const pts: [number, number][] = [];
    hops.forEach(({ s, t, a1, a2, track }, i) => {
      const side = (n: Spot, a: number) => (n.name?.endsWith('?') ? (n.b / 2) * (1 - Math.min(1, Math.abs(a - n.pos) / (n.a / 2))) : n.b / 2);
      if (!i) pts.push(xy(a1, s.at + side(s, a1)));
      if (track >= 0) {
        // The bend lies in the free strip above the layer it goes to.
        const n = tracks[t.layer];
        const strip = t.at - Math.max(...layers[t.layer].map((x) => x.b)) / 2 - between / 2 + (track - (n - 1) / 2) * Math.min(11, (between - 34) / n);
        pts.push(xy(a1, strip), xy(a2, strip));
      }
      pts.push(xy(a2, t.at - side(t, a2)));
    });
    if (back.has(e)) pts.reverse();
    const color = back.has(e) ? '#b45309' : EDGE;
    paths.push({ e, pts, color });
    const [p, q] = [pts.at(-2)!, pts.at(-1)!];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    const [dx, dy] = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
    shapes.push({ k: 'path', pts: [...pts.slice(0, -1), [q[0] - dx * 7, q[1] - dy * 7]], line: color, wide: 1.8 });
    shapes.push({ k: 'poly', pts: [q, [q[0] - dx * 11 - dy * 5, q[1] - dy * 11 + dx * 5], [q[0] - dx * 11 + dy * 5, q[1] - dy * 11 - dx * 5]], fill: color });
  }
  // The words on an arrow: the first place along it (from where it starts) that is free of boxes, other words and other arrows.
  type Rect = [number, number, number, number];
  const hit = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const boxes = [...spots.values()].map((s): Rect => {
    const [x, yy] = xy(s.pos, s.at);
    const [bw, bh] = right ? [s.b, s.a] : [s.a, s.b];
    return [x - bw / 2, yy - bh / 2, x + bw / 2, yy + bh / 2];
  });
  const words: Rect[] = [];
  const runs = (p: [number, number][]) => p.slice(1).map((q, i): Rect => [Math.min(p[i][0], q[0]), Math.min(p[i][1], q[1]), Math.max(p[i][0], q[0]) + 0.1, Math.max(p[i][1], q[1]) + 0.1]);
  for (const { e, pts, color } of paths) {
    if (!e.label) continue;
    const lw = wide(e.label, 12.5) + 10;
    const at: [number, number][] = pts.slice(1).flatMap((q, i) => {
      const p = pts[i];
      const n = Math.max(2, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 7));
      return Array.from({ length: n - 1 }, (_, k): [number, number] => [p[0] + ((q[0] - p[0]) * (k + 1)) / n, p[1] + ((q[1] - p[1]) * (k + 1)) / n]);
    });
    const others = paths.filter((x) => x.pts !== pts).flatMap((x) => runs(x.pts));
    let best: { cost: number; r: Rect } | undefined;
    at.forEach(([x, yy], i) => {
      const r: Rect = [x - lw / 2, yy - 9, x + lw / 2, yy + 9];
      const cost = 1000 * boxes.filter((b) => hit(r, b)).length + 1000 * words.filter((b) => hit(r, b)).length + 60 * others.filter((b) => hit(r, b)).length + i;
      if (!best || cost < best.cost) best = { cost, r };
    });
    if (!best) continue;
    words.push(best.r);
    labels.push({ k: 'box', x: best.r[0], y: best.r[1], w: lw, h: 18, r: 4, fill: '#ffffff' }, { k: 'text', x: best.r[0] + lw / 2, y: best.r[1] + 13.5, t: e.label, size: 12.5, color });
  }
  for (const s of spots.values()) {
    const [x, yy] = xy(s.pos, s.at);
    const [bw, bh] = right ? [s.b, s.a] : [s.a, s.b];
    const ends = !into(s.name!) || !next.get(s.name!)!.length;
    if (s.name!.endsWith('?')) shapes.push({ k: 'poly', pts: [[x, yy - bh / 2], [x + bw / 2, yy], [x, yy + bh / 2], [x - bw / 2, yy]], fill: '#fef3c7', line: '#d97706' });
    else shapes.push({ k: 'box', x: x - bw / 2, y: yy - bh / 2, w: bw, h: bh, r: ends ? Math.min(20, bh / 2) : 8, fill: ends ? '#dcfce7' : '#dbeafe', line: ends ? '#16a34a' : '#2563eb' });
    s.text.forEach((t, i) => shapes.push({ k: 'text', x, y: yy + (i - (s.text.length - 1) / 2) * SIZE * 1.3 + SIZE * 0.36, t, size: SIZE, color: INK }));
  }
  shapes.push(...labels);
  if (o.title) shapes.push({ k: 'text', x: w / 2, y: PAD + 8, t: o.title, size: 21, bold: true, color: INK });
  return { w: Math.ceil(w), h: Math.ceil(h), shapes };
}

// ---- A schedule ------------------------------------------------------------------------------------------------------
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
function moment(t: string): { at: number; clock: boolean; day: boolean } | undefined {
  const m = /^(?:(\d{4})-(\d{1,2})-(\d{1,2}))?[ T]*(?:(\d{1,2})[:.](\d{2}))?$/.exec(t.trim());
  if (!m || (!m[1] && !m[4])) return;
  if (Number(m[4] ?? 0) > 24 || Number(m[5] ?? 0) > 59) return;
  const start = Date.UTC(Number(m[1] ?? 1970), Number(m[2] ?? 1) - 1, Number(m[3] ?? 1));
  if (new Date(start).getUTCDate() !== Number(m[3] ?? 1)) return;
  return { at: start + Number(m[4] ?? 0) * HOUR + Number(m[5] ?? 0) * 60_000, clock: !!m[4], day: !!m[1] };
}
const HUES = ['#2563eb', '#16a34a', '#d97706', '#db2777', '#7c3aed', '#0891b2', '#dc2626', '#65a30d'];

/** "Design: 2027-01-04 to 2027-01-08" or "Lunch: 12:00 to 13:00"; one moment is a milestone. */
export function schedule(lines: string[], o: { title?: string } = {}): Drawing {
  const rows = lines.filter((l) => l.trim()).map((l) => {
    const m = /^(.*?):\s*(\d[\d\-:. T]*?)\s*(?:->|→|–|to|tot|until|t\/m|(?<=\s)-(?=\s))\s*(\d[\d\-:. T]*)$/i.exec(l.trim()) ?? /^(.*?):\s*(\d[\d\-:. T]*)$/.exec(l.trim());
    const from = m && moment(m[2]);
    const to = m?.[3] ? moment(m[3]) : from;
    if (!m || !m[1].trim() || !from || !to || from.day !== to.day) throw new Error(`I cannot read "${l.trim().slice(0, 80)}". Write "Name: 2027-01-04 to 2027-01-08" or "Name: 09:00 to 10:30"`);
    // A last day counts whole.
    const end = m[3] && !to.clock ? to.at + DAY : to.at;
    if (end < from.at) throw new Error(`"${m[1].trim()}" ends before it starts`);
    return { name: m[1].trim().slice(0, 80), from: from.at, to: end, day: from.day, say: `${m[2].trim()}${m[3] ? ` – ${m[3].trim()}` : ''}` };
  });
  if (!rows.length) throw new Error('Give one line per thing: "Name: 2027-01-04 to 2027-01-08"');
  if (rows.length > 60) throw new Error('At most 60 lines in one schedule');
  const day = rows[0].day;
  if (rows.some((r) => r.day !== day)) throw new Error('Use dates in every line, or only times in every line');
  const [low, high] = [Math.min(...rows.map((r) => r.from)), Math.max(...rows.map((r) => r.to))];
  const span = Math.max(high - low, day ? DAY : HOUR);
  const step = [HOUR / 2, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 28 * DAY, 91 * DAY, 182 * DAY, 365 * DAY, 1825 * DAY, 3650 * DAY].find((s) => span / s <= 14) ?? span / 10;
  // From the first moment itself when it is dates (a week starts where the plan starts).
  const from = day && step >= DAY ? Math.floor(low / DAY) * DAY : Math.floor(low / step) * step;
  const to = from + Math.max(1, Math.ceil((high - from) / step)) * step;
  const left = Math.min(320, Math.max(...rows.map((r) => wide(r.name, 14))) + 30) + 24;
  const width = 860;
  const top = (o.title ? 48 : 12) + 34;
  const ROW = 34;
  const x = (t: number) => left + ((t - from) / (to - from)) * width;
  const h = top + rows.length * ROW + 20;
  const shapes: Shape[] = [];
  if (o.title) shapes.push({ k: 'text', x: (left + width + 40) / 2, y: 36, t: o.title, size: 21, bold: true, color: INK });
  const two = (n: number) => String(n).padStart(2, '0');
  for (let t = from; t <= to; t += step) {
    const d = new Date(t);
    const clock = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
    const name = !day ? (t >= DAY ? '24:00' : clock) : step < DAY ? `${d.getUTCDate()}-${d.getUTCMonth() + 1} ${clock}` : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(step >= 28 * DAY && { year: '2-digit' }), timeZone: 'UTC' });
    shapes.push({ k: 'path', pts: [[x(t), top - 6], [x(t), h - 16]], line: '#e2e8f0', wide: 1 }, { k: 'text', x: x(t), y: top - 13, t: name, size: 11.5, color: EDGE });
  }
  rows.forEach((r, i) => {
    const y = top + i * ROW;
    const hue = HUES[i % HUES.length];
    let name = r.name;
    while (wide(name, 14) > left - 40) name = `${name.slice(0, -2)}…`;
    shapes.push({ k: 'text', x: 20, y: y + 21, t: name, size: 14, color: INK, at: 'start' });
    if (r.from === r.to) shapes.push({ k: 'poly', pts: [[x(r.from), y + 6], [x(r.from) + 10, y + 16], [x(r.from), y + 26], [x(r.from) - 10, y + 16]], fill: hue });
    else {
      const w = Math.max(4, x(r.to) - x(r.from));
      shapes.push({ k: 'box', x: x(r.from), y: y + 5, w, h: 22, r: Math.min(5, w / 2), fill: hue });
      if (wide(r.say, 11.5) + 14 < w) shapes.push({ k: 'text', x: x(r.from) + w / 2, y: y + 20, t: r.say, size: 11.5, color: '#ffffff' });
    }
  });
  return { w: Math.ceil(left + width + 40), h: Math.ceil(h), shapes };
}

// ---- Out -------------------------------------------------------------------------------------------------------------
const n1 = (n: number) => String(Math.round(n * 10) / 10);
export function toSvg(d: Drawing): string {
  const at = (p: [number, number][]) => p.map(([x, y]) => `${n1(x)},${n1(y)}`).join(' ');
  const body = d.shapes.map((s) =>
    s.k === 'box' ? `<rect x="${n1(s.x)}" y="${n1(s.y)}" width="${n1(s.w)}" height="${n1(s.h)}" rx="${n1(s.r)}" fill="${s.fill}"${s.line ? ` stroke="${s.line}" stroke-width="1.6"` : ''}/>`
    : s.k === 'poly' ? `<polygon points="${at(s.pts)}" fill="${s.fill}"${s.line ? ` stroke="${s.line}" stroke-width="1.6"` : ''}/>`
    : s.k === 'path' ? `<polyline points="${at(s.pts)}" fill="none" stroke="${s.line}" stroke-width="${s.wide}" stroke-linejoin="round"/>`
    : `<text x="${n1(s.x)}" y="${n1(s.y)}" font-size="${s.size}"${s.bold ? ' font-weight="bold"' : ''} fill="${s.color}" text-anchor="${s.at ?? 'middle'}">${esc(s.t)}</text>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${d.w}" height="${d.h}" viewBox="0 0 ${d.w} ${d.h}" font-family="Helvetica, Arial, sans-serif"><rect width="100%" height="100%" fill="#ffffff"/>${body.join('')}</svg>`;
}

/** Where Pillow finds a font (in the image, on Windows, on a Mac). Used by every picture tool with text. */
export const PY_FONT = `
def font(size,bold=False):
    from PIL import ImageFont
    n="Bold" if bold else "Regular"
    for p in ["/usr/share/fonts/truetype/dejavu/DejaVuSans%s.ttf"%("-Bold" if bold else ""),"/usr/share/fonts/truetype/liberation/LiberationSans-%s.ttf"%n,"/usr/share/fonts/truetype/liberation2/LiberationSans-%s.ttf"%n,"C:/Windows/Fonts/%s.ttf"%("arialbd" if bold else "arial"),"/System/Library/Fonts/Supplemental/Arial.ttf"]:
        try: return ImageFont.truetype(p,size)
        except OSError: pass
    try: return ImageFont.load_default(size)
    except TypeError: return ImageFont.load_default()
`;
/** Draws the same shapes as a PNG: drawn at three times the size and made smaller, so the lines are smooth. */
export const DRAW_PNG = `${PY_FONT}
import json,sys
from PIL import Image,ImageDraw
j=json.loads(sys.stdin.buffer.read().decode("utf-8"));Z=3 if j["w"]*j["h"]<6e6 else 2
im=Image.new("RGB",(j["w"]*Z,j["h"]*Z),"white");d=ImageDraw.Draw(im)
for s in j["shapes"]:
    k=s["k"]
    if k=="box": d.rounded_rectangle([s["x"]*Z,s["y"]*Z,(s["x"]+s["w"])*Z,(s["y"]+s["h"])*Z],s["r"]*Z,fill=s["fill"],outline=s.get("line"),width=round(1.6*Z) if s.get("line") else 0)
    elif k=="poly":
        p=[(x*Z,y*Z) for x,y in s["pts"]];d.polygon(p,fill=s["fill"])
        if s.get("line"): d.line(p+p[:2],fill=s["line"],width=round(1.6*Z),joint="curve")
    elif k=="path": d.line([(x*Z,y*Z) for x,y in s["pts"]],fill=s["line"],width=max(1,round(s["wide"]*Z)),joint="curve")
    else: d.text((s["x"]*Z,s["y"]*Z),s["t"],fill=s["color"],font=font(round(s["size"]*Z),bool(s.get("bold"))),anchor="ls" if s.get("at")=="start" else "ms")
im.resize((j["w"]*2,j["h"]*2),Image.LANCZOS).save(j["out"])
`;
