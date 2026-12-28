// R186: make_3d_from_picture — a figure, animal, character or any organic thing as a real textured mesh, made from a
// picture on the owner's ComfyUI (TRELLIS.2; several views: Pixal3D). make_3d_model (blocks / Sculta) stays for
// technical parts with exact sizes; the AI picks by the tool descriptions, no word list decides.
// Without a picture a clean one is made first with the chat's own picture tool (one subject, whole, plain background,
// three-quarter view, neutral pose) and checked. "Improve it" makes a new version (the picture changed with the picture
// tool, or a new seed at "good" quality) and code lets a vision model compare old and new against the source picture:
// the new one is only kept when it is better, otherwise the old one stays and the answer says so.
// R195: a figure gets its four sides first (front, left, back, right: the picture tool changes the picture and keeps the
// subject), each checked by a vision model (which side, same character, whole); a wrong side is made once more and then
// left out. Sides given by number are checked the same way, so loose poses never go in as sides. The AI may stop after
// the sides to let the user approve them (use_sides then builds from them). Two or more good sides: Pixal3D, else
// TRELLIS.2. The result is compared per side with its picture (one automatic second try with another seed when a side
// is bad, the better one kept) and made print ready in Blender (closed, flat base, thin parts, split to fit the bed).
import type { Chat, Model3dCard } from '@hivemind/shared';
import { CHAT_FILE_MAX } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { listChatFolder, saveInChatFolder } from '../services/chatFolder.js';
import { safePath } from '../services/files.js';
import { meshFacts, printLines, stlFacts, type MeshFacts } from '../services/mesh3dGlb.js';
import { newSeed, VIEWS, type Mesh3dQuality, type Mesh3dRun, type Pic, type ViewKey } from '../services/mesh3d.js';
import { printReadyLines, printReadyShort, type PrintReady, type PrintReadyDone } from '../services/printReady.js';
import { figurePicturePrompt, readSideCheck, readSideCompare, RENDER_OF, sideCheckQuestion, sideCompareLine, sideCompareQuestion, sidePrompt, SIDES, sideVerdict, usableSides, type Side } from '../services/turnaround.js';
import type { AgentTool } from './chatAgent.js';
import { modelSlug } from './model3dTool.js';

export const DEFAULT_HEIGHT_MM = 100;

type Views = { front: Pic; left?: Pic; back?: Pic; right?: Pic };

/** What is stored next to every version (`<slug>.mesh.json`): how it was made, so a change can start from it. */
export interface MeshRecipe {
  route: 'picture';
  /** The copy of the source picture in this version's folder. */
  picture: string;
  /** Extra views (Pixal3D), copies in the folder. */
  views?: Partial<Record<'left' | 'back' | 'right', string>>;
  prompt?: string;
  change?: string;
  quality: Mesh3dQuality;
  seed: number;
  heightMm: number;
  heightAssumed?: boolean;
  /** The rendered views of the made model (front first). */
  renders?: Partial<Record<ViewKey, string>>;
}

/** R195: the checked sides of a figure, waiting for the user's yes (`3d/<slug>-sides/sides.json`). */
export interface SidesRecord {
  subject?: string;
  sides: Partial<Record<Side, string>>;
  leftOut?: Partial<Record<Side, string>>;
}

export interface Mesh3dToolOpts {
  user: { id: string };
  chat: Pick<Chat, 'id' | 'lock'>;
  /** The chat's pictures by number ("picture 3"). */
  chatPictures: () => readonly { n: number; path: string; prompt?: string }[];
  /** R199: found reference pictures: the given number(s), else what the user ticked; tickedOnly: nothing when they ticked none. */
  references?: (numbers?: unknown, tickedOnly?: boolean) => { subject: string; pics: { n: number; data: Buffer; ext: string }[] } | undefined;
  /** R295: the model this turn builds in Blender: never replaced by one from a picture in the same turn. */
  inBlender?: () => { name: string; version: number } | undefined;
  /** Reads a chat file the owner may see (default: from the data folder). */
  readPicture?: (path: string) => Pic | undefined;
  /** Makes the mesh on ComfyUI (under the GPU lock and queue of pictures). */
  run: (o: { picture?: Pic; views?: Views; quality: Mesh3dQuality; seed?: number; signal: AbortSignal; onStatus: (t: string) => void }) => Promise<Mesh3dRun>;
  /** The chat's picture tool: one picture from a prompt (reference = change that picture, keep the subject). */
  makePicture?: (o: { prompt: string; reference?: Pic; signal: AbortSignal; onStatus: (t: string) => void }) => Promise<{ path: string } | undefined>;
  /** The existing picture check (undefined result: it could not check). */
  checkPicture?: (path: string, subject: string, signal: AbortSignal) => Promise<{ ok: boolean; why: string } | undefined>;
  /** A vision model answers about pictures (absent: nobody looks or compares, and that is said). */
  lookAt?: (images: Pic[], question: string, signal: AbortSignal) => Promise<string>;
  /** R195: print finishing in Blender (absent: Blender is not here, the raw STL is given and that is said). */
  printReady?: (o: { model: { data: Buffer; ext: 'glb' }; heightMm: number; signal: AbortSignal }) => Promise<PrintReady>;
  onStatus?: (t: string) => void;
}

/** The framing that makes a picture good for 3D (added by code to the subject the AI names). */
export const PICTURE_FOR_3D = (subject: string) =>
  `${subject.replace(/\s+/g, ' ').trim().slice(0, 600)}. One single subject, the whole subject in the picture from top to bottom, centred, three-quarter front view, neutral standing pose, plain light grey background, soft even light, no other objects, no text, no shadow on the ground.`;

