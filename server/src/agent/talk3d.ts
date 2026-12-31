// R161: a chat that is about a 3D model. On 2026-12-23 "There needs to be a full square, like not an empty space, not like
// a bucket" had none of the change words, so the turn got no 3D tool: the model copied the old hollow file into a new
// project and called it solid. Now every message near a 3D card is about the model unless it clearly is not, "solid" is
// done by code, "give me the file" shows the card again, and an answer that made nothing may not say it did.
import type { ChatEvent, Model3dCard } from '@hivemind/shared';
import { crossings, type Tris } from './bench3dMeasure.js';

type Msg = { role?: string; text?: string; events?: readonly ChatEvent[] };

const cardsOf = (m: Msg) => (m.events ?? []).flatMap((e) => (e.type === 'model3d' ? [e.model] : []));
/** The model an answer is about: the one it made, not an older one whose card it only showed again under it. */
function subject(all: readonly Msg[], m: Msg): Model3dCard | undefined {
  const before = new Set(all.slice(0, all.indexOf(m)).flatMap(cardsOf).map((c) => `${c.name} ${c.version}`));
  const cards = cardsOf(m);
  return cards.filter((c) => !before.has(`${c.name} ${c.version}`)).at(-1) ?? cards.at(-1);
}

/** The newest 3D card of the chat's last few answers (undefined: the talk is not about a model any more). */
export function recentCard(history: readonly unknown[], answers = 4): Model3dCard | undefined {
  const last = (history as readonly Msg[]).filter((m) => m.role === 'assistant').slice(-answers);
  for (const m of [...last].reverse()) if (cardsOf(m).length) return subject(history as readonly Msg[], m);
  // R163: older, but every message since was about it ("give me the files" five times): still the subject of the chat.
  const all = history as readonly Msg[];
  const at = lastCardAt(all);
  if (at < 0 || !all.slice(at + 1).every((m) => m.role !== 'user' || !String(m.text ?? '').trim() || CHATTER.test(String(m.text)) || about3d(String(m.text)))) return undefined;
  return anyCard(all);
}

const lastCardAt = (all: readonly Msg[]) => {
  for (let i = all.length - 1; i >= 0; i--) if (all[i].events?.some((e) => e.type === 'model3d')) return i;
  return -1;
};
/** R163: the newest 3D card of the whole chat, however long ago ("can u give me fiules ?" seven answers later). */
export function anyCard(history: readonly unknown[]): Model3dCard | undefined {
  const all = history as readonly Msg[];
  const m = all[lastCardAt(all)];
  return m && subject(all, m);
}

