// R161: a chat that is about a 3D model. On 2026-12-23 "There needs to be a full square, like not an empty space, not like
// a bucket" had none of the change words, so the turn got no 3D tool: the model copied the old hollow file into a new
// project and called it solid. Now every message near a 3D card is about the model unless it clearly is not, "solid" is
// done by code, "give me the file" shows the card again, and an answer that made nothing may not say it did.
import type { ChatEvent, Model3dCard } from '@hivemind/shared';

type Msg = { role?: string; text?: string; events?: readonly ChatEvent[] };

/** The newest 3D card of the chat's last few answers (undefined: the talk is not about a model any more). */
export function recentCard(history: readonly unknown[], answers = 4): Model3dCard | undefined {
  const last = (history as readonly Msg[]).filter((m) => m.role === 'assistant').slice(-answers);
  for (const m of [...last].reverse()) for (const e of [...(m.events ?? [])].reverse()) if (e.type === 'model3d') return e.model;
  return undefined;
}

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
/** Tools that led a 3D turn astray: projects, files, sites, code. */
export const astray3d = (name: string) => /project|file|folder|site|code|command|build|github|git_|run_|deploy|workflow|todo|picture|copy|save/i.test(name);

const FILE_NOUN = String.raw`(?:files?|fiels?|fil|stl|glb|3mf|step|bestand(?:en)?|bestandje|downloads?|download ?link)`;
const FILE_ASK = new RegExp(
  String.raw`\b(?:give|gif|giv|gimme|send|show|get|download|geef|stuur|laat|toon|where|waar|link|need|want|wil)\b[^\n]{0,60}\b${FILE_NOUN}\b|^\s*(?:the |de |het )?${FILE_NOUN}\b|\b(?:give|gif|send|show|geef|stuur|download)\b(?: me| mij)? (?:it|them|hem|het|m|the model|het model)(?: to me| here| please| now| again| nog eens| even| nu)*[\s.!?]*$`,
  'i',
);
/** "Give me the file properly", "waar is de stl": the card has to be there again. */
export const asksFile3d = (text: string) => String(text ?? '').trim().length <= 160 && FILE_ASK.test(String(text ?? ''));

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
export const isHollow = (script: string) => /\bshell\s*\(/.test(script.replace(/#[^\n]*/g, ''));

export const NOT_CHANGED = (card: Model3dCard) =>
  `Nothing changed: you made no new version, the user still has ${card.name} version ${card.version}, the one they are not happy with. Reading or copying the old file changes nothing. Call make_3d_model NOW with change_of "${card.name}" and the WHOLE changed script (a real tool call), so that it does what the user asked. Then answer in one or two sentences.`;

export const honestNotChanged = (card: Model3dCard, dutch: boolean) =>
  dutch
    ? `Het is me niet gelukt om het model aan te passen: ${card.name} versie ${card.version} is nog steeds de oude. Zeg het nog eens met andere woorden, of druk op Opnieuw.`
    : `I did not manage to change the model: ${card.name} version ${card.version} is still the old one. Say it once more in other words, or press Retry.`;
