// R157: the chat agent's make_3d_model tool (Sculta, see services/model3d.ts), and when it is offered. The tool list is
// long already, so the tool — and the Sculta language reference in the system prompt — come only in turns about 3D:
// the words ask for a 3D model / STL / 3D print / GLB / CAD / STEP / "Blender model", or the chat already has a 3D
// model and the message changes it. "A picture in 3D style" or "a 3D render of a cat" stays a picture.
import type { Chat, ChatEvent, Model3dCard, Model3dFormat } from '@hivemind/shared';
import { MODEL3D_FORMATS, model3dPrintable, model3dSize } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { listChatFolder, saveInChatFolder } from '../services/chatFolder.js';
import { safePath } from '../services/files.js';
import { model3dAvailable, runSculta, SCULTA_REFERENCE, scriptHint } from '../services/model3d.js';
import type { AgentTool } from './chatAgent.js';

/** Words that clearly ask for a 3D model (English and Dutch). */
const ASKS_3D =
  /\b3\s?d[- ]?(?:models?|modellen|modelletje|objects?|objecten|bestand(?:en)?|files?|parts?|onderdelen|onderdeel|ontwerp|design|mesh|print(?:s|en|er|ers|able|baar|ing)?|geprint)\b|\b(?:stl|glb|gltf|3mf)(?:[- ]?(?:files?|bestand(?:en)?))?\b|\bobj[- ]?(?:files?|bestand(?:en)?)\b|\.(?:stl|glb|gltf|3mf|step|stp)\b|\bcad[- ]?(?:model|file|bestand|ontwerp|tekening)\b|\bblender[- ]?(?:model|file|bestand|object)\b|\bprint(?:en)? (?:it |het |this |dit )?in 3\s?d\b|\b(?:make|maak|maken) (?:it|het|this|dit|that|dat) (?:in )?3\s?d\b/i;
/** "STEP" and "CAD" only in capitals (step and cad are words too). */
const ASKS_3D_CAPS = /\bSTEP\b(?![- ]by)|\bCAD\b/;
/** A picture word: "a picture of a 3D printer" is a picture ("a 3D render" / "3D style" never match ASKS_3D at all). */
const PICTURE_WORD = /\b(?:pictures?|images?|photos?|drawings?|illustrations?|wallpapers?|posters?|plaatjes?|afbeeldingen?|foto'?s?|tekeningen?)\b/i;

/** The message asks for a 3D model (not a picture of something 3D). */
export function asks3d(text: string): boolean {
  const t = String(text ?? '').slice(0, 4000);
  const m = ASKS_3D.exec(t) ?? ASKS_3D_CAPS.exec(t);
  if (!m) return false;
  // "a picture of a 3D printer", "an image of a 3D model": the picture comes first, so it is a picture.
  const pic = PICTURE_WORD.exec(t);
  return !pic || pic.index > m.index;
}

/** A change to something made earlier ("make the handle bigger", "maak hem 2 cm hoger"). */
const CHANGE =
  /\b(?:make (?:it|him|her|the \w+|this|that)|change|changed|bigger|smaller|larger|taller|shorter|wider|narrower|thicker|thinner|longer|deeper|higher|lower|rounder|flatter|add|remove|without|instead|another version|new version|resize|scale|rotate|move|hole|holes|handle|lid|base|walls?|edges?|again|maak (?:het|hem|haar|de|deze|dit|dat)|verander\w*|groter|kleiner|hoger|lager|breder|smaller|dikker|dunner|langer|korter|dieper|ronder|platter|voeg|toevoegen|zonder|in plaats van|weg|gat(?:en)?|handvat|oor|deksel|bodem|wand(?:en)?|randen?|opnieuw|nog een|versie)\b|\b\d+(?:[.,]\d+)?\s?(?:mm|cm|in|inch)\b/i;
const PICTURE_ASK = /\b(?:make|generate|create|draw|render|paint|maak|teken)\b[^.?!\n]{0,60}\b(?:images?|pictures?|pics?|photos?|drawings?|plaatjes?|afbeeldingen?|foto'?s?|tekening)\b/i;

/** A message that changes the chat's 3D model (only asked when the chat has one). */
export const changes3d = (text: string) => {
  const t = String(text ?? '').trim();
  return !!t && t.length <= 1200 && CHANGE.test(t) && !PICTURE_ASK.test(t);
};

/** Whether this turn gets make_3d_model (and the Sculta reference): never when Sculta is not here. */
export function offer3d(text: string, chatHasModel: boolean, available = model3dAvailable()): boolean {
  if (!available) return false;
  return asks3d(text) || (chatHasModel && changes3d(text));
}

/** Did an earlier answer in this chat make a 3D model? */
export const historyHas3d = (history: readonly unknown[]) =>
  history.some((m) => ((m as { events?: readonly ChatEvent[] }).events ?? []).some((e) => e.type === 'model3d'));

/** A model name as files and folders use it ("Coffee mug!" → "coffee-mug"). */
export const modelSlug = (name: unknown) =>
  String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'model';

/** The formats asked for: glb always (the 3D view needs it), stl by default, only known ones. */
export function formatsOf(v: unknown): Model3dFormat[] {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,;/]+/) : []).map((x) => String(x).toLowerCase().replace(/^\./, '').trim()).map((x) => (x === 'stp' ? 'step' : x));
  const known = list.filter((x): x is Model3dFormat => (MODEL3D_FORMATS as readonly string[]).includes(x));
  return [...new Set<Model3dFormat>(['glb', ...(known.length ? known : (['stl'] as Model3dFormat[]))])];
}

