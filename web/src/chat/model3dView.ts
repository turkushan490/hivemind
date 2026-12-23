// R159: the state around the chat's 3D view, kept OUT of React and three.js (so it is in the main bundle, small, and
// survives a re-render of the chat while an answer streams, and closing / opening the view again):
// - which file the 3D view shows (one view per page, over the chat),
// - the paint per file (until it is sent or cleared),
// - the marks waiting above the message box ("mug v2: 1 red, 2 green"),
// - the 3D cards of the open chat (for the "v1 | v2 | v3" switch).
import type { Model3dCard, Model3dMarks } from '@hivemind/shared';
import { useSyncExternalStore } from 'react';

/** Files the 3D view opens (three's own bundled loaders). */
export const VIEW_3D_FORMATS = ['stl', 'glb', 'gltf', 'obj', '3mf'] as const;
export type View3dFormat = (typeof VIEW_3D_FORMATS)[number];
export const view3dFormat = (path: string): View3dFormat | undefined => {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (VIEW_3D_FORMATS as readonly string[]).includes(ext ?? '') ? (ext as View3dFormat) : undefined;
};
/** Bigger files are not opened in the browser (a clear message says to download it). */
export const VIEW_3D_MAX_BYTES = 80 * 1024 * 1024;

export interface View3dTarget {
  chatId: string;
  /** Data path of the file shown. */
  path: string;
  name: string;
  bytes?: number;
  /** A model made in the chat (its card: size, parts and box for the axes; name + version for the marks). */
  card?: Model3dCard;
}

function store<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) {
      value = v;
      for (const s of subs) s();
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => void subs.delete(f);
    },
  };
}

// ---- The open view -------------------------------------------------------------------------------------------------
const viewer = store<View3dTarget | null>(null);
export const open3d = (t: View3dTarget) => viewer.set(t);
export const close3d = () => viewer.set(null);
export const useOpen3d = () => useSyncExternalStore(viewer.subscribe, viewer.get, viewer.get);

// ---- Paint per file ------------------------------------------------------------------------------------------------
/** One colour per small triangle of the paint mesh (0 none, 1 red, 2 green) and the undo steps. */
export interface Paint {
  colors: Uint8Array;
  undo: Uint8Array[];
}
const paints = new Map<string, Paint>();
export const UNDO_MAX = 30;
/** The paint of a file, for a paint mesh of `count` triangles (a different mesh starts clean). */
export function paintOf(path: string, count: number): Paint {
  const p = paints.get(path);
  if (p && p.colors.length === count) return p;
  const fresh: Paint = { colors: new Uint8Array(count), undo: [] };
  paints.set(path, fresh);
  return fresh;
}
export const hasPaint = (path: string) => !!paints.get(path)?.colors.some((c) => c > 0);
export const clearPaint = (path: string) => void paints.delete(path);

// ---- Marks waiting above the message box ---------------------------------------------------------------------------
export interface MarksDraft {
  chatId: string;
  marks: Model3dMarks;
  /** The painted model from the user's view (PNG data URL, at most 1024 px): goes as the message's picture. */
  snapshot: string;
}
const draft = store<MarksDraft | null>(null);
export const setMarksDraft = (d: MarksDraft | null) => draft.set(d);
export const getMarksDraft = draft.get;
export const useMarksDraft = (chatId: string | undefined) => {
  const d = useSyncExternalStore(draft.subscribe, draft.get, draft.get);
  return d && d.chatId === chatId ? d : null;
};

// ---- The 3D cards of the open chat ---------------------------------------------------------------------------------
const cards = store<{ chatId: string; cards: Model3dCard[] }>({ chatId: '', cards: [] });
export function setChatCards(chatId: string, list: Model3dCard[]) {
  const now = cards.get();
  const key = (l: Model3dCard[]) => l.map((c) => `${c.name}@${c.version}`).join();
  if (now.chatId === chatId && key(now.cards) === key(list)) return;
  cards.set({ chatId, cards: list });
}
export const useChatCards = () => useSyncExternalStore(cards.subscribe, cards.get, cards.get);

/** The file of a card the 3D view opens: the GLB (colours, part names), else the STL, OBJ or 3MF. */
export function cardViewFile(c: Model3dCard): { path: string; bytes: number } | undefined {
  const files = Array.isArray(c.files) ? c.files : [];
  for (const f of ['glb', 'stl', 'obj', '3mf']) {
    const hit = files.find((x) => x.format === f);
    if (hit) return { path: hit.path, bytes: hit.bytes };
  }
  return undefined;
}

/** "v1 | v2 | v3": every version of the same model in this chat that the view can open, oldest first. */
export function versionsOf(all: readonly Model3dCard[], card: Model3dCard | undefined): Model3dCard[] {
  if (!card) return [];
  const seen = new Map<number, Model3dCard>();
  for (const c of [...all, card]) if (c.name === card.name && cardViewFile(c)) seen.set(c.version, c);
  return [...seen.values()].sort((a, b) => a.version - b.version);
}

/** mm per unit of a Sculta script. */
export const UNIT_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, um: 0.001, in: 25.4, ft: 304.8 };

/** What the card tells the view about the model's box in mm (for checking the axes and the scale). */
export function cardBoxMm(c: Model3dCard | undefined): { min?: number[]; max?: number[]; size?: number[] } | undefined {
  if (!c) return undefined;
  if (c.box && Array.isArray(c.box.min) && Array.isArray(c.box.max)) return { min: c.box.min, max: c.box.max };
  const k = UNIT_MM[c.unit] ?? 1000;
  return Array.isArray(c.size) && c.size.length >= 3 ? { size: c.size.slice(0, 3).map((x) => x * k) } : undefined;
}
