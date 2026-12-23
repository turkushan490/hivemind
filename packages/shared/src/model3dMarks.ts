// R159: marks the user paints on a 3D model in the chat's 3D view (red = wrong / remove, green = add / fill / make
// higher). Code turns the paint into regions (meshGeom.ts): numbers in the model's own coordinates (Z-up, mm, front =
// -Y), never a guess from a picture. They go with the user's message (meta.marks) and the agent reads them as data.
import type { Side, V3 } from './meshGeom.js';

export const MARK_COLORS = ['red', 'green'] as const;
export type MarkColor = (typeof MARK_COLORS)[number];
/** The words every colour carries (never colour alone). */
export const MARK_MEANING: Record<MarkColor, string> = { red: 'Wrong / remove', green: 'Add / fill / make higher' };
/** At most this many regions per message, and this many surface points per region. */
export const MARKS_MAX_REGIONS = 24;
export const MARK_POINTS_MAX = 60;

export interface MarkRegion {
  n: number;
  color: MarkColor;
  /** The part it is on (a GLB node name, or the nearest named part). */
  part?: string;
  side: Side;
  center: V3;
  min: V3;
  max: V3;
  normal: V3;
  /** mm². */
  area: number;
  /** Its share of that side (0..1). */
  share: number;
  /** Up to 60 points on the painted surface (mm): checked against the new version. */
  points: V3[];
}

export interface Model3dMarks {
  /** The painted file (data path in this chat's folder). */
  path: string;
  /** "mug v2" or "bracket.stl". */
  label: string;
  /** A model made in this chat: its name (slug) and the version that was painted. Absent: a file the user uploaded. */
  model?: string;
  version?: number;
  regions: MarkRegion[];
}

/** R159: after a new version, what code saw at each mark (it only sees THAT the surface changed, not what was meant). */
export interface Model3dMarkResult {
  n: number;
  color: MarkColor;
  /** "green, top of the handle". */
  where: string;
  changed: boolean;
}

/** "green, top of the handle" / "red, inside". */
export function markWhere(r: Pick<MarkRegion, 'color' | 'side' | 'part'>): string {
  const side = r.side === 'around' ? 'all round' : r.side === 'slanted' ? 'a slanted side' : r.side;
  return `${r.color}, ${side}${r.part ? ` of ${r.part === 'model' ? 'the model' : `the ${r.part}`}` : ''}`;
}

/** The chip above the message box: "mug v2: 1 red, 2 green". */
export function marksChipLabel(m: Pick<Model3dMarks, 'label' | 'regions'>): string {
  const count = (c: MarkColor) => m.regions.filter((r) => r.color === c).length;
  const parts = MARK_COLORS.filter((c) => count(c)).map((c) => `${count(c)} ${c}`);
  return `${m.label}: ${parts.join(', ') || 'no marks'}`;
}

/** The sentence an empty message gets. */
export const MARKS_DEFAULT_TEXT = 'Change the 3D model where I painted it: red = wrong, remove or correct it; green = add, fill or make it higher there.';

/** The card's line: "Marks: 1 changed, 2 not changed" ('' when no marks were checked). */
export function marksResultLine(rs: readonly Model3dMarkResult[] | undefined): string {
  if (!Array.isArray(rs) || !rs.length) return '';
  return `Marks: ${rs
    .filter((r) => r && typeof r.n === 'number')
    .map((r) => `${r.n} ${r.changed ? 'changed' : 'not changed'}`)
    .join(', ')}`;
}
