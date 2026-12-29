// R157: 3D models made in the chat (make_3d_model: Blender since R192, Sculta before). The card in the answer is a 'model3d' event: the
// preview picture, the size, the parts and a download per format. Every file lives in the chat's own folder.

/** The formats a model can be saved in (R192: blend = the Blender file; step only for models made from blocks). */
export const MODEL3D_FORMATS = ['glb', 'stl', '3mf', 'step', 'obj', 'blend'] as const;
export type Model3dFormat = (typeof MODEL3D_FORMATS)[number];

export interface Model3dPart {
  name: string;
  watertight: boolean;
  verts?: number;
  faces?: number;
  /** R159: the part's box in mm (Z-up), to name the part a mark is on (absent on older cards). */
  min?: [number, number, number];
  max?: [number, number, number];
}

export interface Model3dCard {
  /** The model's name ("mug"), the same for every version. */
  name: string;
  /** 1 for the first model of that name in this chat, 2 for its first change, … */
  version: number;
  /** The script's unit ("mm", "cm", "m", "in", …). */
  unit: string;
  /** Width × depth × height of all parts together, in that unit. */
  size: [number, number, number];
  parts: Model3dPart[];
  /** The four-view picture (data path in the chat's folder). */
  preview?: string;
  files: { format: Model3dFormat; path: string; bytes: number }[];
  /** The script it was made from (.py for Blender, .sculta for older models). */
  script: string;
  warnings?: string[];
  /** R209: the Blender file has a skeleton with this many bones (absent: none). */
  bones?: number;
  /** R292: how it was made, step by step (a .build.gz in its folder), for "How it was made". */
  build?: { path: string; steps: number };
  /** What a vision model said about the preview (absent: nobody looked). */
  looked?: string;
  /** R301: the user's own file, opened as it is (its name), not made here. */
  given?: string;
  /** R158: the overall sizes the user asked for against the real bounding box, in mm (absent: no size was asked). */
  sizes?: Model3dSizeCheck[];
  /** R289: what it has to hold, put in the finished model by code (absent: it holds nothing, or it was not measured). */
  fits?: Model3dFit[];
  /** R158: sizes the user gave that code cannot check (wall 2 mm, hole 5 mm…), as labels. */
  unchecked?: string[];
  /** R158: the STL download is in millimetres (absent on older cards: not said). */
  stlMm?: boolean;
  /** R158: no size was given, so the size is an assumption (the user can give one number to scale it). */
  sizeAssumed?: boolean;
  /** R159: the box of all parts in mm (Z-up, Sculta's own report): the 3D view checks its axes and scale against it. */
  box?: { min: [number, number, number]; max: [number, number, number] };
  /** R172: measured on the made STL: how many loose pieces, and which hang in the air (absent: not measured, older cards). */
  pieces?: Model3dPieces;
  /** R159: this version was made from painted marks: what code saw at each mark. */
  marks?: import('./model3dMarks.js').Model3dMarkResult[];
  /** R186: made from a picture (TRELLIS.2 / Pixal3D on ComfyUI), not from a script: `script` is then its recipe (.json). */
  mesh?: Model3dMeshInfo;
}

/** R186: a mesh made from a picture. */
export interface Model3dMeshInfo {
  /** The picture it was made from (a copy in the version's folder). */
  picture: string;
  /** R295: what that picture is ("reference picture 7", "a picture made for it"). */
  from?: string;
  /** Rendered views of the textured model (front first). */
  views?: string[];
  quality: 'draft' | 'good';
  seed: number;
  /** Several views of the same thing (Pixal3D) instead of one picture. */
  multi?: boolean;
  /** How much of the model stands flat on the printer bed (mm²). */
  baseMm2?: number;
  /** A change of an earlier version: what the vision model said when it compared them. */
  compared?: string;
  /** R195: the side pictures it was built from (a side that failed the check is left out). */
  sides?: { side: 'front' | 'left' | 'back' | 'right'; path: string }[];
  /** R195: sides that were made but left out, and why. */
  sidesLeftOut?: string;
  /** R195: a vision model compared each side picture with the model from that side. */
  sideCompare?: string;
  /** R195: what print finishing in Blender did (absent: it did not run). */
  print?: { ok: boolean; text: string; steps?: string[]; notes?: string[]; parts?: number };
}

