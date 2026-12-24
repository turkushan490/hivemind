import type { ChatEvent, PictureRecipe, PictureVerdictEvent, PictureVote } from './chat.js';
import { isUnsure, votesOf } from './chat.js';

/**
 * R50: the pictures of a turn (or a whole chat) as ONE clean card: per picture its number, a short recipe name, the
 * score, ✓/✕, a short "why" only when it is wrong, and when it was made. Sorted by number; the recipe is said once
 * when every picture shares it; a wrong picture that was made again is folded under its remake (no second list).
 * Built from the stored image + verdict events, never from text a model wrote.
 */
export interface GalleryRow {
  n: number;
  path: string;
  name: string;
  /** Short recipe name ("waiIllustriousSDXL + XLBlastoiseV2 + Water-Color-Style"); left out when the card has one recipe. */
  style?: string;
  score?: number;
  /** true = passed the check, false = wrong, undefined = not checked (or not sure, see `unsure`). */
  ok?: boolean;
  /** R168: it was checked, but the check is not sure (`why` says about what). */
  unsure?: boolean;
  /** What was wrong, or what the check is not sure about, short. */
  why?: string;
  /** When it was made (ms). */
  at?: number;
  /** The picture this one was made again for (it was wrong). */
  remakeOf?: number;
  /** R73: the user's 👍/👎 (the user decides, not the check) and what was wrong. */
  vote?: PictureVote;
  voteWhy?: string;
  /** The wrong pictures this one replaced, oldest first. */
  replaced: GalleryRow[];
}

export interface PictureGallery {
  /** The recipe every picture shares (said once at the top), else undefined. */
  recipe?: string;
  rows: GalleryRow[];
}

const base = (p: string) =>
  p
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(safetensors|ckpt|pt|gguf)$/i, '');

/** "realgood/waiIllustriousSDXL_v170.safetensors" → "waiIllustriousSDXL_v170"; a LoRA's "-000007" epoch tail goes. */
export function shortModelName(p: string): string {
  return base(p).replace(/[-_]0{2,}\d+$/, '');
}

/** The short name of a recipe: checkpoint + LoRAs (no strengths, no folders). */
export function recipeName(r: PictureRecipe | undefined): string | undefined {
  if (!r?.model) return undefined;
  return [shortModelName(r.model), ...(r.loras ?? []).map((l) => shortModelName(l.name))].join(' + ');
}

/** The picture number from a file name ("picture-12.png" → 12). */
const numberOf = (name: string): number | undefined => {
  const m = name.match(/(\d+)\.\w+$/);
  return m ? Number(m[1]) : undefined;
};

const REMADE = /made again|next try|remak|another model/i;

