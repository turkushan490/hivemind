// R211: the AI looks at its own 3D model: from every side, close up on a part, blind ("what is this?") and against what
// was asked or the user's own picture. The look after each build only saw two small views and was told what to see.
import { runBlender } from '../services/blender.js';
import { compareOutline, cutOut, maskFromHex, OUTLINE_SIDES, outlineReport, type OutlineResult, type OutlineSide } from '../services/outline3d.js';
import type { AgentTool } from './chatAgent.js';
import { earlierOf, faultsOf, modelSlug } from './model3dTool.js';
import { stlTriangles } from '@hivemind/shared';
import { modelPieces } from './pieces3d.js';
import { notMiscounted, type ItemState } from './checklist3d.js';
import { AGAIN_QUESTION, CONFIRM_QUESTION, confirmed } from './picture3d.js';

type Pic = { data: Buffer; ext: string };
export type Check3dTool = AgentTool & { checked(m: { name: string; version: number }): boolean };

export const MAX_CHECKS_3D = 5;
export const CHECK_VIEWS = ['front', 'back', 'left', 'right', 'angle', 'angle_back', 'top', 'below'] as const;
/** The parts it can name, as shares of the height of a standing figure. */
const PARTS: Record<string, readonly [number, number]> = { head: [0.62, 1], middle: [0.3, 0.72], feet: [0, 0.32] };

export const BLIND_QUESTION =
  'These pictures show one 3D model from different sides. Nobody told you what it is. In one line: what does it look like? Then list what looks broken or odd as a shape, each line starting with "- ": parts that float or are stuck in the wrong place, limbs that are missing, doubled or bent the wrong way, holes, dents, spikes that should not be there. No such line when nothing is odd. Do not judge colours, background or render style.';
export const MATCH_QUESTION = (want: string, modelPics: number, withPicture: boolean) =>
  `The first ${modelPics} pictures show one 3D model from different sides.${withPicture ? ' The last picture is what it must look like (the pose may differ).' : ''} It should be: "${want.replace(/\s+/g, ' ').trim().slice(0, 400)}". Go through head, body, arms, legs and every other part one by one: is it there, in the right place, the right shape and size next to the rest? Start with "yes" when it is right. Otherwise at most 5 lines, the most important first, each starting with "- ": the part and what to change. Only what you can really see. Do not judge the background or the render style.`;

/** "The body is correctly shaped" is no fault: only lines that name something wrong stay. */
const WRONG = /\b(?:too|missing|lacks?|lacking|absent|wrong|odd|broken|float\w*|detached|disconnected|separate\w*|gaps?|holes?|dents?|doubled?|extra|should|needs?|add|remove|replace|not|no|without|cut|stuck|unnatural\w*|misplaced|incorrect\w*|uneven|instead|flat\w*|shorter|longer|bigger|smaller|thinner|thicker)\b/i;
const FINE = /\b(?:correctly|is correct|are correct|as (?:expected|requested|intended)|present and|appropriate\w*|well[- ]shaped|positioned naturally|no (?:issues?|faults?|problems?))\b/i;
const TURN = /\b(?:however|but|although|though|except)\b/i;
export const realFaults = (list: readonly string[]) => list.filter((f) => (FINE.test(f) && !TURN.test(f) ? false : WRONG.test(f)));
/** Loose or not is measured on the shape itself: with one closed piece "the tail floats" can not be true. */
const LOOSE = /\b(?:float\w*|detached|disconnected|not (?:connected|attached)|in mid-?air|separated)\b/i;

