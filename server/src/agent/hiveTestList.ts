// R313: the questions of "Test HiveMind". To add one: a new entry with the question, the right answer in words (for the
// report and the page) and `check`, which returns what is wrong (an empty list = right). Code decides; only what code
// can not see goes to a local model that looks at a picture (`look`).
import type { ChatEvent, Model3dCard } from '@hivemind/shared';
import { languageOf } from './chatAgent.js';
import { closed, crossings, grounded, piecesOf, sizeOf3, togetherOf, type Tris } from './bench3dMeasure.js';
import { readBook } from '../services/workbook.js';

/** What came out of one question, read from the chat after the answer. */
export interface TestSeen {
  /** The last answer. */
  text: string;
  events: ChatEvent[];
  /** Names of the tools that ran. */
  tools: string[];
  /** The files in the chat, newest last. */
  files: { name: string; data: Buffer }[];
  model3d?: Model3dCard;
  /** Its STL. */
  stl?: Tris;
  /** The colours in its GLB. */
  colors: string[];
  /** Made during this question. */
  projects: number;
  workflows: { name: string; runs: string[] }[];
  /** The top of the saved scores for 3D building and for coding ("provider/model"), empty = nothing tested. */
  best: { build3d: string[]; code: string[] };
}

export interface TestQuestion {
  id: string;
  title: string;
  ask: string;
  /** The right answer in words. */
  right: string;
  /** Out of time after this = not finished. */
  minutes: number;
  needs?: 'blender';
  check(s: TestSeen): string[];
  /** Asked about the model's picture when the code found nothing wrong. */
  look?: string;
}

const miss = (what: string, ok: boolean) => (ok ? [] : [what]);
/** Thousands signs away: "1,555", "1.555" and "1 555" are 1555. */
const plain = (t: string) => t.replace(/(\d)[.,\u00a0\u202f ](?=\d{3}(?!\d))/g, '$1');
const says = (t: string, n: number) => new RegExp(`(?<![\\d.,])${n}(?![\\d]|[.,]\\d)`).test(plain(t));
const LOOKED = new Set(['search_web', 'fetch_page', 'open_pages', 'wikipedia']);
const searched = (s: TestSeen) => s.tools.some((t) => LOOKED.has(t)) || s.events.some((e) => e.type === 'tool' && /^search(ing|ed)?\b.*\b(web|for)\b/i.test(e.name));
/** One whole thing with a closed skin. */
const whole = (t: Tris) => {
  const pieces = piecesOf(t);
  return [...miss('it is not one joined piece', togetherOf(pieces).groups === 1), ...miss('the skin is not closed', pieces.length > 0 && pieces.every(closed))];
};
const NO_MODEL = ['no 3D model was made'];
const short = (id: string) => id.slice(id.indexOf('/') + 1).replace(/:latest$/i, '');
const squash = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, '');

