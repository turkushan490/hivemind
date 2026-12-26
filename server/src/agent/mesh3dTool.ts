// R186: make_3d_from_picture — a figure, animal, character or any organic thing as a real textured mesh, made from a
// picture on the owner's ComfyUI (TRELLIS.2; several views: Pixal3D). make_3d_model (blocks / Sculta) stays for
// technical parts with exact sizes; the AI picks by the tool descriptions, no word list decides.
// Without a picture a clean one is made first with the chat's own picture tool (one subject, whole, plain background,
// three-quarter view, neutral pose) and checked. "Improve it" makes a new version (the picture changed with the picture
// tool, or a new seed at "good" quality) and code lets a vision model compare old and new against the source picture:
// the new one is only kept when it is better, otherwise the old one stays and the answer says so.
import type { Chat, Model3dCard } from '@hivemind/shared';
import { CHAT_FILE_MAX } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { listChatFolder, saveInChatFolder } from '../services/chatFolder.js';
import { safePath } from '../services/files.js';
import { meshFacts, printLines, type MeshFacts } from '../services/mesh3dGlb.js';
import { VIEWS, type Mesh3dQuality, type Mesh3dRun, type Pic, type ViewKey } from '../services/mesh3d.js';
import type { AgentTool } from './chatAgent.js';
import { modelSlug } from './model3dTool.js';

export const DEFAULT_HEIGHT_MM = 100;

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