/** The versions of a model in the chat's folder (chats/<id>/3d/<slug>-v<n>/<slug>.sculta), oldest first. */
export function modelVersions(chatId: string, slug: string): { version: number; script: string }[] {
  return listChatFolder(chatId)
    .flatMap((f) => {
      const m = /\/3d\/([a-z0-9-]+)-v(\d+)\/[^/]+\.sculta$/.exec(f.path);
      return m && m[1] === slug ? [{ version: Number(m[2]), script: f.path }] : [];
    })
    .sort((a, b) => a.version - b.version);
}

/** The 3D models of a chat (the newest version of each). */
export function chatModels(chatId: string): { slug: string; version: number; script: string }[] {
  const latest = new Map<string, { slug: string; version: number; script: string }>();
  for (const f of listChatFolder(chatId)) {
    const m = /\/3d\/([a-z0-9-]+)-v(\d+)\/[^/]+\.sculta$/.exec(f.path);
    if (!m) continue;
    const v = Number(m[2]);
    if ((latest.get(m[1])?.version ?? 0) < v) latest.set(m[1], { slug: m[1], version: v, script: f.path });
  }
  return [...latest.values()];
}

const readText = (path: string) => {
  try {
    return readFileSync(safePath(path), 'utf8');
  } catch {
    return '';
  }
};

/** What the agent reads in a 3D turn: the reference, and the newest script of each model this chat already has. */
export function model3dNote(chatId: string): string {
  let models: ReturnType<typeof chatModels> = [];
  try {
    models = chatModels(chatId).slice(-3);
  } catch {
    /* no folder */
  }
  const earlier = models.length
    ? `\n3D MODELS ALREADY IN THIS CHAT (to change one: call make_3d_model with change_of = its name and the whole changed script; the old version stays):\n${models
        .map((m) => `- ${m.slug} (version ${m.version}):\n${readText(m.script).slice(0, 4000)}`)
        .join('\n')}`
    : '';
  return `\n\n${SCULTA_REFERENCE}\nCall make_3d_model; never paste a script and say a model was made. The user gets a card with the preview, a 3D view and the downloads: do not repeat links or the script unless asked.${earlier}`;
}

export const MAX_3D_FAILS = 3;

export interface Model3dToolOpts {
  user: { id: string };
  chat: Pick<Chat, 'id' | 'lock'>;
  /** A vision model answers a question about pictures (local or already allowed; absent: nobody looks). */
  lookAt?: (images: Buffer[], question: string, signal: AbortSignal) => Promise<string>;
  /** What the user asked for (the vision model compares the preview with it). */
  request?: () => string;
}