/** The vision question for old against new. Code reads only the last "BETTER:" line. */
export const COMPARE_QUESTION = (change: string, views: number) =>
  `Picture 1 is the picture a 3D model must look like. Picture${views > 1 ? `s 2-${1 + views}` : ' 2'} show${views > 1 ? '' : 's'} the OLD 3D model, picture${views > 1 ? `s ${2 + views}-${1 + 2 * views}` : ' 3'} the NEW one (renders of the textured model).${
    change ? ` The user asked for this change: "${change.replace(/\s+/g, ' ').trim().slice(0, 300)}".` : ' The user asked to make it better.'
  } Compare OLD and NEW against picture 1, one line each, saying OLD, NEW or SAME:
1. ${change ? 'the asked change is there' : 'overall likeness to picture 1'}
2. shape and proportions
3. every part present (head, limbs, tail, ears, accessories), none missing or merged
4. no extra blobs, holes, spikes or melted areas
5. surface detail and texture/colours
Last line exactly one of: "BETTER: NEW", "BETTER: OLD", "BETTER: SAME".`;

export const LIKENESS_QUESTION = (subject: string) =>
  `Picture 1 is the picture a 3D model was made from${subject ? ` (${subject.slice(0, 200)})` : ''}. Picture 2 is a render of the made 3D model. In two short sentences: does the model look like the thing in picture 1, and what is clearly wrong or missing (or "nothing")? Start with "yes" or "no".`;

/** The verdict of a comparison: only an explicit "BETTER:" line counts (the last one). */
export function betterOf(said: string): 'new' | 'old' | 'same' | undefined {
  const all = [...String(said ?? '').matchAll(/BETTER:\s*\**\s*(NEW|OLD|SAME)\b/gi)];
  const last = all[all.length - 1]?.[1]?.toLowerCase();
  return last === 'new' || last === 'old' || last === 'same' ? last : undefined;
}

/** Every version folder of a model in the chat (Sculta or mesh): chats/<id>/3d/<slug>-v<n>/… */
export function versionsOf(chatId: string, slug: string): { version: number; recipe?: string; script?: string }[] {
  const by = new Map<number, { version: number; recipe?: string; script?: string }>();
  for (const f of listChatFolder(chatId)) {
    const m = /\/3d\/([a-z0-9-]+)-v(\d+)\/([^/]+)$/.exec(f.path);
    if (!m || m[1] !== slug) continue;
    const v = Number(m[2]);
    const e = by.get(v) ?? { version: v };
    if (m[3].endsWith('.mesh.json')) e.recipe = f.path;
    if (/\.(?:sculta|py)$/.test(m[3])) e.script = f.path;
    by.set(v, e);
  }
  return [...by.values()].sort((a, b) => a.version - b.version);
}

/** The highest version number of a model, whatever made it (0: none). */
export const lastVersion = (chatId: string, slug: string) => {
  try {
    return versionsOf(chatId, slug).at(-1)?.version ?? 0;
  } catch {
    return 0;
  }
};

const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(safePath(path), 'utf8')) as T;
  } catch {
    return undefined;
  }
};
const readFile = (path: string): Pic | undefined => {
  try {
    return { data: readFileSync(safePath(path)), ext: (/\.(\w+)$/.exec(path)?.[1] ?? 'png').toLowerCase() };
  } catch {
    return undefined;
  }
};

/** R195: the sides waiting for approval of a model in this chat, or undefined. */
export function sidesOf(chatId: string, slug: string): { path: string; record: SidesRecord } | undefined {
  try {
    const f = listChatFolder(chatId).find((x) => x.path.endsWith(`/3d/${slug}-sides/sides.json`));
    const record = f ? readJson<SidesRecord>(f.path) : undefined;
    return f && record && record.sides && typeof record.sides === 'object' ? { path: f.path, record } : undefined;
  } catch {
    return undefined;
  }
}

/** The checked side pictures of a model name in this chat, for the Blender builder to measure against (only files in the chat's own 3D folders). */
export function sidePictures(chatId: string, slug: string): { side: Side; data: Buffer; ext: string }[] {
  const sides = sidesOf(chatId, slug)?.record.sides;
  if (!sides) return [];
  return SIDES.flatMap((side) => {
    const path = sides[side];
    if (typeof path !== 'string' || !path.startsWith(`chats/${chatId}/3d/`) || path.split('/').includes('..')) return [];
    const pic = readFile(path);
    return pic ? [{ side, ...pic }] : [];
  });
}

/** The mesh models of a chat (newest version of each), for the system note. */
export function chatMeshModels(chatId: string): { slug: string; version: number; recipe: MeshRecipe }[] {
  const latest = new Map<string, { slug: string; version: number; path: string }>();
  try {
    for (const f of listChatFolder(chatId)) {
      const m = /\/3d\/([a-z0-9-]+)-v(\d+)\/[^/]+\.mesh\.json$/.exec(f.path);
      if (m && (latest.get(m[1])?.version ?? 0) < Number(m[2])) latest.set(m[1], { slug: m[1], version: Number(m[2]), path: f.path });
    }
  } catch {
    /* no folder */
  }
  return [...latest.values()].flatMap((x) => {
    const recipe = readJson<MeshRecipe>(x.path);
    return recipe ? [{ slug: x.slug, version: x.version, recipe }] : [];
  });
}

