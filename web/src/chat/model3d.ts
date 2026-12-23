// R157: the logic of the 3D model card (kept apart from React so it can be tested).
import type { ChatEvent, Model3dCard } from '@hivemind/shared';
import { fileSizeLabel, MODEL3D_LABEL, model3dPrintable, model3dSize } from '@hivemind/shared';

/** The 3D models of a turn, in order; the same model twice (a stored turn replayed) counts once. */
export function turnModels(events: readonly ChatEvent[]): Model3dCard[] {
  const out: Model3dCard[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type !== 'model3d' || !e.model || !Array.isArray(e.model.files)) continue;
    const key = e.model.script || `${e.model.name}@${e.model.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e.model);
  }
  return out;
}

export interface CardFacts {
  title: string;
  /** "105 × 80 × 90 mm" ('' when unknown). */
  size: string;
  parts: string;
  /** "closed, fit for 3D printing": only when every part is watertight. */
  printable: boolean;
  /** The .glb the 3D view opens (none: only the picture). */
  glb?: string;
  downloads: { label: string; path: string; name: string; size: string }[];
}

/** What the card shows, from the stored card (an older or partial card still gives something sensible). */
export function cardFacts(m: Model3dCard): CardFacts {
  const parts = Array.isArray(m.parts) ? m.parts : [];
  const files = Array.isArray(m.files) ? m.files : [];
  const glb = files.find((f) => f.format === 'glb')?.path;
  return {
    title: `${m.name || '3D model'}${m.version > 1 ? ` · version ${m.version}` : ''}`,
    size: Array.isArray(m.size) && m.size.length >= 3 ? model3dSize(m.size, m.unit || '') : '',
    parts: `${parts.length} part${parts.length === 1 ? '' : 's'}`,
    printable: model3dPrintable(parts),
    ...(glb && { glb }),
    downloads: [
      ...files.map((f) => ({ label: MODEL3D_LABEL[f.format] ?? String(f.format).toUpperCase(), path: f.path, name: f.path.split('/').pop() ?? f.path, size: f.bytes ? fileSizeLabel(f.bytes) : '' })),
      ...(m.script ? [{ label: 'Script', path: m.script, name: m.script.split('/').pop() ?? m.script, size: '' }] : []),
    ],
  };
}

/** Can this browser draw a 3D view? (No WebGL: the card keeps the picture.) */
export function webglAvailable(doc: Pick<Document, 'createElement'> | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (!doc) return false;
  try {
    const c = doc.createElement('canvas') as HTMLCanvasElement;
    return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    return false;
  }
}
