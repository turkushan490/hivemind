// R157: 3D models made in the chat with Sculta (make_3d_model). The card in the answer is a 'model3d' event: the
// preview picture, the size, the parts and a download per format. Every file lives in the chat's own folder.

/** The formats a model can be saved in (no .blend: that needs Blender; no usdz/fbx: Sculta 0.4.7 has none). */
export const MODEL3D_FORMATS = ['glb', 'stl', '3mf', 'step', 'obj'] as const;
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
  /** The script it was made from (.sculta). */
  script: string;
  warnings?: string[];
  /** What a vision model said about the preview (absent: nobody looked). */
  looked?: string;
  /** R158: the overall sizes the user asked for against the real bounding box, in mm (absent: no size was asked). */
  sizes?: Model3dSizeCheck[];
  /** R158: sizes the user gave that code cannot check (wall 2 mm, hole 5 mm…), as labels. */
  unchecked?: string[];
  /** R158: the STL download is in millimetres (absent on older cards: not said). */
  stlMm?: boolean;
  /** R158: no size was given, so the size is an assumption (the user can give one number to scale it). */
  sizeAssumed?: boolean;
  /** R159: the box of all parts in mm (Z-up, Sculta's own report): the 3D view checks its axes and scale against it. */
  box?: { min: [number, number, number]; max: [number, number, number] };
  /** R159: this version was made from painted marks: what code saw at each mark. */
  marks?: import('./model3dMarks.js').Model3dMarkResult[];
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

/** Only when EVERY part is closed (watertight) is the model fit for 3D printing. */
export const model3dPrintable = (parts: readonly Pick<Model3dPart, 'watertight'>[]) => parts.length > 0 && parts.every((p) => p.watertight);

/** The label of a download button. */
export const MODEL3D_LABEL: Record<Model3dFormat, string> = { glb: 'GLB', stl: 'STL', '3mf': '3MF', step: 'STEP', obj: 'OBJ' };

/** The format of a file path, or undefined for other files. */
export function model3dFormatOf(path: string): Model3dFormat | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (MODEL3D_FORMATS as readonly string[]).includes(ext ?? '') ? (ext as Model3dFormat) : undefined;
}