/** R195: sides made in this chat that no model was built from yet (waiting for the user's yes). */
function waitingSides(chatId: string): string[] {
  try {
    const built = new Set(chatMeshModels(chatId).map((m) => m.slug));
    return listChatFolder(chatId).flatMap((f) => {
      const m = /\/3d\/([a-z0-9-]+)-sides\/sides\.json$/.exec(f.path);
      return m && !built.has(m[1]) ? [m[1]] : [];
    });
  } catch {
    return [];
  }
}

/** What the agent reads in a turn where make_3d_from_picture is offered. */
export function mesh3dNote(chatId: string): string {
  const models = chatMeshModels(chatId).slice(-3);
  const waiting = waitingSides(chatId).slice(-3);
  return `\nPICTURE TO 3D (make_3d_from_picture): it turns pictures into a textured mesh with ComfyUI (a few minutes on the GPU) and makes it print ready in Blender. Use it for a figure, animal or character that must look like pictures (give figure: true: code makes and checks its four sides first), when the user sends or points at a picture to make a model from, or for something simple that does not have to be precise. Sizes, parts that fit and technical things are make_3d_model (Blender script). When the user names Blender or ComfyUI, that decides. For a character you just made up yourself, set show_sides_first so the user approves the sides; when the user already said to make the model of these pictures, go on without it.${
    waiting.length ? `\nSIDES WAITING FOR THE USER'S YES (build with make_3d_from_picture, the same name and use_sides: true): ${waiting.join(', ')}` : ''
  }${
    models.length
      ? `\nMESH MODELS IN THIS CHAT (to improve one: make_3d_from_picture with change_of = its name, and "change" when the user names what to change; code compares old and new and keeps the better):\n${models.map((m) => `- ${m.slug} (version ${m.version}, ${m.recipe.quality}, height ${m.recipe.heightMm} mm${m.recipe.views ? ', from several sides' : ''}${m.recipe.prompt ? `, of: ${m.recipe.prompt.slice(0, 120)}` : ''})`).join('\n')}`
      : ''
  }`;
}

export type Mesh3dAgentTool = AgentTool & { made(): { name: string; version: number }[] };

const clampHeight = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 5 && v <= 2000 ? Math.round(v * 10) / 10 : undefined);
const noThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
export const MAX_MESH_RUNS = 3;
const fileExt = (x: string) => (x === 'jpeg' ? 'jpg' : /^(png|jpg|webp)$/.test(x) ? x : 'png');
const stopped = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

/** make_3d_from_picture for one turn. */
export function mesh3dTool(o: Mesh3dToolOpts): Mesh3dAgentTool {
  const made: { name: string; version: number }[] = [];
  let runs = 0;
  const read = (path: string) => o.readPicture?.(path) ?? readFile(path);
  // A recipe is a file in the chat's folder: the paths in it are only followed inside this chat's 3D folders.
  const own = (path: unknown): path is string => typeof path === 'string' && path.startsWith(`chats/${o.chat.id}/3d/`) && !path.split('/').includes('..');
  const readOwn = (path: unknown) => (own(path) ? read(path) : undefined);
  return {
    made: () => made.slice(),
    def: {
      type: 'function',
      function: {
        name: 'make_3d_from_picture',
        description:
          'Make a textured 3D model (GLB + print-ready STL) from pictures with ComfyUI, finished for printing in Blender (one closed solid, flat base, thin parts thickened, split with pins when bigger than the bed). Use it for a figure, animal or character that must look like pictures: give figure: true, and code first makes its front, left, back and right side with the picture tool, checks every side with a vision model, and builds from all good sides. Also for a picture the user sends or points at, or a simple model that does not have to be precise. Give "picture" (a picture number from this chat), "views" (picture numbers of the sides; each is checked, loose poses are left out) or "prompt" (what the thing is: a clean picture of it is made first). show_sides_first: stop after the sides so the user can approve them (do this for a character you made up yourself); then use_sides: true builds from them. Takes a few minutes on the GPU. Use make_3d_model (Blender script) instead for sizes, parts that fit, technical things and clean shapes. When the user names Blender or ComfyUI, that decides. To improve a model made with this tool give change_of (its name) and, when the user names what to change, "change"; code compares the new version with the old one and keeps the better one.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short name of the model, e.g. "dragon"' },
            picture: { type: 'number', description: 'The number of a picture in this chat to make the model from' },
            ...(o.references && { reference: { type: 'number', description: 'Instead of picture: the number of a found reference picture (on the card in this chat) the model must look like' } }),
            views: {
              type: 'object',
              description: 'Optional: pictures of the SAME thing from its sides (picture numbers); front is needed. Each is checked: a picture that is not that side is left out',
              properties: { front: { type: 'number' }, left: { type: 'number' }, back: { type: 'number' }, right: { type: 'number' } },
            },
            prompt: { type: 'string', description: 'Without a picture: what the thing is and looks like (a picture is made first)' },
            figure: { type: 'boolean', description: 'true for a figure, animal or character: its four sides are made from the one picture and checked first' },
            show_sides_first: { type: 'boolean', description: 'With figure: only make and check the sides, show them, and stop so the user can say yes' },
            use_sides: { type: 'boolean', description: 'Build from the sides made earlier for this name (after the user approved them)' },
            height_mm: { type: 'number', description: 'Height of the printed model in mm (default 100)' },
            quality: { type: 'string', enum: ['draft', 'good'], description: 'draft: quicker; good: more detail, slower (default: good for a figure or an improvement, draft for another new model)' },
            change_of: { type: 'string', description: 'Optional: the name of an earlier model in this chat that this one improves' },
            change: { type: 'string', description: 'With change_of: what to change, e.g. "give it longer ears"' },
          },
          required: ['name'],
        },
      },
    },
    label: (a) => `Making a 3D model from a picture${typeof a.name === 'string' && a.name.trim() ? ` of ${a.name.trim().slice(0, 40)}` : ''}`,
    run: async (a, signal) => {
      const say = (t: string) => o.onStatus?.(t);
      const soft = <T>(p: Promise<T>) =>
        p.catch((e) => {
          if (signal.aborted) throw e;
          return undefined;
        });
      if (runs >= MAX_MESH_RUNS) return { text: `make_3d_from_picture ran ${MAX_MESH_RUNS} times in this turn already. STOP: show what was made and let the user say what to change.`, failed: true };
      const changeOf = typeof a.change_of === 'string' && a.change_of.trim() ? modelSlug(a.change_of) : '';
      let slug = changeOf || modelSlug(a.name);
      let before = versionsOf(o.chat.id, slug);
      // R295: version 10 was built in Blender from the user's picture; version 11 under the same name was a drawn picture made
      // into 3D: another style, another figure. One way of making per model name, and no swap halfway a turn.
      const now = o.inBlender?.();
      if (now) return { text: `NOT DONE. ${now.name} is being built in Blender in this turn (version ${now.version} stands). A model from a picture is a different figure in a different style, no repair of it. Show version ${now.version}, say honestly what is still wrong with it, and ask whether the user wants to go on in Blender or wants a separate model made straight from the picture.`, failed: true };
      const last = before.at(-1);
      if (last?.script && !last.recipe) {
        if (changeOf) return { text: `${slug} version ${last.version} was built in Blender: change it with make_3d_model (change_of). A model from a picture is a new, different figure: only when the user wants that, call this tool without change_of.`, failed: true };
        slug = modelSlug(`${slug}-from-picture`);
        before = versionsOf(o.chat.id, slug);
      }
      const prevMesh = [...before].reverse().find((x) => x.recipe);
      const prev = prevMesh?.recipe ? readJson<MeshRecipe>(prevMesh.recipe) : undefined;
      if (changeOf && !before.length) return { text: `There is no 3D model "${changeOf}" in this chat. Leave change_of out for a new model.`, failed: true };
      const change = typeof a.change === 'string' ? a.change.trim().slice(0, 600) : '';
      const prompt = typeof a.prompt === 'string' ? a.prompt.trim().slice(0, 800) : '';
      const subject = prompt || String(a.name ?? '').trim().slice(0, 200);
      const figure = a.figure === true && !changeOf;
      const pics = o.chatPictures();
      const byNumber = (n: unknown) => (typeof n === 'number' ? pics.find((p) => p.n === n) : undefined);
      // R295: "picture 7" of a chat that made no pictures is number 7 on the card with the found ones.
      const refNumber = (n: unknown): Pic | undefined => {
        const r = typeof n === 'number' && !byNumber(n) ? o.references?.(n)?.pics.find((x) => x.n === n) : undefined;
        return r && { data: r.data, ext: r.ext };
      };
      const picked = () => {
        const r = o.references?.(undefined, true)?.pics.map((x) => x.n);
        return r?.length ? ` The user picked reference picture ${r.join(', ')}: use "reference": ${r[0]}.` : '';
      };
      const numbered = (n: unknown): { n: number; from: string; pic?: Pic } | undefined => {
        const p = byNumber(n);
        if (p) return { n: p.n, from: `picture ${p.n}`, pic: read(p.path) };
        const pic = refNumber(n);
        return pic && { n: n as number, from: `reference picture ${n as number}`, pic };
      };
      // The source: approved sides, several views, a chat picture, the earlier version's picture, or one made now.
      let source: Pic | undefined;
      let sourceFrom = '';
      let views: Views | undefined;
      let sideNote = '';
      const sidePaths: Partial<Record<Side, string>> = {};
      const leftOut: Partial<Record<Side, string>> = {};
      const seeSide = async (side: Side, ref: Pic, pic: Pic) => {
        const said = await soft(o.lookAt!([ref, pic], sideCheckQuestion(side, subject), signal));
        return said === undefined ? { ok: false, why: 'the vision model gave no answer' } : sideVerdict(side, readSideCheck(said));
      };
      // R195: sides the user approved earlier (made by this tool, stored in this chat's own 3D folder).
      if (a.use_sides === true) {
        const rec = sidesOf(o.chat.id, slug);
        if (!rec) return { text: `There are no sides of "${slug}" waiting in this chat. Make them with figure: true (and show_sides_first), or leave use_sides out.`, failed: true };
        const got: Partial<Record<Side, { ok: boolean; pic: Pic }>> = {};
        for (const s of SIDES) {
          const pic = readOwn(rec.record.sides[s]);
          if (pic) {
            got[s] = { ok: true, pic };
            sidePaths[s] = rec.record.sides[s]!;
          }
        }
        if (!got.front) return { text: `The front side of "${slug}" is gone; make the sides again with figure: true.`, failed: true };
        const u = usableSides(got);
        source = got.front.pic;
        views = u.views;
        sourceFrom = `the approved sides (${u.good.join(', ')})`;
        Object.assign(leftOut, rec.record.leftOut ?? {});
      }
      const v = !source && a.views && typeof a.views === 'object' ? (a.views as Record<string, unknown>) : undefined;
      const frontPic = v ? numbered(v.front) : undefined;
      if (frontPic) {
        const front = frontPic.pic;
        if (front) {
          const given: Partial<Record<Side, { ok: boolean; pic: Pic; n: number }>> = { front: { ok: true, pic: front, n: frontPic.n } };
          for (const side of ['left', 'back', 'right'] as const) {
            const p = numbered(v![side]);
            const data = p?.pic;
            if (p && data) given[side] = { ok: true, pic: data, n: p.n };
          }
          source = front;
          if (o.lookAt) {
            // R195: every picture given as a side is checked: a loose pose is never passed on as a side.
            for (const side of SIDES) {
              const g = given[side];
              if (!g) continue;
              say(`Checking picture ${g.n} as the ${side}…`);
              const verdict = await seeSide(side, front, g.pic);
              if (!verdict.ok) {
                g.ok = false;
                leftOut[side] = `picture ${g.n}: ${verdict.why}`;
              }
            }
            const u = usableSides(given);
            views = u.views;
            sourceFrom = u.views ? `${frontPic.from} and its checked sides (${u.good.join(', ')})` : frontPic.from;
          } else {
            views = { front };
            for (const s of ['left', 'back', 'right'] as const) if (given[s]) views[s] = given[s]!.pic;
            sourceFrom = `${frontPic.from} and its other views`;
            if (Object.keys(views).length > 1) sideNote = 'The pictures given as sides were NOT checked (no vision model here): say so.';
            else views = undefined;
          }
        }
      }
      if (!source && typeof a.picture === 'number') {
        const p = numbered(a.picture);
        if (!p) return { text: `There is no picture ${a.picture} in this chat${pics.length ? ` (it has ${pics.map((x) => x.n).join(', ')})` : ''}.${picked()}`, failed: true };
        source = p.pic;
        sourceFrom = p.from;
      }
      // R199: a found reference picture: the named one, or the first the user ticked (never one nobody chose).
      if (!source && !changeOf) {
        const found = o.references?.(a.reference, typeof a.reference !== 'number');
        const pic = found?.pics[0];
        if (typeof a.reference === 'number' && !pic) return { text: `Reference picture ${a.reference} is not one to use here.${picked()}`, failed: true };
        if (pic) {
          source = { data: pic.data, ext: pic.ext };
          sourceFrom = `reference picture ${pic.n} of ${found.subject}`;
        }
      }
      const oldSource = prev ? readOwn(prev.picture) : undefined;
      if (!source && changeOf && oldSource) {
        source = oldSource;
        sourceFrom = `the picture of ${slug} version ${prevMesh!.version} (new seed)`;
        // An asked change goes into the picture first (the picture tool keeps the subject and changes only that).
        let edited = false;
        if (change && o.makePicture) {
          say(`Changing the picture of ${slug}: ${change.slice(0, 80)}`);
          const pic = await soft(o.makePicture({ prompt: `${change}. Keep everything else the same: the same subject, pose, view and plain background.`, reference: oldSource, signal, onStatus: say }));
          const data = pic ? read(pic.path) : undefined;
          if (data) {
            source = data;
            edited = true;
            sourceFrom = `the picture of version ${prevMesh!.version}, changed: ${change.slice(0, 120)}`;
          }
        }
        // R195: the same sides again (new seed) when the picture itself did not change.
        if (!edited && prev?.views) {
          const sides: Views = { front: oldSource };
          for (const s of ['left', 'back', 'right'] as const) {
            const pic = readOwn(prev.views[s]);
            if (pic) sides[s] = pic;
          }
          if (Object.keys(sides).length > 1) {
            views = sides;
            sourceFrom += ', with its sides';
          }
        }
      }
      let pictureNote = '';
      if (!source) {
        // R207: found pictures are on the user's screen: never a self-made one instead.
        if (o.references?.()) return { text: 'The user has reference pictures on their screen: build from one of those with "reference": number, not from a picture you make up. When it is unclear which one, ask.', failed: true };
        const what = prompt || (changeOf ? '' : String(a.name ?? '').trim());
        if (!what || !o.makePicture) return { text: o.makePicture ? 'Give "picture" (a picture number from this chat) or "prompt" (what the thing is).' : 'No picture tool here: give "picture", a picture number from this chat.', failed: true };
        // A clean picture first: one subject, whole, plain background. Checked; one more try when the check says no.
        for (let attempt = 1; attempt <= 2 && !source; attempt++) {
          say(attempt === 1 ? `Making a picture of ${what.slice(0, 60)} to build the 3D model from…` : 'Making the picture again…');
          const pic = await o.makePicture({ prompt: figure ? figurePicturePrompt(what) : PICTURE_FOR_3D(what), signal, onStatus: say });
          if (!pic) break;
          const check = o.checkPicture ? await soft(o.checkPicture(pic.path, what, signal)) : undefined;
          if (check && !check.ok && attempt === 1) {
            pictureNote = `The first picture did not pass the picture check (${check.why}); a second one was made.`;
            continue;
          }
          source = read(pic.path);
          sourceFrom = `a picture made for it (${pic.path.split('/').pop()})`;
          pictureNote = [pictureNote, check ? (check.ok ? 'The picture check passed it.' : `The picture check still had doubts (${check.why}); it was used anyway.`) : 'The picture was not checked (no picture check here).'].filter(Boolean).join(' ');
        }
        if (!source) return { text: 'The picture to build the 3D model from could not be made. Tell the user honestly.', failed: true };
      }
      const src: Pic = source;
      // R195: a figure from one picture: its four sides, made with the picture tool and checked one by one.
      if (figure && !views && a.use_sides !== true) {
        if (!o.makePicture || !o.lookAt) {
          sideNote = `No sides were made: ${!o.makePicture ? 'there is no picture tool here' : 'there is no vision model here to check them'}, so it is built from the one picture.`;
        } else {
          const got: Partial<Record<Side, { ok: boolean; pic: Pic }>> = {};
          if ((await seeSide('front', src, src)).ok) got.front = { ok: true, pic: src };
          for (const [i, side] of SIDES.entries()) {
            if (got[side]) {
              say(`Sides ${i + 1} of 4: the picture already shows the front`);
              continue;
            }
            for (let attempt = 1; attempt <= 2; attempt++) {
              say(`Sides ${i + 1} of 4: making the ${side}${attempt > 1 ? ' again' : ''}…`);
              const pic = await soft(o.makePicture({ prompt: sidePrompt(side, subject), reference: src, signal, onStatus: say }));
              const data = pic ? read(pic.path) : undefined;
              if (!data) {
                leftOut[side] = 'the picture could not be made';
                break;
              }
              const verdict = await seeSide(side, src, data);
              if (verdict.ok || attempt === 2) {
                got[side] = { ok: verdict.ok, pic: data };
                if (verdict.ok) delete leftOut[side];
                else leftOut[side] = verdict.why;
                break;
              }
              leftOut[side] = verdict.why;
            }
          }
          const u = usableSides(got);
          views = u.views;
          // The checked sides are kept in this chat's own 3D folder (the pictures themselves are normal chat pictures).
          const sub = `3d/${slug}-sides`;
          for (const s of u.good) sidePaths[s] = saveInChatFolder(o.user.id, o.chat, `${s}.${fileExt(got[s]!.pic.ext)}`, got[s]!.pic.data, { sub });
          const record: SidesRecord = { ...(subject && { subject }), sides: sidePaths, ...(Object.keys(leftOut).length && { leftOut }) };
          saveInChatFolder(o.user.id, o.chat, 'sides.json', JSON.stringify(record, null, 2), { sub });
          const outLine = Object.entries(leftOut).map(([s, why]) => `${s} (${why})`).join('; ');
          sideNote = `Sides: ${u.good.length} of 4 passed the check (${u.good.join(', ') || 'none'})${outLine ? `; left out: ${outLine}` : ''}.`;
          if (a.show_sides_first === true) {
            return {
              text: `${sideNote} The side pictures are shown in the chat. STOP here: ask the user whether these sides are right${u.good.length < 2 ? ' (with fewer than 2 good sides it would be built from the one picture)' : ''}. On a yes, call make_3d_from_picture with name "${slug}" and use_sides: true; for other sides, they can say what to change.`,
              failed: false,
            };
          }
          if (u.views) sourceFrom += ` and its checked sides (${u.good.join(', ')})`;
        }
      }
      if (!sideNote && Object.keys(leftOut).length) sideNote = `Left out as sides: ${Object.entries(leftOut).map(([s, why]) => `${s} (${why})`).join('; ')}.`;
      const quality: Mesh3dQuality = a.quality === 'good' || a.quality === 'draft' ? a.quality : changeOf || figure ? 'good' : 'draft';
      const asked = clampHeight(a.height_mm);
      const heightMm = asked ?? prev?.heightMm ?? DEFAULT_HEIGHT_MM;
      const heightAssumed = !asked && (prev ? !!prev.heightAssumed : true);
      const shape = async (seed?: number): Promise<Mesh3dRun | { error: string }> => {
        runs++;
        say(`Shape: ${views ? `${Object.keys(views).length} sides` : 'one picture'}${seed ? ', second try with another seed' : ''}…`);
        try {
          return await o.run({ picture: src, ...(views && { views }), quality, ...(seed && { seed }), signal, onStatus: say });
        } catch (e) {
          if (signal.aborted || (e as Error).name === 'AbortError') throw stopped();
          return { error: (e as Error).message };
        }
      };
      const first = await shape();
      if ('error' in first) return { text: `✕ The 3D model could not be made: ${first.error}. ${prev ? `${slug} version ${prevMesh!.version} stays.` : 'Tell the user honestly why.'}`, failed: true };
      let r: Mesh3dRun = first;
      // R195: each side picture against the model from that side; a bad side gets one second try with another seed.
      const sideJudge = async (run: Mesh3dRun) => {
        const vs = views;
        if (!o.lookAt || !vs) return undefined;
        const list = SIDES.filter((s) => (s === 'front' || vs[s]) && run.views[RENDER_OF[s]]);
        if (list.length < 2) return undefined;
        const imgs = list.flatMap((s) => [s === 'front' ? vs.front : vs[s]!, { data: run.views[RENDER_OF[s]]!, ext: 'png' }]);
        const said = await soft(o.lookAt(imgs, sideCompareQuestion(list), signal));
        return said === undefined ? undefined : { list, res: readSideCompare(said, list) };
      };
      let judged = await sideJudge(r);
      let retryNote = '';
      if (judged && Object.values(judged.res.scores).some((x) => x?.score === 'bad') && runs < MAX_MESH_RUNS && !prev) {
        const second = await shape(newSeed());
        if ('error' in second) retryNote = `A side was bad; a second try with another seed failed (${second.error}), so the first one is kept.`;
        else if (o.lookAt && r.views.front && second.views.front) {
          const said = noThink((await soft(o.lookAt([views?.front ?? src, { data: r.views.front, ext: 'png' }, { data: second.views.front, ext: 'png' }], COMPARE_QUESTION('', 1), signal))) ?? '');
          if (betterOf(said) === 'new') {
            r = second;
            judged = (await sideJudge(r)) ?? judged;
            retryNote = `A side was bad, so a second try with another seed was made; a vision model found it better and it is kept (seed ${second.seed}).`;
          } else retryNote = 'A side was bad, so a second try with another seed was made; it was not better, so the first one is kept.';
        }
      }
      const sideLine = judged ? sideCompareLine(judged.res, judged.list) : '';
      let facts: MeshFacts | undefined;
      let measureError = '';
      try {
        facts = meshFacts(r.glb, heightMm, slug);
      } catch (e) {
        measureError = (e as Error).message;
      }
      const viewList = VIEWS.map((x) => x.key).filter((k) => r.views[k]);
      // An improvement: a vision model compares old and new renders against the source picture; code reads the verdict.
      let compared = '';
      if (prev && o.lookAt) {
        const oldRenders = (['front', 'three_quarter'] as const).map((k) => readOwn(prev.renders?.[k])).filter((x): x is Pic => !!x);
        const newRenders = (['front', 'three_quarter'] as const).flatMap((k) => (r.views[k] ? [{ data: r.views[k]!, ext: 'png' }] : []));
        const n = Math.min(oldRenders.length, newRenders.length);
        if (n) {
          compared = noThink((await soft(o.lookAt([oldSource ?? src, ...oldRenders.slice(0, n), ...newRenders.slice(0, n)], COMPARE_QUESTION(change, n), signal))) ?? '').slice(0, 900);
          const verdict = betterOf(compared);
          if (verdict !== 'new') {
            const why = compared ? compared.replace(/\s+/g, ' ').slice(0, 500) : 'no answer';
            return {
              text: `Not kept: the new try is ${verdict === 'old' ? 'worse than' : verdict === 'same' ? 'not better than' : 'not clearly better than'} ${slug} version ${prevMesh!.version} (a vision model compared both with the source picture: "${why}"). Version ${prevMesh!.version} stays and is still the result. Tell the user honestly that this try was not better, what the viewer saw, and what they can do (name a concrete change, or give another picture).`,
              failed: false,
            };
          }
        }
      }
      // R195: print ready in Blender, on the kept model only. A failure leaves the unfixed model and says so.
      let printed: PrintReadyDone | undefined;
      let printError = '';
      if (o.printReady) {
        say('Print ready: finishing it in Blender (closed, flat base, thin parts, bed size)…');
        const pr: PrintReady = await o.printReady({ model: { data: r.glb, ext: 'glb' }, heightMm, signal }).catch((e: Error) => ({ ok: false as const, kind: 'failed' as const, error: e.message }));
        if (signal.aborted) throw stopped();
        if (pr.ok) {
          printed = pr;
          say(`P${printReadyShort(pr).slice(1)}`);
        } else printError = pr.error;
      }
      let printFacts: MeshFacts | undefined;
      if (printed?.parts.length === 1) {
        try {
          printFacts = stlFacts(printed.parts[0].data, slug);
        } catch {
          /* measured by Blender only */
        }
      }
      // Saved like every chat file (locked/unlocked, sharing, trash, size): one folder per version, the old one stays.
      const version = lastVersion(o.chat.id, slug) + 1;
      const sub = `3d/${slug}-v${version}`;
      const save = (name: string, data: Buffer | string) => saveInChatFolder(o.user.id, o.chat, name, data, { sub });
      const files: Model3dCard['files'] = [{ format: 'glb', path: save(`${slug}.glb`, r.glb), bytes: r.glb.length }];
      const stlTooBig = !printed && !!facts && facts.stl.length > CHAT_FILE_MAX;
      if (printed) {
        for (const p of printed.parts) files.push({ format: 'stl', path: save(printed.parts.length === 1 ? `${slug}.stl` : `${slug}-${p.name}`, p.data), bytes: p.data.length });
        if (printed.threemf) files.push({ format: '3mf', path: save(`${slug}.3mf`, printed.threemf), bytes: printed.threemf.length });
      } else if (facts && !stlTooBig) files.push({ format: 'stl', path: save(`${slug}.stl`, facts.stl), bytes: facts.stl.length });
      const picturePath = save(`${slug}-source.${fileExt(src.ext)}`, src.data);
      const viewPaths: NonNullable<MeshRecipe['views']> = {};
      for (const side of ['left', 'back', 'right'] as const) if (views?.[side]) viewPaths[side] = own(sidePaths[side]) ? sidePaths[side]! : save(`${slug}-${side}-view.${fileExt(views[side]!.ext)}`, views[side]!.data);
      const renders: NonNullable<MeshRecipe['renders']> = {};
      for (const k of viewList) renders[k] = save(k === 'front' ? `${slug}-preview.png` : `${slug}-${k.replace('_', '-')}.png`, r.views[k]!);
      // A first model: the vision model says whether it looks like the picture (never claimed when nobody looked).
      let looked = '';
      if (!prev && !judged && o.lookAt && r.views.front)
        looked = noThink((await soft(o.lookAt([src, { data: r.views.front, ext: 'png' }], LIKENESS_QUESTION(prompt || String(a.name ?? '')), signal))) ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 400);
      const recipe: MeshRecipe = {
        route: 'picture',
        picture: picturePath,
        ...(Object.keys(viewPaths).length && { views: viewPaths }),
        ...((prompt || prev?.prompt) && { prompt: prompt || prev!.prompt }),
        ...(change && { change }),
        quality: r.quality,
        seed: r.seed,
        heightMm,
        ...(heightAssumed && { heightAssumed: true }),
        renders,
      };
      const recipePath = save(`${slug}.mesh.json`, JSON.stringify(recipe, null, 2));
      made.push({ name: slug, version });
      const shown = printFacts ?? facts;
      const madeHeight = printed ? printed.after.size[2] : facts?.size[2];
      const heightOk = asked && madeHeight !== undefined ? Math.abs(madeHeight - asked) <= Math.max(0.5, asked * 0.01) : false;
      const cardSides: { side: Side; path: string }[] = views
        ? SIDES.flatMap((s): { side: Side; path: string }[] => (s === 'front' ? [{ side: s, path: own(sidePaths.front) ? sidePaths.front! : picturePath }] : viewPaths[s] ? [{ side: s, path: viewPaths[s]! }] : []))
        : [];
      const leftOutLine = Object.entries(leftOut).map(([s, why]) => `${s}: ${why}`).join('; ');
      const printText = printed ? printReadyShort(printed) : printError ? `not print ready: ${printError}` : 'print finishing did not run (no Blender here)';
      const card: Model3dCard = {
        name: slug,
        version,
        unit: 'mm',
        size: printed ? printed.after.size : facts ? facts.size : [0, 0, heightMm],
        parts: printed
          ? printed.parts.map((p, i) => ({ name: printed!.parts.length === 1 ? slug : `${slug} part ${i + 1}`, watertight: p.openEdges === 0 && (printFacts ? printFacts.closed : true), ...(printFacts && { faces: printFacts.triangles, min: printFacts.box.min, max: printFacts.box.max }) }))
          : [{ name: slug, watertight: !!facts?.closed, ...(facts && { faces: facts.triangles, min: facts.box.min, max: facts.box.max }) }],
        ...(shown && { box: { min: shown.box.min, max: shown.box.max } }),
        ...(shown?.pieces && { pieces: { count: shown.pieces.count, floating: shown.pieces.floating.map((p) => p.name).slice(0, 20), ...(shown.pieces.apart && { apart: shown.pieces.apart }) } }),
        ...(renders.front && { preview: renders.front }),
        files,
        script: recipePath,
        ...(looked && { looked }),
        ...(asked && madeHeight !== undefined && { sizes: [{ what: 'height', asked, made: Math.round(madeHeight * 10) / 10, ok: heightOk }] }),
        ...((printed || (facts && !stlTooBig)) && { stlMm: true }),
        ...(heightAssumed && { sizeAssumed: true }),
        mesh: {
          picture: picturePath,
          from: sourceFrom.slice(0, 200),
          views: viewList.map((k) => renders[k]!),
          quality: r.quality,
          seed: r.seed,
          ...(r.multi && { multi: true }),
          ...((printed || facts) && { baseMm2: Math.round(printed ? printed.after.baseMm2 : facts!.base.touchMm2) }),
          ...(compared && { compared: compared.replace(/\s+/g, ' ').slice(0, 400) }),
          ...(cardSides.length > 1 && { sides: cardSides }),
          ...(leftOutLine && { sidesLeftOut: leftOutLine.slice(0, 400) }),
          ...(sideLine && { sideCompare: sideLine.slice(0, 400) }),
          print: { ok: !!printed, text: printText.slice(0, 300), ...(printed && { steps: printed.steps, notes: printed.notes, parts: printed.parts.length }) },
        },
      };
      const text = [
        `✓ Made ${slug} version ${version} from ${sourceFrom} (${r.multi ? 'Pixal3D, several sides' : 'TRELLIS.2'}, quality ${r.quality}, seed ${r.seed}, ${Math.round(r.ms / 1000)} s)${prev ? `: an improvement of version ${prevMesh!.version}, which stays` : ''}.`,
        pictureNote,
        sideNote,
        views && !r.multi ? 'This ComfyUI has no Pixal3D, so only the front picture was used (TRELLIS.2): say so.' : '',
        retryNote,
        sideLine ? `A vision model compared each side picture with the model from that side: ${sideLine}. Name the worst side to the user.` : '',
        ...(printed
          ? printReadyLines(printed)
          : [
              printError ? `✕ Print finishing in Blender failed (${printError}); the model below is NOT finished for printing: say so.` : o.printReady ? '' : 'Print finishing in Blender did not run (Blender is not here): the STL is the raw model; say so.',
              facts
                ? `Size ${facts.size.map((x) => Math.round(x)).join(' × ')} mm (W × D × H), ${facts.triangles} triangles; the STL is in mm, scaled to ${heightMm} mm high.`
                : `Only the GLB was saved: code could not measure it (${measureError}), so there is no STL and nothing is known about printing: say so.`,
              ...(facts ? printLines(facts) : []),
              stlTooBig ? `The STL would be ${Math.round(facts!.stl.length / 1024 / 1024)} MB, over the chat file limit, so only the GLB was saved: say so (quality "draft" makes a smaller one).` : '',
            ]),
        printFacts && !printFacts.closed ? `Code measured the finished STL: it has ${printFacts.openEdges} open edges, so it is NOT closed: say so.` : '',
        heightAssumed ? `No height was given: ${heightMm} mm is an assumption; say so, and that one number (the height in mm) rescales it.` : '',
        compared
          ? `A vision model compared it with version ${prevMesh!.version} and the source picture and found the NEW one better: "${compared.replace(/\s+/g, ' ').slice(0, 400)}"`
          : prev
            ? 'Nobody compared it with the earlier version (no vision model, or no renders of the old one): do not say it is better, only that it is a new try.'
            : '',
        looked ? `A vision model compared a render with the source picture: "${looked}"` : prev || judged ? '' : 'Nobody looked at the result (no vision model here): do not say it was checked.',
        'The user gets a card with the side pictures, the renders, a 3D view and the downloads: do not repeat links. Say plainly what the facts above say; do not claim details nobody saw. To improve it: make_3d_from_picture with change_of and, if the user names one, "change".',
      ]
        .filter(Boolean)
        .join('\n');
      return { text, event: { type: 'model3d', model: card } };
    },
  };
}