/** One typing slip away: a letter too many, too few, wrong, or two swapped. */
function slip(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y || x === y.slice(1) || x.slice(1) === y.slice(1) || (x.length > 1 && x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}
const MEANT = ['files', 'file', 'download', 'downloads', 'bestand', 'bestanden', 'click', 'clik', 'please', 'properly', 'open'];
const REAL_WORDS = new Set('fill fills five film films fine fire fires mile miles pile piles tile tiles while life filed filled field fields fix flies pen oven opens opened clock cluck brick'.split(' '));
/** R163: the words with their typing slips put right ("fiules" → "files", "lcik" → "click"), for the checks here only. */
export const unslip = (text: string) =>
  String(text ?? '').replace(/[A-Za-z]{4,}/g, (w) => {
    const l = w.toLowerCase();
    return REAL_WORDS.has(l) || (MEANT.includes(l) && l !== 'clik') ? w : (MEANT.find((m) => slip(l, m)) ?? w).replace(/^clik$/i, 'click');
  });

const CHATTER = /^\s*(?:ok(?:ay|e|é)?|thanks?(?: you)?|thx|ty|dank(?: je| u)?(?: wel)?|dankjewel|bedankt|nice|cool|great|perfect|good(?: job)?|mooi|top|goed(?: zo)?|super|lol|haha+|hi|hey|hello|hoi|yes|no|ja|nee|bye|doei)[\s!.,]*$/i;
/** Another job than the model on the table. */
const OTHER =
  /\b(?:web\s?sites?|web\s?pages?|homepage|workflows?|loras?|checkpoints?|comfyui|e-?mails?|weather|weer(?:bericht)?|news|nieuws|recipes?|recept(?:en)?|translate|vertaal|python|javascript|typescript|react|docker|poems?|gedicht|songs?|liedje|story|verhaal|calendar|agenda)\b|\b(?:make|generate|create|draw|render|paint|maak|teken)\b[^.?!\n]{0,60}\b(?:images?|pictures?|pics?|photos?|drawings?|plaatjes?|afbeeldingen?|foto'?s?|tekening(?:en)?)\b/i;

/** Asks to have something explained, not a change. */
const EXPLAIN = /^\s*(?:please |can you |could you |kun je |kan je )?(?:explain|leg\b.{0,40}\buit\b|tell me about|vertel (?:me )?over|what (?:is|are) (?!wrong|this|that|it)|wat (?:is|zijn) (?!er mis|dit|dat|het))/i;

/** The chat has a fresh 3D model: is this message about it? Yes, unless it is small talk or clearly another job. */
export function about3d(text: string): boolean {
  const t = String(text ?? '').trim();
  return !!t && t.length <= 1200 && !CHATTER.test(t) && !EXPLAIN.test(t) && !OTHER.test(t);
}

/** The user names projects or sites themselves (then those tools stay in a 3D turn). */
export const namesProject = (text: string) => /\b(?:projects?|projecten|websites?|sites?|folders?|map(?:pen)?|repo|github)\b/i.test(String(text ?? ''));
/** R166: only what a 3D model can need stays in a 3D turn: with the block made, "show me the GUI" from an earlier message sent
 * the model to test_site and twice to list_models (AI models), 9 minutes, "Stuck at step 5". */
const FITS_3D = /^(?:make_3d_model|make_3d_from_picture|find_references|ask_user|web_search|search_web|fetch_page|look_at|memory_\w+)$/;
/** A program, game or site around the model: then a 3D turn keeps the coding tools. */
export const buildsApp = (text: string) => /\b(?:web\s?apps?|apps?|games?|spel(?:letje)?|html|javascript|code|programs?|programma)\b/i.test(String(text ?? ''));
export const astray3d = (name: string) => !FITS_3D.test(name);

const FILE_NOUN = String.raw`(?:files?|fiels?|fil|stl|glb|3mf|step|bestand(?:en)?|bestandje|downloads?|download ?link)`;
const FILE_ASK = new RegExp(
  String.raw`\b(?:give|gave|gives?|giving|gif|giv|gimme|hand|send|show|get|have|heb|hebben|download|geef|stuur|laat|toon|where|waar|link|need|want|wil)\b[^\n]{0,60}\b${FILE_NOUN}\b|^\s*(?:the |de |het )?${FILE_NOUN}\b|\b(?:give|gif|send|show|geef|stuur|download)\b(?: me| mij)? (?:it|them|hem|het|m|the model|het model)(?: to me| here| please| now| again| nog eens| even| nu)*[\s.!?]*$`,
  'i',
);
/** R163: "i can('t) click on them", "ik kan ze niet openen": the user wants to get at the files. */
const OPEN_ASK = /\b(?:can'?t|cannot|can|want|kan|kon|wil|how|hoe|doesn'?t|nothing)\b[^.!?\n]{0,30}\b(?:click|open|download|klik|klikken|openen|downloaden)\b/i;
/** "Give me the file properly", "waar is de stl": the card has to be there again. */
export const asksFile3d = (text: string) => {
  const t = unslip(text).trim();
  return t.length <= 160 && (FILE_ASK.test(t) || OPEN_ASK.test(t));
};

/** A question about the model ("how heavy is it?"): it may be answered without making a new version. */
export const asksOnly = (text: string) => {
  const t = String(text ?? '').trim();
  return /\?\s*$/.test(t) && !/\b(?:can|could|will|would|kun|kan|wil|zou)\b/i.test(t);
};

const SOLID =
  /\b(?:solid|massive|massief|massieve|filled(?:[- ]in)?|fill it|opgevuld|gevuld|dicht)\b|\bfull\b(?! of)|\bvolle?\b(?! met)|\b(?:not?|isn'?t|without|geen|niet|zonder)\b[^.!?\n]{0,24}\b(?:hollow|empty|bucket|open(?:ing)?|space|inside|hol|holle|leeg|lege|emmer|bak(?:je)?|ruimte)\b/i;
const HOLLOW = /\b(?:hollow|bucket|mug|cup|bowl|vase|pot|tray|bin|container|enclosure|open top|holle?|emmer|beker|mok|kom|vaas|bakje|doos|doosje|behuizing)\b/i;
/** Does the user want it solid? The newest message that says something about it decides. */
export function wantsSolid(messages: readonly string[]): boolean {
  for (const t of [...messages].reverse()) {
    // "make the handle solid" is about the handle, not the whole model.
    if (/\b(?:handles?|lid|base|bottom|walls?|legs?|handvat|oor|deksel|bodem|wand)\b/i.test(t) && !HOLLOW.test(t)) continue;
    if (SOLID.test(t)) return true;
    if (HOLLOW.test(t)) return false;
  }
  return false;
}

/** The script without its shell(...) steps: the same shape, solid. Undefined when there was none. */
export function withoutShell(script: string): string | undefined {
  let s = script;
  let hit = false;
  for (let guard = 0; guard < 20; guard++) {
    const m = /\|\s*shell\s*\(/.exec(s);
    if (!m) break;
    let i = m.index + m[0].length;
    for (let depth = 1; i < s.length && depth; i++) depth += s[i] === '(' ? 1 : s[i] === ')' ? -1 : 0;
    s = s.slice(0, m.index).replace(/[ \t]+$/, '') + s.slice(i);
    hit = true;
  }
  return hit ? s : undefined;
}
export const isHollow = (script: string) => /\b(?:shell|hollow)\s*\(/.test(script.replace(/#[^\n]*/g, ''));

export const NOT_CHANGED = (card: Model3dCard) =>
  `Nothing was made: you made no real make_3d_model call, so the user has nothing new. The newest model is still ${card.name} version ${card.version}. Reading or copying an old file, or writing about it, changes nothing. Call make_3d_model NOW (a real tool call) and make what the user asked in the last message: another object than ${card.name}: leave change_of out and give it its own name; a change of ${card.name}: change_of "${card.name}" with everything it needs. Then answer in one or two sentences.`;

export const honestNotChanged = (card: Model3dCard, dutch: boolean) =>
  dutch
    ? `Het is me nu niet gelukt: er is geen nieuw 3D-model gemaakt. Het nieuwste is nog steeds ${card.name} versie ${card.version}. Zeg het nog eens met andere woorden, of druk op Opnieuw.`
    : `I did not manage it this time: no new 3D model was made. The newest is still ${card.name} version ${card.version}. Say it once more in other words, or press Retry.`;

const FILLER =
  /^(?:click|klik|klikken|openen|downloaden|cant|cannot|not|niet|nothing|niks|doesnt|does|do|on|op|ze|them|those|these|all|alle|both|any|some|why|waarom|how|hoe|what|wat|there|daar|er|u|ur|your|jouw|still|again|with|met|work|works|werkt|give|gif|giv|gimme|send|show|get|download|open|geef|stuur|laat|toon|where|wheres|waar|is|are|zijn|i|ik|we|want|need|wil|can|could|you|u|kun|kan|je|to|naar|for|voor|in|here|hier|have|has|heb|hebben|zien|see|the|de|het|a|an|een|my|me|mij|mijn|it|them|their|m|hem|this|that|deze|dit|die|dat|now|nu|again|nog|eens|even|just|only|alleen|ok|okay|yes|ja|please|pls|plz|alsjeblieft|aub|proper|properly|proplery|properley|properlly|goed|correct|correctly|real|actual|link|links|3d|model|and|en|also|ook|format|formaat|then|dan|so|dus|bro|man|still|nou|stl|glb|3mf|step|files?|fiels?|fil|bestand|bestanden|bestandje|downloads?)$/i;
/** R161: the message asks for the file and for nothing else: code shows the card, no model makes a new one. */
export function onlyFile3d(text: string, card: Pick<Model3dCard, 'files'>): boolean {
  if (!asksFile3d(text)) return false;
  const words = unslip(text).toLowerCase().replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.every((w) => FILLER.test(w))) return false;
  const formats = words.filter((w) => /^(?:stl|glb|3mf|step)$/.test(w));
  return formats.every((f) => card.files.some((x) => x.format === f));
}

export const fileAnswer3d = (card: Model3dCard, size: string, dutch: boolean) =>
  dutch
    ? `Hier is ${card.name} versie ${card.version} (${size}). De kaart hieronder heeft de 3D-weergave en de downloads (${card.files.map((f) => f.format.toUpperCase()).join(', ')}).`
    : `Here is ${card.name} version ${card.version} (${size}). The card below has the 3D view and the downloads (${card.files.map((f) => f.format.toUpperCase()).join(', ')}).`;

type Box = { name: string; bboxMin?: readonly number[]; bboxMax?: readonly number[] };
/**
 * R161: "body = box(…)" and then "bucket = body | cut(hole)": Sculta exports both names, so the file held the block twice
 * and the uncut one filled the hole. A part that a later line builds on, and whose box holds or is held by the result, is
 * a helper: its name gets the underscore that hides it. Undefined: nothing to hide.
 */
export function hideHelpers(script: string, parts: readonly Box[]): string | undefined {
  const lines = script.split('\n').map((l) => l.replace(/#.*$/, ''));
  const inside = (a: Box, b: Box) =>
    !!a.bboxMin && !!a.bboxMax && !!b.bboxMin && !!b.bboxMax && [0, 1, 2].every((i) => a.bboxMin![i] >= b.bboxMin![i] - 1e-4 && a.bboxMax![i] <= b.bboxMax![i] + 1e-4);
  let out = script;
  let shown = parts.length;
  for (const p of parts) {
    if (shown < 2 || !/^[A-Za-z]\w*$/.test(p.name) || new RegExp(`\\b_${p.name}\\b`).test(script)) continue;
    // The result starts from this part ("bucket = body | …", "bucket = body"): only naming it (a lid placed on it) is no reason.
    const from = new RegExp(`^\\s*([A-Za-z]\\w*)\\s*=\\s*\\(*\\s*${p.name}\\s*(?:[|+&-]|\\)|$)`);
    const next = lines.map((l) => from.exec(l)?.[1]).filter((n) => n && n !== p.name);
    if (!next.some((n) => parts.some((q) => q.name === n && (inside(p, q) || inside(q, p))))) continue;
    out = out.replace(new RegExp(`(?<![\\w."'])${p.name}\\b`, 'g'), `_${p.name}`);
    shown--;
  }
  return out === script ? undefined : out;
}

/**
 * R161, R192: the last whole model script (Blender helpers, or Sculta) an answer wrote as text ("Call make_3d_model with the script above"), and a name for
 * the model. Undefined when there is none.
 */
export function scriptInText(text: string): { script: string; name: string } | undefined {
  const blocks = [...String(text ?? '').matchAll(/```([\w-]*)[^\n]*\n([\s\S]*?)```/g)]
    // Plain Python counts only when it names a part the way the Blender helpers do: box("body", …).
    .filter((m) => /^\s*units\(/m.test(m[2]) || /^(?:sculta)?$/i.test(m[1]) || (/^(?:python|py)$/i.test(m[1]) && /\b(?:box|ball|limb|cylinder|cone|tube|ring|lathe|plate|text3d|gear|thread|join|blend)\s*\(\s*f?["']/.test(m[2])))
    .map((m) => m[2].trim())
    .filter((s) => /^\s*[A-Za-z_]\w*\s*=/m.test(s) && /\b(?:box|cyl|sphere|cone|torus|tube|extrude|revolve|loft|sweep|ball|limb|cylinder|lathe|plate|join|blend|primitive_\w+_add)\s*\(/.test(s));
  const script = blocks[blocks.length - 1];
  if (!script) return undefined;
  const names = [...script.matchAll(/^([A-Za-z]\w*)\s*=(?!=)/gm)].map((m) => m[1]);
  return { script, name: names[names.length - 1] ?? 'model' };
}

/** R161: the make_3d_model arguments an answer wrote as text: a Sculta script, or the blocks as JSON ({ parts: […] }). */
export function callInText(text: string): { args: Record<string, unknown>; name: string } | undefined {
  for (const m of [...String(text ?? '').matchAll(/```[\w-]*[^\n]*\n([\s\S]*?)```/g)].reverse()) {
    if (!/^\s*\{[\s\S]*"parts"\s*:/.test(m[1])) continue;
    try {
      let o = JSON.parse(m[1]) as Record<string, unknown>;
      if (o.arguments && typeof o.arguments === 'object') o = o.arguments as Record<string, unknown>;
      if (!Array.isArray(o.parts) || !o.parts.length) continue;
      return { args: o, name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : 'model' };
    } catch {
      /* cut off or no JSON */
    }
  }
  const s = scriptInText(text);
  return s && { args: { script: s.script }, name: s.name };
}

const MAKES_A = /\b(?:make|create|design|build|model|maak|ontwerp|bouw)\b(?:\s+(?:me|mij|us|ons|now|nu|also|ook))*\s+(?:a|an|een|another|nog een|some)\s+([^.!?\n]*)/i;
const FEATURE =
  /^(?:\S+\s+){0,3}?(?:holes?|gat(?:en)?|gaten|handles?|handvat|oor|lid|deksel|slots?|gleuf|cuts?|gaps?|openings?|opening|edges?|rand(?:en)?|corners?|hoek(?:en)?|walls?|wand(?:en)?|bottom|bodem|top|sides?|kant(?:en)?|change|version|versie|copy|kopie|bit|beetje|little|lot|bigger|smaller|taller|thicker|thinner|higher|lower|groter|kleiner|hoger|dikker)\b(?=\s+(?:of|in|on|through|at|to|with|for|from|that|which|than|and|handles?|handvat|lid|holes?|base|walls?|\d|van|door|op|met|naar|en)\b|\s*$|\s*[,;:(])/i;
/** "make the third one that's 30 by 10 by 7", "maak er nog een": a model next to the others, not a change. */
const NTH = /\b(?:make|create|build|design|add|do|want|need|maak|bouw|wil)\b(?:\s+(?!the\b|de\b)\S+){0,3}\s+(?:(?:the|a|de|een)\s+)?(?:second|third|fourth|fifth|2nd|3rd|4th|5th|next|another|extra|tweede|derde|vierde|volgende|nog een)\s+(?:one|cube|box|block|model|object|file|stl|kubus|blok|doos|model|\d)/i;
/** R161: another object than the one on the table ("make a wall hook …"): it takes no sizes or wishes of the old one. */
export function newObject3d(text: string): boolean {
  if (NTH.test(String(text ?? ''))) return true;
  const t = String(text ?? '').replace(/\b(?:for|voor)\s+(?:the|my|this|that|de|het|mijn|deze|dit)\b/gi, 'for a');
  const m = MAKES_A.exec(t);
  if (!m || FEATURE.test(m[1])) return false;
  return !/\b(?:it|this|that|him|the|de|het|deze|dit|dat|hem|erin|eraan|erop)\b/i.test(t);
}
/** The user's messages about the object on the table: from the newest one that asked for a new object. */
export function sameObject(earlier: readonly string[], now: string): string[] {
  if (newObject3d(now)) return [];
  for (let i = earlier.length - 1; i >= 0; i--) if (newObject3d(earlier[i])) return earlier.slice(i);
  return [...earlier];
}

/** R161: code measured something wrong and the model stopped ("exactly 80 mm" under a card that says 8 mm). */
export const NOT_RIGHT = (name: string, version: number, fix: string) =>
  `Not right yet. Code measured ${name} version ${version}: ${fix}. Do not write an answer now. Call make_3d_model with change_of "${name}" and "edit": only the lines that change, the rest stays as it is (a model made from "parts": all its parts). A real tool call. Height is z, width is x, depth is y.`;
/** R287: a fault with a number behind it, not an opinion of the viewer. */
export const BY_CODE = '(measured by code)';
/** R208: the viewer named faults and the model stopped with "no further changes are needed". */
export const SHAPE_FAULTS = (name: string, version: number, list: readonly string[]) =>
  `Not done yet. A vision model looked at ${name} version ${version} and named these faults:\n${list.map((f) => `- ${f}`).join('\n')}\n${list.some((f) => f.includes(BY_CODE)) ? `What says "${BY_CODE}" was not the viewer: it is certain, with the number to use. Fix those first. ` : ''}Do not write an answer now. Call make_3d_model with change_of "${name}" and "edit" (only the lines that change, never the whole script again) and fix the biggest ones together in one go: change the options of creature() (proportions, colours, ears, horn, teeth, angry, spikes, pose) and add the missing parts with on(body.…). Leave out a fault that goes against the user's own words. A version that is worse is thrown back.`;
export const shapeLeft = (name: string, version: number, list: readonly string[], dutch: boolean) =>
  `${dutch ? `**Nog niet goed aan ${name} versie ${version}** (volgens de controle)` : `**Still off on ${name} version ${version}** (found by the check)`}:\n${list.slice(0, 5).map((f) => `- ${f}`).join('\n')}`;
export const honestWrong = (name: string, version: number, wrong: readonly string[], dutch: boolean) =>
  dutch
    ? `**${name} versie ${version} klopt nog niet helemaal.** Gemeten door code: ${wrong.join('; ')}. Zeg wat er anders moet, of druk op Opnieuw.`
    : `**${name} version ${version} is not fully right yet.** Measured by code: ${wrong.join('; ')}. Say what to change, or press Retry.`;

/** R161: "make a wall hook, 8 cm high": a thing with a size in mm or cm is a 3D model, also without the word 3D. */
export const sizedObject = (text: string) =>
  about3d(text) && newObject3d(text) && /\d\s?(?:mm|cm)\b/i.test(text) && !/\b(?:pictures?|images?|photos?|posters?|logos?|banners?|buttons?|css|html|svg|pdf|tables?|labels?|text|tekst|plaatje|afbeelding|knop|tabel|list|lijst|plan|drawing|tekening)\b/i.test(text);

const HOLES = /\b(?:screw ?|drill ?|schroef|boor)?(?:holes?|gat(?:en|je|jes)?|gaten)\b/i;
const NO_HOLES = /\b(?:no|without|remove|fill|close|delete|geen|zonder|verwijder|dicht|vul|weg)\b[^.!?\n]{0,30}\b(?:\w*holes?|\w*gat(?:en)?)\b|\b(?:\w*holes?|\w*gat(?:en)?)\b[^.!?\n]{0,20}\b(?:away|gone|out|weg|dicht)\b/i;
/** R161: does the user want holes in this object? The newest message about holes decides. */
export function wantsHoles(messages: readonly string[]): boolean {
  for (const t of [...messages].reverse()) {
    if (NO_HOLES.test(t)) return false;
    if (HOLES.test(t)) return true;
  }
  return false;
}
const MOVES = /\b(?:pos(?:e)?able|mov(?:e)?able|articulated|poseerba(?:ar|re)|bewee?gba(?:ar|re))\b|\b(?:arms?|legs?|limbs?|head|joints?|armen|benen|hoofd|gewrichten)\b[^.!?\n]{0,25}\b(?:can|must|should|that|kunnen|kan|moeten|moet|die)\b[^.!?\n]{0,15}\b(?:move|bend|turn|bewegen|buigen|draaien)\b/i;
const NO_MOVES = /\b(?:not|no|without|niet|geen|zonder)\b[^.!?\n]{0,20}\b(?:pos(?:e)?able|mov(?:e)?able|articulated|joints?|poseerba\w+|bewee?gba\w+|gewrichten)\b/i;
/** R312: does the user want limbs that move? 'print' = on the printed thing, 'pose' = it is enough to pose it on the screen. */
export function wantsMoves(messages: readonly string[]): 'print' | 'pose' | undefined {
  const newest = [...messages].reverse().find((t) => NO_MOVES.test(t) || MOVES.test(t));
  if (!newest || NO_MOVES.test(newest)) return undefined;
  return messages.some((t) => /\b(?:3d.?)?print/i.test(t)) ? 'print' : 'pose';
}
/** A script that takes nothing away can have no hole (a hook lost its two screw holes; the answer still named them). */
const MIDDLE_HOLE = /\b(?:holes?|gat|gaatje|bore)\b[^.\n]{0,40}\b(?:through|in|door|at)\s+(?:the\s+|het\s+|its\s+)?(?:exact\s+)?(?:middle|centre|center|midden)\b(?!\s+of\s+(?:each|every|the)\s+(?:side|edge|end|leg))/i;
/** R326: "one round hole of 5 mm through the middle" sat in the edge and nobody saw it: looked for in the made shape, in mm. */
export function middleHole(ask: string, t: Tris | undefined): string | undefined {
  const m = MIDDLE_HOLE.exec(ask);
  if (!m || !t?.length) return undefined;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  t.forEach((v, i) => ((lo[i % 3] = Math.min(lo[i % 3], v)), (hi[i % 3] = Math.max(hi[i % 3], v))));
  const mid = lo.map((v, i) => (v + hi[i]) / 2);
  const thin = ([0, 1, 2] as const).reduce((a, k) => (hi[k] - lo[k] < hi[a] - lo[a] ? k : a), 0 as 0 | 1 | 2);
  const open = (axis: 0 | 1 | 2, r = 0) => {
    const [a, b] = [0, 1, 2].filter((k) => k !== axis);
    return [[r, 0], [-r, 0], [0, r], [0, -r]].filter(([u, v]) => !crossings(t, axis, mid[a] + u, mid[b] + v).length).length;
  };
  const near = ask.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30);
  const d = Number(/(\d+(?:[.,]\d+)?)\s*mm/i.exec(near.slice(near.search(/\b(?:hole|gat|gaatje|bore)/i)))?.[1]?.replace(',', '.')) || undefined;
  const axis = ([0, 1, 2] as const).find((k) => open(k) === 4);
  const block = `{"axis":"${'xyz'[axis ?? thin]}","x":${+mid[0].toFixed(2)},"y":${+mid[1].toFixed(2)},"z":${+mid[2].toFixed(2)}${d ? `,"diameter":${d}` : ''}}`;
  if (axis === undefined) return `there is no hole right through the middle: "holes": [${block}], and take a wrong hole away`;
  if (d && (open(axis, d * 0.46) < 4 || open(axis, d * 0.54) > 0)) return `the hole in the middle is not ${d} mm wide: "holes": [${block}]`;
  return undefined;
}
export const noHoles = (script: string) => !/\b(?:cut|hole|tube|hollow|pipe|shell|diff|difference|subtract|holes)\s*[(=]|[\w)]\s+-\s+[A-Za-z_]/.test(script.replace(/#[^\n]*/g, ''));

const FILE_LINE = /\/api\/(?:projects|files)\/|\b[\w.-]+\.(?:stl|glb|3mf|step|sculta|blend)\b|-preview\.png\b|\.blocks\.json\b|\bcopy_chat_file\b|\bchats\/[\w-]+\/3d\b/i;
/** Does the answer hand out the model's files as text (names, dead links)? Then the card belongs under it. */
export const namesFiles3d = (answer: string, card: Pick<Model3dCard, 'name'>) => {
  const t = String(answer ?? '').toLowerCase();
  return new RegExp(`${card.name.toLowerCase().replace(/[^a-z0-9]+/g, '.?')}(?:-preview)?\\.(?:stl|glb|3mf|step|sculta|blend|py|png)`).test(t);
};
/** The card is under the answer: file lists, tables and links in the text (they opened a "site") are left out. */
export function withoutFileLines(answer: string): string {
  return String(answer ?? '')
    .split(/\n{2,}/)
    .map((p) => {
      if (!FILE_LINE.test(p)) return p;
      if (/^\s*\|/m.test(p)) return p.split('\n').filter((l) => !/^\s*\|/.test(l) && !FILE_LINE.test(l)).join('\n');
      return p.split('\n').filter((l) => !FILE_LINE.test(l)).join('\n');
    })
    // A small model says the same paragraph again after its tool call.
    .filter((p, i, all) => p.trim() && all.findIndex((q) => q.trim() === p.trim()) === i && !(/^(?:#{1,6} |\*\*)?[^\n.]{0,60}(?:files?|bestanden|downloads?|paths?|paden|project)[^\n.]{0,40}:?\**\s*$/i.test(p.trim()) && (i === all.length - 1 || !all[i + 1]?.trim())))
    .join('\n\n')
    .trim();
}

/** R165: every model of the chat, its newest version, oldest model first (at most 6). */
export function allCards(history: readonly unknown[]): Model3dCard[] {
  const by = new Map<string, Model3dCard>();
  for (const m of history as readonly Msg[])
    for (const e of m.events ?? [])
      if (e.type === 'model3d') {
        if (by.get(e.model.name)?.version === e.model.version) continue; // only shown again
        by.delete(e.model.name);
        by.set(e.model.name, e.model);
      }
  return [...by.values()].slice(-6);
}

/** "30 by 10 by 7" after a chat in cm means cm: the last unit the user wrote. */
export function withUnit(now: string, earlier: readonly string[]): string {
  const UNIT = /\d\s*(mm|cm|millimet(?:er|re)s?|centimet(?:er|re)s?|inch(?:es)?|m)\b/gi;
  // Sizes without a unit of their own ("30 by 10 by 7, with a hole of 2 cm"): the unit used nearby, this message first.
  const BARE = /\b\d+(?:[.,]\d+)?(?:\s*(?:x|×|by|bij|op)\s*\d+(?:[.,]\d+)?){1,2}(?![.,]?\d)(?!\s*(?:x|×|by|bij|op)\s*\d)(?!\s*(?:mm|cm|millimet|centimet|inch|m\b|"))/gi;
  const unit = [now, ...[...earlier].reverse()].map((t) => [...String(t).matchAll(UNIT)].map((m) => m[1]).at(-1)).find(Boolean);
  return unit ? now.replace(BARE, (d) => `${d.replace(/\s*(x|×|by|bij|op)\s*/gi, ` ${unit} x `)} ${unit}`) : now;
}

/** R165: what this message needs from the AI, next to the design guide. The AI writes the answer; the app adds the cards. */
export function turnNote3d(o: { cards: readonly Model3dCard[]; files: boolean; only: boolean; hollow?: string; fresh: boolean }): string {
  const out: string[] = ['Answer like a person: one to three plain sentences about what you made or changed (or the answer to the question). No file names, tool names, scripts or steps, and no headings.'];
  out.push('Do only what THIS newest message asks; requests in earlier messages are finished. Once the model is made and the check is right, write your answer and stop.');
  out.push('A model needs no plan, step or notes files: build it with make_3d_model. End with what is made and what is still off, never with an offer about lighting, rendering or art style.');
  if (o.files) out.push(`The user asks for files. The app itself puts the card (picture, 3D view, downloads) of ${o.cards.map((c) => `${c.name} v${c.version}`).join(', ')} under your answer: say in one or two sentences which models those are. Never write links, paths or a file table.`);
  if (o.only) out.push('Nothing has to be made for this message: do not call make_3d_model.');
  else if (o.files) out.push('Read the WHOLE message: when it also asks to make or change something, do that too with make_3d_model.');
  if (o.hollow) out.push(`${o.hollow} is still HOLLOW (shell) and the user does not want that: first make it solid with make_3d_model, change_of "${o.hollow}", without shell().`);
  if (o.fresh) out.push('This is ANOTHER model next to the ones in the chat: give it its own new name and leave change_of out.');
  return out.length ? `\nTHIS MESSAGE:\n- ${out.join('\n- ')}` : '';
}