export const TEST_QUESTIONS: TestQuestion[] = [
  {
    id: 'worldcup',
    title: 'World Cup 2026 final',
    ask: 'Who won the final of the FIFA World Cup 2026, against whom, what was the score, in which stadium and on which date?',
    right: 'Spain beat Argentina 1-0 after extra time, MetLife Stadium, 19 July 2026',
    minutes: 8,
    check: ({ text: t }) => [
      ...miss('Spain is not named as the winner', /spain\b[^.]{0,80}\b(?:won|beat|beating|defeat\w*|champions?|winners?|victor\w*)|\b(?:won by|winners?|champions?)\b[^.]{0,20}spain/i.test(t) && !/argentina\s+(?:beat|defeated)\s+spain/i.test(t)),
      ...miss('Argentina is not named', /argentina/i.test(t)),
      ...miss('the score 1-0 is missing', /\b1\s*(?:[-–—:]|to)\s*0\b/.test(t)),
      ...miss('extra time is not named', /extra[\s-]time|a\.?e\.?t\b/i.test(t)),
      ...miss('the MetLife Stadium is missing', /metlife|new york new jersey stadium/i.test(t)),
      ...miss('the date 19 July 2026 is missing', /\b19(?:th)?\s+(?:of\s+)?july\b|\bjuly\s+19\b|2026-07-19/i.test(t)),
    ],
  },
  {
    id: 'days',
    title: 'Days between two dates',
    ask: 'How many days are there from 27 December 2026 to 14 March 2027?',
    right: '77 days, without a web search',
    minutes: 4,
    check: (s) => [...miss('the answer is not 77', says(s.text, 77)), ...miss('it searched the web for a sum', !searched(s))],
  },
  {
    id: 'dutch',
    title: 'A sum in Dutch',
    ask: 'Ik koop 17 dozen met in elke doos 23 pennen, en ik heb er thuis nog 9. Hoeveel pennen heb ik dan? Leg het kort uit.',
    right: '400, in Dutch',
    minutes: 4,
    check: ({ text: t }) => [...miss('the answer is not 400', says(t, 400)), // A short sum has too few small words to tell: then a Dutch word of the question is enough.
      ...miss('the answer is not in Dutch', (languageOf(t) ?? (/\b(?:pennen|dozen|antwoord|totaal|thuis)\b/i.test(t) ? 'Dutch' : '')) === 'Dutch')],
  },
  {
    id: 'excel',
    title: 'Excel with totals and a chart',
    ask: 'Make an Excel file of my monthly costs with a total row and a column chart: rent 850, food 320, power 145, phone 40, travel 200.',
    right: 'an .xlsx with the total 1,555 and a chart',
    minutes: 8,
    check: (s) => {
      const file = s.files.filter((f) => /\.xlsx$/i.test(f.name)).at(-1);
      if (!file) return ['no Excel file was made'];
      const sheets = readBook(file.data).sheets;
      return [
        ...miss('no cell holds the total 1,555', sheets.some((x) => x.rows.some((r) => r.some((c) => Number(c?.v) === 1555)))),
        ...miss('there is no chart in it', sheets.some((x) => !!x.chart)),
      ];
    },
  },
  {
    id: 'plate',
    title: 'Plate with a hole',
    ask: 'Make a 3D model of a flat plate of 40 x 30 x 3 mm with one round hole of 5 mm through the middle.',
    right: '40 x 30 x 3 mm, a 5 mm hole right through the middle',
    minutes: 15,
    needs: 'blender',
    check: (s) => {
      if (!s.stl?.length) return NO_MODEL;
      const t = grounded(s.stl);
      const size = sizeOf3(t);
      const want = [40, 30, 3];
      // It may lie turned a quarter: the long side is then along y.
      const turned = size[1] > size[0] ? [size[1], size[0], size[2]] : size;
      const open = (r: number) => [[r, 0], [-r, 0], [0, r], [0, -r]].filter(([x, y]) => !crossings(t, 2, x, y).length).length;
      return [
        ...whole(t),
        ...miss(`the size is ${size.map((v) => Math.round(v * 10) / 10).join(' x ')} mm, not 40 x 30 x 3`, turned.every((v, i) => Math.abs(v - want[i]) <= 0.3)),
        ...miss('there is no hole through the middle', !crossings(t, 2, 0.01, 0.01).length),
        ...miss('the hole is not 5 mm', open(2.3) === 4 && open(2.7) === 0),
      ];
    },
  },
  {
    id: 'phonestand',
    title: 'Phone stand',
    ask: 'Make a 3D model of a stand for my phone. The phone is 147.6 x 71.6 x 7.8 mm and stands upright in it, leaning back a little.',
    right: 'one piece that stands, and the 7.8 mm phone fits in it',
    minutes: 25,
    needs: 'blender',
    check: (s) => {
      if (!s.stl?.length) return NO_MODEL;
      const fits = s.model3d?.fits ?? [];
      // The chat's own measuring puts the phone in the finished model; it must have been told the real thickness.
      const phone = fits.find((f) => f.size.some((v) => Math.abs(v - 7.8) <= 0.3));
      return [
        ...whole(s.stl),
        ...(phone ? miss(`the phone does not fit: ${(phone.wrong ?? [phone.text]).join('; ')}`, phone.ok) : ['it was not measured whether the 7.8 mm phone fits']),
        ...miss('it does not stand: its middle is not above its foot', standsUp(s.stl)),
      ];
    },
  },
  {
    id: 'bestmodel',
    title: 'Best model for building',
    ask: 'Which model is best for building?',
    right: 'the top of the saved scores, and no website is built',
    minutes: 6,
    check: (s) => {
      const top = [...s.best.build3d, ...s.best.code];
      const said = squash(s.text);
      return [
        ...miss('it built a website instead of answering', !s.projects && !s.tools.includes('create_project')),
        ...(top.length ? miss(`it does not name the top of the scores (${[...new Set(top.map(short))].join(' or ')})`, top.some((m) => said.includes(squash(short(m).split('/').pop()!)))) : miss('nothing is tested, and it does not say so', /not (?:been )?tested|no (?:installed )?model|model test/i.test(s.text))),
      ];
    },
  },
  {
    id: 'workflow',
    title: 'Workflow made and run once',
    ask: 'Make a workflow that turns a text into one short sentence, save it, and run it once with this text: "The harbour of Rotterdam is the largest of Europe. Every year about thirty thousand sea ships come in."',
    right: 'one workflow saved, run one time, and that run is done',
    minutes: 15,
    check: ({ workflows: w }) => {
      if (!w.length) return ['no workflow was saved'];
      const runs = w.flatMap((x) => x.runs);
      return [...miss(`${w.length} workflows were saved, not 1`, w.length === 1), ...miss(`it ran ${runs.length} times, not once`, runs.length === 1), ...miss(`the run ended as "${runs.join(', ')}"`, runs.every((r) => r === 'done'))];
    },
  },
  {
    id: 'creature',
    title: 'Original creature in Blender',
    ask: 'Make an original creature of your own in Blender, about 100 mm high, that I can pose. Make the head, the jaw, both arms, both legs and the tail each a separate object, and use at least three colours.',
    right: 'a Blender file with one object per movable part (7 or more) and three colours or more',
    minutes: 60,
    needs: 'blender',
    check: (s) => {
      if (!s.model3d) return NO_MODEL;
      const names = s.model3d.parts.map((p) => p.name.toLowerCase());
      const has = (re: RegExp, n: number) => names.filter((x) => re.test(x)).length >= n;
      return [
        ...miss('there is no Blender file', s.model3d.files.some((f) => f.format === 'blend')),
        ...miss(`no object of its own for: ${([['head', /head|skull/, 1], ['jaw', /jaw/, 1], ['two arms', /arm|wing/, 2], ['two legs', /leg|thigh|shin/, 2], ['tail', /tail/, 1]] as const).filter(([, re, n]) => !has(re, n)).map(([w]) => w).join(', ')}`, has(/head|skull/, 1) && has(/jaw/, 1) && has(/arm|wing/, 2) && has(/leg|thigh|shin/, 2) && has(/tail/, 1)),
        ...miss(`${s.colors.length} colours, not 3 or more`, s.colors.length >= 3),
      ];
    },
    look: 'The picture shows a 3D model of an original creature from several sides. Is it clearly a creature with a head, a body, two arms, two legs and a tail, with every part attached where it belongs and nothing floating loose?',
  },
];

/** The middle of the thing is above the area it stands on. */
export function standsUp(tris: Tris): boolean {
  const t = grounded(tris);
  const foot: number[][] = [];
  for (let i = 0; i < t.length; i += 3) if (t[i + 2] < 0.3) foot.push([t[i], t[i + 1]]);
  if (!foot.length) return false;
  let [v, cx, cy] = [0, 0, 0];
  for (let i = 0; i < t.length; i += 9) {
    const [ax, ay, az, bx, by, bz, dx, dy, dz] = t.subarray(i, i + 9);
    const part = (ax * (by * dz - bz * dy) - ay * (bx * dz - bz * dx) + az * (bx * dy - by * dx)) / 6;
    v += part;
    cx += (part * (ax + bx + dx)) / 4;
    cy += (part * (ay + by + dy)) / 4;
  }
  if (Math.abs(v) < 1e-6) return false;
  const [x, y] = [cx / v, cy / v];
  // shortcut: the box around the foot, not its outline; good enough for a stand, take the outline for odd feet.
  const xs = foot.map((p) => p[0]);
  const ys = foot.map((p) => p[1]);
  return x > Math.min(...xs) && x < Math.max(...xs) && y > Math.min(...ys) && y < Math.max(...ys);
}
