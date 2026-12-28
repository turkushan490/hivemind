// R157: the logic of the 3D model card (kept apart from React so it can be tested).
import type { ChatEvent, Model3dCard, Model3dPrintState } from '@hivemind/shared';
import { fileSizeLabel, MODEL3D_LABEL, model3dFitsLine, model3dPrintState, model3dSize, model3dSizesLine } from '@hivemind/shared';
import { view3dFormat } from './model3dView';

/** R159: the chat a data path belongs to ("chats/<id>/…"), or '' for anything else. */
export const chatIdOfPath = (path: string) => /^chats\/([\w-]{1,64})\//.exec(String(path ?? ''))?.[1] ?? '';

/** R159: every 3D card in a chat's messages (for the "v1 | v2 | v3" switch), in order. */
export const chatModels = (messages: readonly { events?: readonly ChatEvent[] }[]): Model3dCard[] => turnModels(messages.flatMap((m) => m.events ?? []));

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
  /** R172: "fit for 3D printing" only when every part is closed and no piece hangs in the air. */
  print: { state: Model3dPrintState; text: string; title: string };
  /** The .glb the 3D view opens (none: only the picture). */
  glb?: string;
  /** R159: view = the chat's 3D view opens it (STL, GLB, OBJ, 3MF); bytes for the "too big" check. */
  downloads: { label: string; path: string; name: string; size: string; title: string; view: boolean; bytes?: number }[];
  /** R158: "Asked vs made: 90 mm high → 90 ✓ · …" ('' when no size was asked: older cards too). */
  asked: string;
  /** R289: "Fits: iPhone 16 147.6 x 71.6 x 7.8 OK" ('' when it holds nothing). */
  fits: string;
  /** R158: "Not checked by code: wall 2 mm · …" ('' when none). */
  unchecked: string;
  /** R158: the size is an assumption (no size was given). */
  assumed: boolean;
}

function printFacts(m: Model3dCard): CardFacts['print'] {
  const state = model3dPrintState(m);
  const n = m.pieces?.floating?.length ?? 0;
  const count = m.pieces?.count ?? 0;
  if (state === 'floating') return { state, text: `⚠ ${n} loose piece${n === 1 ? '' : 's'} in the air: not ready for 3D printing`, title: `Hanging loose: ${m.pieces!.floating.join(', ')}` };
  if (state === 'open') return { state, text: '⚠ not closed: check before 3D printing', title: 'Not every part is watertight' };
  // R289: closed is not the same as good: a stand the phone falls out of is not ready to print.
  if (m.fits?.some((f) => !f.ok)) return { state: 'closed', text: 'closed, but not right yet: see what does not fit', title: 'Every part is watertight (closed), but what it has to hold does not fit' };
  if (state === 'ready') return { state, text: `✓ closed, ${count > 1 ? `${count} separate pieces` : 'one piece'}, fit for 3D printing`, title: 'Every part is watertight (closed) and nothing hangs in the air' };
  return m.pieces
    ? { state, text: `closed, ${count} separate pieces: lay them flat before 3D printing`, title: 'Every part is watertight (closed); a separate object is drawn above the ground' }
    : { state, text: 'closed (loose pieces not checked)', title: 'Every part is watertight (closed); whether all parts are attached was not measured' };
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
    print: printFacts(m),
    ...(glb && { glb }),
    downloads: [
      ...files.map((f) => {
        const name = f.path.split('/').pop() ?? f.path;
        // R158: an STL has no unit: the card says it is in millimetres (only cards that know it).
        return {
          label: MODEL3D_LABEL[f.format] ?? String(f.format).toUpperCase(),
          path: f.path,
          name,
          size: f.bytes ? fileSizeLabel(f.bytes) : '',
          title: `Download ${name}${f.format === 'stl' && m.stlMm ? ' (in mm)' : ''}`,
          view: !!view3dFormat(f.path),
          ...(typeof f.bytes === 'number' && { bytes: f.bytes }),
        };
      }),
      // R186: a model made from a picture has its recipe (picture, quality, seed, height) instead of a script.
      ...(m.script ? [{ label: m.mesh ? 'Recipe' : 'Script', path: m.script, name: m.script.split('/').pop() ?? m.script, size: '', title: `Download ${m.script.split('/').pop() ?? m.script}`, view: false }] : []),
    ],
    asked: (() => {
      const line = model3dSizesLine(m.sizes);
      return line ? `Asked vs made: ${line}` : '';
    })(),
    fits: (() => {
      const line = model3dFitsLine(m.fits);
      return line ? `Fits: ${line}` : '';
    })(),
    unchecked: Array.isArray(m.unchecked) && m.unchecked.length ? `Not checked by code: ${m.unchecked.filter((x) => typeof x === 'string').join(' · ')}` : '',
    assumed: m.sizeAssumed === true,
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