/** Short "why" from a verdict's problems: at most 3, quotes dropped. */
export function shortWhy(problems: string[]): string {
  return problems
    .slice(0, 3)
    .map((p) => p.replace(/["“”]/g, '').trim())
    .filter(Boolean)
    .join(', ')
    .slice(0, 140);
}

/** The gallery of these events (one turn's, or every assistant turn's of a chat in order). */
export function pictureGallery(events: ChatEvent[]): PictureGallery {
  type ImageEv = Extract<ChatEvent, { type: 'image' }>;
  const images: (ImageEv & { n: number })[] = [];
  const verdicts = new Map<string, PictureVerdictEvent>();
  const seenPath = new Set<string>();
  for (const e of events) {
    if (e.type === 'image' && !seenPath.has(e.path)) {
      seenPath.add(e.path);
      images.push({ ...e, n: 0 });
    } else if (e.type === 'verdict' && e.path) verdicts.set(e.path, e); // the newest verdict of a picture wins
  }
  const votes = votesOf(events);
  let next = 1;
  for (const im of images) {
    im.n = verdicts.get(im.path)?.n ?? numberOf(im.name) ?? next;
    next = im.n + 1;
  }
  const rows = new Map<number, GalleryRow>();
  for (const im of images) {
    const v = verdicts.get(im.path);
    const style = recipeName(im.recipe);
    rows.set(im.n, {
      n: im.n,
      path: im.path,
      name: im.name,
      ...(style && { style }),
      ...(v?.score !== undefined && { score: v.score }),
      ...(v?.ok !== undefined && { ok: v.ok }),
      ...(v?.ok === false && v.problems.length > 0 && { why: shortWhy(v.problems) }),
      ...(v && isUnsure(v) && { unsure: true, why: shortWhy([...new Set(v.problems.map((p) => p.replace(/^not sure:?\s*/i, '')))]) || 'the check could not tell' }),
      ...(im.at !== undefined && { at: im.at }),
      ...(im.remakeOf !== undefined && im.remakeOf !== im.n && { remakeOf: im.remakeOf }),
      ...(votes.get(im.path) && { vote: votes.get(im.path)!.vote, ...(votes.get(im.path)!.why && { voteWhy: votes.get(im.path)!.why }) }),
      replaced: [],
    });
  }
  // Older events have no remakeOf: a wrong picture that was "made again" pairs with the next picture of the same prompt.
  const linked = new Set([...rows.values()].map((r) => r.remakeOf).filter((x): x is number => x !== undefined));
  for (const im of images) {
    const v = verdicts.get(im.path);
    if (v?.ok !== false || !REMADE.test(v.next ?? '') || linked.has(im.n) || !im.prompt) continue;
    const head = im.prompt.slice(0, 60);
    const later = images.find((o) => o.n > im.n && o.path !== im.path && !!o.prompt?.startsWith(head) && rows.get(o.n)?.remakeOf === undefined);
    if (later) {
      rows.get(later.n)!.remakeOf = im.n;
      linked.add(im.n);
    }
  }
  // Fold: each wrong picture goes under the newest remake of its chain.
  const top = (n: number, guard = 0): number => {
    const child = [...rows.values()].find((r) => r.remakeOf === n);
    return child && guard < 50 ? top(child.n, guard + 1) : n;
  };
  const folded = new Set<number>();
  for (const r of [...rows.values()].sort((a, b) => a.n - b.n)) {
    if (r.remakeOf === undefined || !rows.has(r.remakeOf)) continue;
    const old = rows.get(r.remakeOf)!;
    if (old.ok === true) continue; // a remake of a good picture (another look) stays its own row
    rows.get(top(r.n))!.replaced.push(old);
    folded.add(old.n);
  }
  for (const r of rows.values()) r.replaced.sort((a, b) => a.n - b.n);
  const all = [...rows.values()];
  const styles = new Set(all.map((r) => r.style ?? ''));
  const recipe = styles.size === 1 && all[0]?.style ? all[0].style : undefined;
  if (recipe) for (const r of all) delete r.style;
  return { ...(recipe && { recipe }), rows: all.filter((r) => !folded.has(r.n)).sort((a, b) => a.n - b.n) };
}

/** Every event of a chat's assistant turns, in order (for "list the pictures you made"). */
export function chatPictureEvents(history: { role: string; events?: ChatEvent[] }[]): ChatEvent[] {
  return history.filter((m) => m.role === 'assistant').flatMap((m) => m.events ?? []);
}

/** The rows of a gallery, flat (the shown ones and the folded wrong ones), by number. */
export function galleryAll(g: PictureGallery): GalleryRow[] {
  return g.rows.flatMap((r) => [r, ...r.replaced]).sort((a, b) => a.n - b.n);
}

/** The gallery as plain markdown (the saved answer text, the model's history, Copy): one line per picture, sorted. */
export function galleryText(g: PictureGallery): string {
  const mark = (r: GalleryRow) => (r.ok === true ? '✓' : r.ok === false ? '✕' : r.unsure ? '? not sure' : '? not checked');
  const line = (r: GalleryRow): string => {
    const voted = r.vote === 'up' ? '👍 you liked it' : r.vote === 'down' ? `👎 you did not like it${r.voteWhy ? ` (${r.voteWhy})` : ''}` : '';
    const bits = [`#${r.n}`, r.score !== undefined ? `${r.score}%` : '', mark(r), r.style ? `(${r.style})` : '', r.why ? `— ${r.why}` : '', voted].filter(Boolean);
    const folded = r.replaced.length
      ? ` · remake of #${r.replaced.map((o) => o.n).join(', #')} (${r.replaced.map((o) => `${o.score !== undefined ? `${o.score}% ` : ''}${mark(o)}${o.why ? ` ${o.why}` : ''}`).join('; ')})`
      : '';
    return `${bits.join(' ')}${folded}`;
  };
  return [...(g.recipe ? [`All made with ${g.recipe}.`] : []), ...g.rows.map((r) => `- ${line(r)}`)].join('\n');
}