export interface Mesh3dToolOpts {
  user: { id: string };
  chat: Pick<Chat, 'id' | 'lock'>;
  /** The chat's pictures by number ("picture 3"). */
  chatPictures: () => readonly { n: number; path: string; prompt?: string }[];
  /** Reads a chat file the owner may see (default: from the data folder). */
  readPicture?: (path: string) => Pic | undefined;
  /** Makes the mesh on ComfyUI (under the GPU lock and queue of pictures). */
  run: (o: { picture?: Pic; views?: { front: Pic; left?: Pic; back?: Pic; right?: Pic }; quality: Mesh3dQuality; signal: AbortSignal; onStatus: (t: string) => void }) => Promise<Mesh3dRun>;
  /** The chat's picture tool: one picture from a prompt (reference = change that picture, keep the subject). */
  makePicture?: (o: { prompt: string; reference?: Pic; signal: AbortSignal; onStatus: (t: string) => void }) => Promise<{ path: string } | undefined>;
  /** The existing picture check (undefined result: it could not check). */
  checkPicture?: (path: string, subject: string, signal: AbortSignal) => Promise<{ ok: boolean; why: string } | undefined>;
  /** A vision model answers about pictures (absent: nobody looks or compares, and that is said). */
  lookAt?: (images: Pic[], question: string, signal: AbortSignal) => Promise<string>;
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

/** What the agent reads in a turn where make_3d_from_picture is offered. */
export function mesh3dNote(chatId: string): string {
  const models = chatMeshModels(chatId).slice(-3);
  return `\nPICTURE TO 3D (make_3d_from_picture): it turns a picture into a textured mesh with ComfyUI (a few minutes on the GPU). Use it when the user sends or points at a picture to make a model from, or asks for something simple that does not have to be precise. Everything precise is make_3d_model (Blender).${
    models.length
      ? `\nMESH MODELS IN THIS CHAT (to improve one: make_3d_from_picture with change_of = its name, and "change" when the user names what to change; code compares old and new and keeps the better):\n${models.map((m) => `- ${m.slug} (version ${m.version}, ${m.recipe.quality}, height ${m.recipe.heightMm} mm${m.recipe.prompt ? `, of: ${m.recipe.prompt.slice(0, 120)}` : ''})`).join('\n')}`
      : ''
  }`;
}

export type Mesh3dAgentTool = AgentTool & { made(): { name: string; version: number }[] };

const clampHeight = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 5 && v <= 2000 ? Math.round(v * 10) / 10 : undefined);
const noThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
export const MAX_MESH_RUNS = 3;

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
          'Make a textured 3D model (GLB + STL) from a picture with ComfyUI: when the user sends or points at a picture to make a model from, or asks for a simple model that does not have to be precise. Give "picture" (a picture number from this chat) or "prompt" (what the thing is: then a clean picture of it is made first and checked). Takes a few minutes on the GPU. Use make_3d_model (Blender) instead for every precise model: sizes, parts that fit, technical things, clean shapes, and when you are not sure. To improve a model made with this tool give change_of (its name) and, when the user names what to change, "change"; code compares the new version with the old one and keeps the better one.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short name of the model, e.g. "dragon"' },
            picture: { type: 'number', description: 'The number of a picture in this chat to make the model from' },
            views: {
              type: 'object',
              description: 'Optional: several pictures of the SAME thing from other sides (picture numbers); front is needed',
              properties: { front: { type: 'number' }, left: { type: 'number' }, back: { type: 'number' }, right: { type: 'number' } },
            },
            prompt: { type: 'string', description: 'Without a picture: what the thing is and looks like (a picture is made first)' },
            height_mm: { type: 'number', description: 'Height of the printed model in mm (default 100)' },
            quality: { type: 'string', enum: ['draft', 'good'], description: 'draft: quicker; good: more detail, slower (default: draft for a new model, good for an improvement)' },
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
      const slug = changeOf || modelSlug(a.name);
      const before = versionsOf(o.chat.id, slug);
      const prevMesh = [...before].reverse().find((x) => x.recipe);
      const prev = prevMesh?.recipe ? readJson<MeshRecipe>(prevMesh.recipe) : undefined;
      if (changeOf && !before.length) return { text: `There is no 3D model "${changeOf}" in this chat. Leave change_of out for a new model.`, failed: true };
      const change = typeof a.change === 'string' ? a.change.trim().slice(0, 600) : '';
      const prompt = typeof a.prompt === 'string' ? a.prompt.trim().slice(0, 800) : '';
      const pics = o.chatPictures();
      const byNumber = (n: unknown) => (typeof n === 'number' ? pics.find((p) => p.n === n) : undefined);
      // The source: several views, a chat picture, the earlier version's picture (an improvement), or one made now.
      let source: Pic | undefined;
      let sourceFrom = '';
      let views: { front: Pic; left?: Pic; back?: Pic; right?: Pic } | undefined;
      const v = a.views && typeof a.views === 'object' ? (a.views as Record<string, unknown>) : undefined;
      const frontPic = v ? byNumber(v.front) : undefined;
      if (frontPic) {
        const front = read(frontPic.path);
        if (front) {
          views = { front };
          for (const side of ['left', 'back', 'right'] as const) {
            const p = byNumber(v![side]);
            const data = p ? read(p.path) : undefined;
            if (data) views[side] = data;
          }
          source = front;
          sourceFrom = `picture ${frontPic.n} and its other views`;
        }
      }
      if (!source && typeof a.picture === 'number') {
        const p = byNumber(a.picture);
        if (!p) return { text: `There is no picture ${a.picture} in this chat${pics.length ? ` (it has ${pics.map((x) => x.n).join(', ')})` : ''}.`, failed: true };
        source = read(p.path);
        sourceFrom = `picture ${p.n}`;
      }
      const oldSource = prev ? readOwn(prev.picture) : undefined;
      if (!source && changeOf && oldSource) {
        source = oldSource;
        sourceFrom = `the picture of ${slug} version ${prevMesh!.version} (new seed)`;
        // An asked change goes into the picture first (the picture tool keeps the subject and changes only that).
        if (change && o.makePicture) {
          say(`Changing the picture of ${slug}: ${change.slice(0, 80)}`);
          const edited = await soft(o.makePicture({ prompt: `${change}. Keep everything else the same: the same subject, pose, view and plain background.`, reference: oldSource, signal, onStatus: say }));
          const data = edited ? read(edited.path) : undefined;
          if (data) {
            source = data;
            sourceFrom = `the picture of version ${prevMesh!.version}, changed: ${change.slice(0, 120)}`;
          }
        }
      }
      let pictureNote = '';
      if (!source) {
        const subject = prompt || (changeOf ? '' : String(a.name ?? '').trim());
        if (!subject || !o.makePicture) return { text: o.makePicture ? 'Give "picture" (a picture number from this chat) or "prompt" (what the thing is).' : 'No picture tool here: give "picture", a picture number from this chat.', failed: true };
        // A clean picture first: one subject, whole, plain background. Checked; one more try when the check says no.
        for (let attempt = 1; attempt <= 2 && !source; attempt++) {
          say(attempt === 1 ? `Making a picture of ${subject.slice(0, 60)} to build the 3D model from…` : 'Making the picture again…');
          const pic = await o.makePicture({ prompt: PICTURE_FOR_3D(subject), signal, onStatus: say });
          if (!pic) break;
          const check = o.checkPicture ? await soft(o.checkPicture(pic.path, subject, signal)) : undefined;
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
      const quality: Mesh3dQuality = a.quality === 'good' || a.quality === 'draft' ? a.quality : changeOf ? 'good' : 'draft';
      const asked = clampHeight(a.height_mm);
      const heightMm = asked ?? prev?.heightMm ?? DEFAULT_HEIGHT_MM;
      const heightAssumed = !asked && (prev ? !!prev.heightAssumed : true);
      runs++;
      let r: Mesh3dRun;
      try {
        r = await o.run({ picture: source, ...(views && { views }), quality, signal, onStatus: say });
      } catch (e) {
        if (signal.aborted || (e as Error).name === 'AbortError') throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
        return { text: `✕ The 3D model could not be made: ${(e as Error).message}. ${prev ? `${slug} version ${prevMesh!.version} stays.` : 'Tell the user honestly why.'}`, failed: true };
      }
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
          compared = noThink((await soft(o.lookAt([oldSource ?? source, ...oldRenders.slice(0, n), ...newRenders.slice(0, n)], COMPARE_QUESTION(change, n), signal))) ?? '').slice(0, 900);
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
      // Saved like every chat file (locked/unlocked, sharing, trash, size): one folder per version, the old one stays.
      const version = lastVersion(o.chat.id, slug) + 1;
      const sub = `3d/${slug}-v${version}`;
      const save = (name: string, data: Buffer | string) => saveInChatFolder(o.user.id, o.chat, name, data, { sub });
      const files: Model3dCard['files'] = [{ format: 'glb', path: save(`${slug}.glb`, r.glb), bytes: r.glb.length }];
      const stlTooBig = !!facts && facts.stl.length > CHAT_FILE_MAX;
      if (facts && !stlTooBig) files.push({ format: 'stl', path: save(`${slug}.stl`, facts.stl), bytes: facts.stl.length });
      const ext = (x: string) => (x === 'jpeg' ? 'jpg' : /^(png|jpg|webp)$/.test(x) ? x : 'png');
      const picturePath = save(`${slug}-source.${ext(source.ext)}`, source.data);
      const sidePaths: NonNullable<MeshRecipe['views']> = {};
      for (const side of ['left', 'back', 'right'] as const) if (views?.[side]) sidePaths[side] = save(`${slug}-${side}-view.${ext(views[side]!.ext)}`, views[side]!.data);
      const renders: NonNullable<MeshRecipe['renders']> = {};
      for (const k of viewList) renders[k] = save(k === 'front' ? `${slug}-preview.png` : `${slug}-${k.replace('_', '-')}.png`, r.views[k]!);
      // A first model: the vision model says whether it looks like the picture (never claimed when nobody looked).
      let looked = '';
      if (!prev && o.lookAt && r.views.front)
        looked = noThink((await soft(o.lookAt([source, { data: r.views.front, ext: 'png' }], LIKENESS_QUESTION(prompt || String(a.name ?? '')), signal))) ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 400);
      const recipe: MeshRecipe = {
        route: 'picture',
        picture: picturePath,
        ...(Object.keys(sidePaths).length && { views: sidePaths }),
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
      const heightOk = asked && facts ? Math.abs(facts.size[2] - asked) <= Math.max(0.5, asked * 0.01) : false;
      const card: Model3dCard = {
        name: slug,
        version,
        unit: 'mm',
        size: facts ? facts.size : [0, 0, heightMm],
        parts: [{ name: slug, watertight: !!facts?.closed, ...(facts && { faces: facts.triangles, min: facts.box.min, max: facts.box.max }) }],
        ...(facts && { box: { min: facts.box.min, max: facts.box.max } }),
        ...(facts?.pieces && { pieces: { count: facts.pieces.count, floating: facts.pieces.floating.map((p) => p.name).slice(0, 20), ...(facts.pieces.apart && { apart: facts.pieces.apart }) } }),
        ...(renders.front && { preview: renders.front }),
        files,
        script: recipePath,
        ...(looked && { looked }),
        ...(asked && facts && { sizes: [{ what: 'height', asked, made: Math.round(facts.size[2] * 10) / 10, ok: heightOk }] }),
        ...(facts && !stlTooBig && { stlMm: true }),
        ...(heightAssumed && { sizeAssumed: true }),
        mesh: {
          picture: picturePath,
          views: viewList.map((k) => renders[k]!),
          quality: r.quality,
          seed: r.seed,
          ...(r.multi && { multi: true }),
          ...(facts && { baseMm2: Math.round(facts.base.touchMm2) }),
          ...(compared && { compared: compared.replace(/\s+/g, ' ').slice(0, 400) }),
        },
      };
      const text = [
        `✓ Made ${slug} version ${version} from ${sourceFrom} (${r.multi ? 'Pixal3D, several views' : 'TRELLIS.2'}, quality ${r.quality}, seed ${r.seed}, ${Math.round(r.ms / 1000)} s)${prev ? `: an improvement of version ${prevMesh!.version}, which stays` : ''}.`,
        pictureNote,
        facts
          ? `Size ${facts.size.map((x) => Math.round(x)).join(' × ')} mm (W × D × H), ${facts.triangles} triangles; the STL is in mm, scaled to ${heightMm} mm high.`
          : `Only the GLB was saved: code could not measure it (${measureError}), so there is no STL and nothing is known about printing: say so.`,
        ...(facts ? printLines(facts) : []),
        stlTooBig ? `The STL would be ${Math.round(facts!.stl.length / 1024 / 1024)} MB, over the chat file limit, so only the GLB was saved: say so (quality "draft" makes a smaller one).` : '',
        heightAssumed ? `No height was given: ${heightMm} mm is an assumption; say so, and that one number (the height in mm) rescales it.` : '',
        compared
          ? `A vision model compared it with version ${prevMesh!.version} and the source picture and found the NEW one better: "${compared.replace(/\s+/g, ' ').slice(0, 400)}"`
          : prev
            ? 'Nobody compared it with the earlier version (no vision model, or no renders of the old one): do not say it is better, only that it is a new try.'
            : '',
        looked ? `A vision model compared a render with the source picture: "${looked}"` : prev ? '' : 'Nobody looked at the result (no vision model here): do not say it was checked.',
        'The user gets a card with the renders, a 3D view and the GLB and STL downloads: do not repeat links. Say plainly what the facts above say; do not claim details nobody saw. To improve it: make_3d_from_picture with change_of and, if the user names one, "change".',
      ]
        .filter(Boolean)
        .join('\n');
      return { text, event: { type: 'model3d', model: card } };
    },
  };
}