/** R172: is it in one piece? */
export interface Model3dPieces {
  count: number;
  /** The names of pieces that hang loose in the air. */
  floating: string[];
  /** Objects made to be loose (a lid) but drawn above the ground. */
  apart?: number;
}

/** R289: one held thing in the model (mm). */
export interface Model3dFit {
  /** "iPhone 16". */
  name: string;
  /** As it sits in the model: x, y, z (0 = it runs on, a cable). */
  size: [number, number, number];
  ok: boolean;
  /** The numbers: "slot is 12.0 deep, 90.0 wide; back support reaches 40 % of its height". */
  text: string;
  /** What is not right, in plain words. */
  wrong?: string[];
  round?: boolean;
  fixed?: boolean;
  /** A cable goes into its underside. */
  plug?: boolean;
  count?: number;
  /** Where the AI put it (the middle of its underside, one per piece) and how far it leans back. */
  at?: [number, number, number][];
  tilt?: number;
}

/** R289: "iPhone 16 147.6 x 71.6 x 7.8 OK" ('' when there is nothing). */
export function model3dFitsLine(fits: readonly Model3dFit[] | undefined): string {
  if (!fits || !Array.isArray(fits)) return '';
  return (fits as readonly Model3dFit[])
    .filter((f) => f && Array.isArray(f.size))
    .map((f) => `${(f.count ?? 1) > 1 ? `${f.count} x ` : ''}${f.name} ${f.size.filter((v) => v > 0).sort((a, b) => b - a).map((v) => String(Math.round(v * 10) / 10)).join(' x ')} ${f.ok ? 'OK' : `✕${f.wrong?.length ? ` ${f.wrong.join('; ')}` : ''}`}`)
    .join(' · ');
}

/** R158: one asked overall size against what was made (mm). */
export interface Model3dSizeCheck {
  /** "height", "width", "depth" or "length". */
  what: string;
  asked: number;
  made: number;
  ok: boolean;
}

/** R158: "90 mm high → 90 ✓ · 80 mm wide → 84 ✕" ('' when there is nothing). */
export function model3dSizesLine(sizes: readonly Model3dSizeCheck[] | undefined): string {
  if (!Array.isArray(sizes) || !sizes.length) return '';
  const word: Record<string, string> = { height: 'high', width: 'wide', depth: 'deep', length: 'long' };
  const n = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10) / 10) : '?');
  return sizes
    .filter((s) => s && typeof s.asked === 'number')
    .map((s) => `${n(s.asked)} mm ${word[s.what] ?? s.what} → ${n(s.made)} ${s.ok ? '✓' : '✕'}`)
    .join(' · ');
}

/** "105 × 80 × 90 mm" (at most one decimal, no trailing zeros). */
export function model3dSize(size: readonly number[], unit: string): string {
  const n = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10) / 10) : '?');
  return `${size.slice(0, 3).map(n).join(' × ')} ${unit}`.trim();
}

/**
 * R172: what can be said about printing. "ready" only when every part is closed (watertight) AND the pieces were
 * measured and none hangs in the air; "closed" when they were not measured (older cards) or a loose object is drawn
 * in the air on purpose (a lid above its box).
 */
export type Model3dPrintState = 'ready' | 'closed' | 'floating' | 'open';
export function model3dPrintState(m: Partial<Pick<Model3dCard, 'parts' | 'pieces'>>): Model3dPrintState {
  const parts = Array.isArray(m.parts) ? m.parts : [];
  if (m.pieces?.floating?.length) return 'floating';
  if (!parts.length || !parts.every((p) => p.watertight)) return 'open';
  return m.pieces && !m.pieces.apart ? 'ready' : 'closed';
}

/** The label of a download button. */
export const MODEL3D_LABEL: Record<Model3dFormat, string> = { glb: 'GLB', stl: 'STL', '3mf': '3MF', step: 'STEP', obj: 'OBJ', blend: 'Blender' };

/** The format of a file path, or undefined for other files. */
export function model3dFormatOf(path: string): Model3dFormat | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (MODEL3D_FORMATS as readonly string[]).includes(ext ?? '') ? (ext as Model3dFormat) : undefined;
}