export function check3dTool(o: {
  chatId: string;
  lookAt: (images: (Buffer | Pic)[], question: string, signal: AbortSignal) => Promise<string>;
  request: () => string;
  photo?: Pic;
  refs?: readonly { side: OutlineSide; data: Buffer; ext: string }[];
  made: () => { name: string; version: number }[];
  /** The model of this chat the message is about, while this turn made nothing yet. */
  current?: { name: string; version: number };
  found: (faults: readonly string[], whole?: boolean, of?: { name: string; version: number }) => void;
  /** R217: the user said to go on until it is right: as many checks as it takes. */
  keep?: boolean;
  /** R287: after found(): is another version still worth it? */
  more?: () => boolean;
  /** R319: what code counted on the version that stands. */
  states?: () => readonly ItemState[] | undefined;
}): Check3dTool {
  const seen = new Set<string>();
  let n = 0;
  const key = (m: { name: string; version: number }) => `${modelSlug(m.name)}#${m.version}`;
  return {
    checked: (m) => seen.has(key(m)),
    def: {
      type: 'function',
      function: {
        name: 'check_3d_model',
        description:
          'Look at your own 3D model (its newest version) with fresh eyes: it is drawn from several sides and a vision model says what it sees and what is wrong. Use it after building and before you say it is done, and whenever you doubt a part. Without "part" it checks the whole model; with "part" it zooms in. With "question" it answers that about the model. It changes nothing: fix faults with make_3d_model.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The name of the model' },
            views: { type: 'array', items: { type: 'string', enum: [...CHECK_VIEWS] }, description: 'From where to look (at most 4)' },
            part: { type: 'string', enum: Object.keys(PARTS), description: 'Zoom in on this part of the height' },
            question: { type: 'string', description: 'One thing to look for, e.g. "do both hands have claws?"' },
          },
          required: ['name'],
        },
      },
    },
    label: (a) => `Looking at the 3D model${typeof a.part === 'string' ? ` (${a.part}, close up)` : ' from every side'}`,
    async run(a: Record<string, unknown>, signal: AbortSignal) {
      const last = o.made().at(-1) ?? o.current;
      const slug = modelSlug(typeof a.name === 'string' && a.name.trim() ? a.name : (last?.name ?? 'model'));
      if (!o.keep && n >= MAX_CHECKS_3D) return { text: `${MAX_CHECKS_3D} checks used in this turn: do not check again. Present the version that stands and say honestly what is still off.`, failed: true };
      const old = earlierOf(o.chatId, slug);
      if (!old.earlier) return { text: `There is no 3D model called "${slug}" in this chat to look at.`, failed: true };
      n++;
      const part = typeof a.part === 'string' ? PARTS[a.part] : undefined;
      const question = typeof a.question === 'string' ? a.question.trim().slice(0, 300) : '';
      const asked = Array.isArray(a.views) ? CHECK_VIEWS.filter((v) => (a.views as unknown[]).includes(v)).slice(0, 4) : [];
      const whole = !part && !question;
      const refs = whole ? (o.refs ?? []) : [];
      const views = [...new Set<string>([...(asked.length ? asked : part ? ['front', 'angle'] : ['front', 'left', 'angle', 'angle_back']), ...refs.map((r) => r.side)])].slice(0, 5);
      const r = await runBlender({ script: 'model = earlier()', formats: ['stl'], preview: false, asIs: true, views, ...old, ...(part && { zoom: part }), ...(refs.length && { refs }), signal });
      if (!r.ok) {
        if (r.kind === 'stopped') throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
        return { text: `The model could not be drawn for the check (${r.error}). Do not say it was checked.`, failed: true };
      }
      const pics = views.flatMap((v) => r.sides?.find((s) => s.side === v)?.png ?? []).slice(0, 4);
      if (!pics.length) return { text: 'There are no pictures of the model: do not say it was checked.', failed: true };
      const ask = async (images: (Buffer | Pic)[], q: string) =>
        (await o.lookAt(images, q, signal).catch((e: unknown) => {
          if (signal.aborted) throw e;
          return '';
        })).trim();
      const seenFrom = `Looked at ${slug} from: ${views.join(', ')}${part ? ` (close up: ${String(a.part)})` : ''}.`;
      if (question) {
        const said = await ask(pics, `These pictures show one 3D model from different sides. Answer only from what you see, and say when you cannot tell: ${question}`);
        return said ? { text: `${seenFrom}\nAnswer: ${said.slice(0, 800)}` } : { text: 'The vision model gave no answer: do not say it was checked.', failed: true };
      }
      const blind = await ask(pics, BLIND_QUESTION);
      const images = o.photo ? [...pics, o.photo] : pics;
      const said = await ask(images, MATCH_QUESTION(o.request() || slug, pics.length, !!o.photo));
      if (!blind && !said) return { text: 'The vision model gave no answer: do not say it was checked.', failed: true };
      const odd = blind.split('\n').flatMap((l) => /^\s*[-*•]\s+(.{3,})$/.exec(l)?.[1]?.trim().slice(0, 200) ?? []).slice(0, 4);
      const pieces = r.files.stl ? modelPieces(stlTriangles(r.files.stl)) : undefined;
      let faults = notMiscounted(realFaults([...(said ? faultsOf(said, 5) : []), ...odd]), o.states?.()).filter((f) => !(pieces?.count === 1 && LOOSE.test(f)));
      // Asked twice: a fault that is not really there would send it back to break a good part.
      if (faults.length) {
        const again = o.photo
          ? CONFIRM_QUESTION(faults, pics.length)
          : AGAIN_QUESTION(faults);
        faults = confirmed(faults, await ask(images, again));
      }
      const outline: OutlineResult[] = [];
      for (const px of r.refPixels ?? []) {
        const mask = r.sides?.find((s) => s.side === px.side)?.mask;
        if (!mask || !(OUTLINE_SIDES as readonly string[]).includes(px.side)) continue;
        const res = compareOutline(maskFromHex(mask), cutOut(px.rgba, px.w, px.h), px.side as OutlineSide);
        if (res) outline.push(res);
      }
      if (last && modelSlug(last.name) === slug) {
        if (whole) seen.add(key(last));
        o.found(faults, whole, last);
      }
      const first = blind.split('\n').find((l) => l.trim() && !/^\s*[-*•]/.test(l))?.trim().slice(0, 250);
      return {
        text: [
          seenFrom,
          ...(first ? [`Somebody who was not told what it is says: "${first}". If that is not what the user asked for, the main shape is wrong: fix that first.`] : []),
          faults.length ? `Really wrong (looked at twice):\n${faults.map((f) => `- ${f}`).join('\n')}\n${whole && o.more && !o.more() ? `These are no reason for another version (seen before, or enough versions were made). Do NOT call make_3d_model again: present ${slug} version ${last?.version ?? ''} and say in one sentence what may still be off.` : `Fix the biggest ones together with make_3d_model and change_of "${slug}".`}` : 'No faults that hold up on a second look.',
          ...(pieces ? [`Measured: ${pieces.count === 1 ? 'one closed piece, nothing is loose' : `${pieces.count} separate pieces (right for a figure with joints)`}.`] : []),
          ...outlineReport(outline),
        ].join('\n'),
      };
    },
  };
}