/** make_3d_model for one turn (it counts the failed scripts and the vision rounds of this turn). */
export function model3dTool(o: Model3dToolOpts): AgentTool {
  let fails = 0;
  const errors: string[] = [];
  let looks = 0;
  let stopped = '';
  return {
    def: {
      type: 'function',
      function: {
        name: 'make_3d_model',
        description:
          'Make a real 3D model (GLB, STL, 3MF, STEP, OBJ) from a Sculta script (the language is in your instructions) and show it to the user with a preview and downloads. For 3D models, 3D prints, STL/GLB/CAD/STEP files — not for pictures. To change a model made earlier in this chat give change_of (its name) and the whole changed script; the old version stays.',
        parameters: {
          type: 'object',
          properties: {
            script: { type: 'string', description: 'The whole Sculta script (start with units("mm"))' },
            name: { type: 'string', description: 'Short name of the model, e.g. "mug"' },
            formats: { type: 'array', items: { type: 'string', enum: [...MODEL3D_FORMATS] }, description: 'File formats (default glb and stl; also 3mf, step, obj)' },
            change_of: { type: 'string', description: 'Optional: the name of an earlier model in this chat that this one changes' },
          },
          required: ['script', 'name'],
        },
      },
    },
    label: (a) => `Making a 3D model${typeof a.name === 'string' && a.name.trim() ? ` of ${a.name.trim().slice(0, 40)}` : ''}`,
    run: async (a, signal) => {
      if (stopped) return { text: stopped, failed: true };
      const changeOf = typeof a.change_of === 'string' && a.change_of.trim() ? modelSlug(a.change_of) : '';
      const slug = changeOf || modelSlug(a.name);
      const before = modelVersions(o.chat.id, slug);
      if (changeOf && !before.length) {
        const have = chatModels(o.chat.id).map((m) => m.slug);
        return { text: `There is no 3D model "${changeOf}" in this chat${have.length ? ` (it has: ${have.join(', ')})` : ''}. Give change_of one of those names, or leave it out for a new model.`, failed: true };
      }
      let script = typeof a.script === 'string' ? a.script : '';
      if (!script.trim()) {
        // A change without a script: the old script is the starting point, sent back to edit.
        const last = before[before.length - 1];
        if (last) return { text: `Here is the script of ${slug} version ${last.version}. Change what the user asked and call make_3d_model again with change_of "${slug}" and the WHOLE changed script:\n${readText(last.script)}`, failed: true };
        return { text: 'Give the whole Sculta script in "script".', failed: true };
      }
      script = script.replace(/\r\n/g, '\n');
      const formats = formatsOf(a.formats);
      const r = await runSculta({ script, formats, signal });
      if (!r.ok) {
        if (r.kind === 'stopped') throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
        if (r.kind === 'failed') {
          stopped = `The 3D tool does not work right now (${r.error}). Do not call make_3d_model again: tell the user honestly that the 3D model could not be made and why.`;
          return { text: stopped, failed: true };
        }
        fails++;
        const at = r.line ? script.split('\n')[r.line - 1] : undefined;
        errors.push(`${r.line ? `line ${r.line}: ` : ''}${r.error.replace(/^line \d+:\s*/i, '')}`);
        if (fails >= MAX_3D_FAILS) {
          stopped = `✕ ${MAX_3D_FAILS} scripts failed in this turn. STOP: do not call make_3d_model again. Tell the user honestly that the 3D model could not be made, and what failed:\n${errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}`;
          return { text: stopped, failed: true };
        }
        return {
          text: [
            `✕ The script failed (try ${fails} of ${MAX_3D_FAILS}).`,
            ...(at !== undefined ? [`Line ${r.line}: ${at.trim().slice(0, 300)}`] : []),
            `Error: ${r.error}`,
            `Hint: ${r.kind === 'timeout' ? 'make it simpler: fewer segments (segs=32), fewer parts or copies.' : scriptHint(r.error)}`,
            'Fix it and call make_3d_model again with the WHOLE script.',
          ].join('\n'),
          failed: true,
        };
      }
      // Saved like every chat file (locked/unlocked, sharing, trash, size): one folder per version, the old one stays.
      const version = (before[before.length - 1]?.version ?? 0) + 1;
      const sub = `3d/${slug}-v${version}`;
      const save = (name: string, data: Buffer | string) => saveInChatFolder(o.user.id, o.chat, name, data, { sub });
      const files: Model3dCard['files'] = [];
      for (const f of formats) {
        const data = r.files[f];
        if (data) files.push({ format: f, path: save(`${slug}.${f}`, data), bytes: data.length });
      }
      const preview = r.preview ? save(`${slug}-preview.png`, r.preview) : undefined;
      const scriptPath = save(`${slug}.sculta`, script);
      // A vision model looks (the first model, and once more after one improvement); never claimed when nobody looked.
      let looked: string | undefined;
      let lookNote = 'Nobody looked at the preview (no vision model here): do not say it was checked.';
      if (o.lookAt && r.preview && looks < 2) {
        looks++;
        const want = (o.request?.() ?? '').replace(/\s+/g, ' ').trim().slice(0, 400) || slug;
        try {
          const said = await o.lookAt(
            [r.preview],
            `This picture shows a 3D model from four views (front, side, top and a 3D view). It should be: "${want}". Does it look like that? Start with "yes" or "no", then say in one sentence what is wrong or missing.`,
            signal,
          );
          looked = said.replace(/\s+/g, ' ').trim().slice(0, 400) || undefined;
        } catch (e) {
          if (signal.aborted) throw e;
        }
        if (looked) {
          const no = /^\W*(no|nee|not really)\b/i.test(looked);
          lookNote = `A vision model looked at the preview: "${looked}"${
            no && looks === 1
              ? ` You may improve it ONCE: call make_3d_model with change_of "${slug}" and the whole improved script. After that, stop and show it.`
              : no
                ? ' Do not improve it again by yourself: show it, and say honestly what the viewer still noticed.'
                : ''
          }`;
        } else lookNote = 'The vision model gave no answer: do not say the preview was checked.';
      } else if (o.lookAt && r.preview) lookNote = 'No more looks this turn: show the model and let the user say what to change.';
      const card: Model3dCard = {
        name: slug,
        version,
        unit: r.unit,
        size: r.size,
        parts: r.parts.map((p) => ({ name: p.name, watertight: p.watertight, ...(p.verts !== undefined && { verts: p.verts }), ...(p.faces !== undefined && { faces: p.faces }) })),
        ...(preview && { preview }),
        files,
        script: scriptPath,
        ...(r.warnings.length && { warnings: r.warnings }),
        ...(looked && { looked }),
      };
      const printable = model3dPrintable(card.parts);
      const text = [
        `✓ Made ${slug} version ${version}${changeOf ? ` (a change of version ${version - 1}, which stays)` : ''}: ${model3dSize(card.size, card.unit)}, ${card.parts.length} part${card.parts.length === 1 ? '' : 's'} (${card.parts.map((p) => `${p.name}: ${p.watertight ? 'watertight' : 'NOT watertight'}${p.faces ? `, ${p.faces} faces` : ''}`).join('; ')}).`,
        printable ? 'Every part is closed: fit for 3D printing.' : 'Not every part is closed (watertight): say so if the user wants to 3D print it.',
        r.warnings.length ? `Warnings: ${r.warnings.join(' | ')}` : 'No warnings.',
        `Saved in this chat: ${[...files.map((f) => f.path.split('/').pop()), ...(preview ? ['the preview picture'] : []), `${slug}.sculta`].join(', ')}. The user sees a card with the preview, a 3D view and a download per format. To put them in a project use copy_chat_file.`,
        lookNote,
      ].join('\n');
      return { text, event: { type: 'model3d', model: card } };
    },
  };
}
