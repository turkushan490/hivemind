// How the chat agent makes pictures well, without a bigger model:
// 1. pick the LoRA that fits the subject (a character or style name) and a checkpoint of THAT LoRA's base family —
//    never FLUX unless the LoRA is a FLUX LoRA (FLUX Klein has none of the user's LoRAs);
// 2. make ONE test picture first and check it; change the settings until it passes (3 tries);
// 3. then make the rest, checking picture N while ComfyUI renders N+1, re-making the wrong ones with what was learned,
//    and stop as soon as the asked number of good pictures is there.
// Pure: ComfyUI, the vision model and the downloads come in as functions, so tests run with fakes.
import type { PictureStyle } from './chatImages.js';
import { buildPrompt, fixStep, plainTag, renderKey, TOP_WEIGHT, type PictureFix } from './pictureFix.js';

/** The base model family of a checkpoint or LoRA. LoRAs only work on a checkpoint of their own family. */
export type Family = 'flux' | 'pony' | 'illustrious' | 'sd3' | 'sd15' | 'sdxl' | 'other';

const FAMILY_RX: [Family, RegExp][] = [
  ['flux', /flux|klein/i],
  ['pony', /pony|pdxl|\bpny\b/i],
  ['illustrious', /illustrious|noob|ilxl|\bil(?:lu)?xl\b|(?:^|[-_ .])il(?:[-_ .]|$)/i],
  ['sd3', /\bsd[-_ ]?3/i],
  ['sd15', /sd[-_ ]?1\.?5|\bsd_?v1\b|\bv1-5\b|\b1\.5\b/i],
  ['sdxl', /sdxl|(?:^|[-_ .\d])xl(?:[-_ .\d]|$)|[a-z]XL/],
];

/** The family from the first hint that names one (file name first, then the LoRA's metadata). */
export function familyOf(...hints: (string | undefined)[]): Family {
  for (const h of hints) {
    if (!h) continue;
    for (const [f, rx] of FAMILY_RX) if (rx.test(h)) return f;
  }
  return 'other';
}

/** SDXL-based families can loosely share LoRAs when a family has no checkpoint of its own. */
const XL_LIKE = new Set<Family>(['sdxl', 'illustrious', 'pony']);

export interface LoraEntry {
  name: string;
  family: Family;
  /** Trigger words (from the LoRA's training tags), most used first. */
  triggers: string[];
}

/** Words in a name that say nothing about the subject. */
const GENERIC = new Set(
  'pokemon pokémon illustrious noobai noob pony sdxl sd15 flux klein lora loras lycoris locon model models version final style styles character characters concept anime art artist realistic realism photo photorealistic the and for with from v1 v2 v3 v4 v5 v10 xl il safetensors char chars good best new old test epoch nsfw sfw'.split(' '),
);
/**
 * Look/quality words in LoRA names ("hairier_male_body", "Smooth_Booster", "lighting", "minimax_h3_comfy…"): they say
 * how a picture looks, never WHO or WHAT it shows, so they never make a LoRA "fit" a request (2026-12-11: "body" picked
 * a body LoRA and "comfy" seven unrelated ones).
 */
// R78: body-shape words say how someone looks, never WHO: "chubby" picked a Tsubasa (My Hero Academia) LoRA for a Snorlax.
for (const w of 'chubby chubbie fat plump plumpy chunky thick thicc stocky pudgy round rotund obese skinny slim slender thin tall short tiny huge giant big small belly tummy cute kawaii adorable'.split(' '))
  GENERIC.add(w);
for (const w of 'body bodies male female man men woman women girl girls boy boys hair hairy hairier muscle muscular skin face faces hand hands eye eyes pose poses smooth smoother booster boost lighting light lights shadow shadows detail details detailed detailer enhancer enhance enhanced quality sharp sharpen color colors colour colours contrast slider sliders comfy comfyui minimax aesthetic cinematic beautiful pretty hires highres high low add more less better improve improved fix fixer tweak helper general generic universal background backgrounds render rendering texture textures film photo realism'.split(' '))
  GENERIC.add(w);
/**
 * Technical tokens of a LoRA file name ("vp1", "alpha1", "rank4", "reverse", "full"): they name no subject. Without this
 * a request that said "reverse" put contrastslider_vp1_reverse_alpha1.0_rank4_full on every Gengar picture (R23, 2026-12-11).
 */
const TECH = /^(?:vp|alpha|rank|fp|bf|epoch|ep|lr)\d*$|^(?:reverse|full)$/;
const isGeneric = (w: string) => GENERIC.has(w) || TECH.test(w);
/** Words of a request that are not a subject. */
const STOP = new Set(
  'make makes making picture pictures image images photo photos draw drawing render some more few one two three four five six seven eight nine ten please can you could would want need like look looks looking that this those these them they with without from into onto about very really also only each every all any its his her their our your for and the but not are was were been have has had will just than then there here what which who when where why how game asset assets sprite sprites expression expressions happy sad angry sleeping eating background white black blue red green cute small big large round'.split(
    ' ',
  ),
);

/** Lowercase name words: "char/Snorlax__-_Pokemon_Illustrious.safetensors" → snorlax, pokemon, illustrious. */
export function nameWords(name: string): string[] {
  return name
    .replace(/\.(safetensors|ckpt|pt|bin)$/i, '')
    .split(/[\\/]/)
    .pop()!
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9à-ÿ]+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w));
}

const subjectWords = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 3 && !STOP.has(w)));

export interface LoraMatch {
  lora: LoraEntry;
  /** The words of the request it matched. */
  words: string[];
  score: number;
  /** R78: a word of the LoRA's FILE NAME matched (not only a trigger word). */
  byName?: boolean;
}

/**
 * LoRAs whose name or trigger words name the request's subject ("snorlax", "pixel art"), best first. Generic words
 * (pokemon, illustrious, style…) never count, so a Pikachu request does not pick the Snorlax LoRA.
 */
export function matchLoras(request: string, loras: LoraEntry[]): LoraMatch[] {
  const words = subjectWords(request);
  const text = ` ${request.toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, ' ')} `;
  const out: LoraMatch[] = [];
  for (const lora of loras) {
    const hit = new Set<string>();
    let score = 0;
    let nameHit = false;
    for (const w of nameWords(lora.name))
      if (!isGeneric(w) && words.has(w) && !hit.has(w)) {
        hit.add(w);
        score += 2;
        nameHit = true;
      }
    for (const t of lora.triggers.slice(0, 8)) {
      const tt = t.toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, ' ').trim();
      // A trigger counts only when it names something: at least one word that is not a generic look/quality word.
      const names = tt.split(' ').some((w) => w.length >= 3 && !isGeneric(w) && !STOP.has(w));
      if (tt.length >= 4 && names && !GENERIC.has(tt) && !STOP.has(tt) && text.includes(` ${tt} `) && !hit.has(tt)) {
        hit.add(tt);
        score += 1;
      }
    }
    if (score) out.push({ lora, words: [...hit], score, ...(nameHit && { byName: true }) });
  }
  return out.sort((a, b) => b.score - a.score || a.lora.name.length - b.lora.name.length);
}

const DRAWN = /cartoon|anime|manga|pixel|pok[eé]mon|chibi|sprite|game asset|illustration|drawn|drawing|comic|kawaii|cute/i;
const PHOTO = /\bphoto|realistic|real life|photoreal/i;

/** R66: the user's own words ask for a photo / realism (never the prompts a model wrote: it adds "photorealistic" itself). */
export const wantsPhoto = (userWords: string) => PHOTO.test(userWords);
/** R66: a photoreal checkpoint ("irl/epiCRealismXL-Pure_fix", "realisticVision"). */
export const isPhotoModel = (model: string) => /realis|\breal\b|photo|(?:^|\/)irl\//i.test(model);

/** How well a checkpoint suits a request: the house look is drawn/anime (WAI Illustrious) unless a photo is asked for. */
function suits(c: string, request: string, sfw: boolean): number {
  let n = 0;
  if (/inpaint|refiner|vae/i.test(c)) n -= 10;
  // Few-step distilled models need their own steps/CFG: not with the normal settings.
  if (/dmd|lightning|turbo|hyper|lcm|distill|\d+\s?step/i.test(c)) n -= 4;
  const real = isPhotoModel(c);
  const wantsPhoto = PHOTO.test(request);
  // The default look is drawn/anime. A realistic checkpoint is only chosen when the request actually asks for a photo;
  // otherwise it is penalised so an anime/illustrious model wins by default (the user does not want realistic images).
  if (real && !wantsPhoto) n -= 3;
  if (real && wantsPhoto) n += 2;
  // WAI Illustrious (and other illustrious/noob anime bases) are the house standard for any drawn / default request.
  if (/wai|illustrious|noob/i.test(c) && !wantsPhoto) n += 2;
  if (sfw && /porn|nsfw|hentai|unholy|lewd|xxx/i.test(c)) n -= 3;
  return n;
}

/** Of the installed checkpoints, the best one of this family for the request. */
export function checkpointFor(family: Family, checkpoints: string[], o: { request?: string; sfw?: boolean } = {}): { name: string; exact: boolean } | undefined {
  // An unknown family never "matches" an unknown checkpoint (that could be anything, even a segmentation model).
  if (family === 'other') return undefined;
  // A checkpoint that says its family in its name ("waiIllustriousSDXL") is the family's plain model.
  const score = (c: string) => suits(c, o.request ?? '', o.sfw ?? true) + (c.toLowerCase().includes(family) ? 1 : 0);
  const sorted = [...checkpoints].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
  const exact = sorted.find((c) => familyOf(c) === family);
  if (exact) return { name: exact, exact: true };
  if (XL_LIKE.has(family)) {
    const near = sorted.find((c) => XL_LIKE.has(familyOf(c)));
    if (near) return { name: near, exact: false };
  }
  return undefined;
}

/** The family most LoRAs are for, among families that have an installed checkpoint (the user's "main" family). */
export function mainFamily(loras: LoraEntry[], checkpoints: string[]): Family | undefined {
  const counts = new Map<Family, number>();
  for (const l of loras) if (l.family !== 'other' && checkpointFor(l.family, checkpoints)?.exact) counts.set(l.family, (counts.get(l.family) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** A helper LoRA (lighting, detail, a drawing style), not a character. */
const HELPER = /light|detail|style|quality|enhanc|slider|tweak|add[-_ ]?more|hands?\b|eyes?\b|pixel|sketch|lineart|background/i;
/**
 * A slider or booster is a generic knob, never a subject: it is added to a picture only when the request names it
 * ("slider"). contrastslider_* was on every Gengar picture of the site run (R23, 2026-12-11).
 */
const KNOB = /slider|booster|enhancer|detailer|tweak/i;

export interface AutoStyle {
  style?: PictureStyle;
  /** The trigger words to put first in every prompt. */
  triggers: string[];
  /** What it picked and why, for a watch note. */
  note: string;
  /** A named subject that no installed LoRA fits (a candidate for a download). */
  missing?: string;
  /** R78: the family the missing LoRA must be for (the model the user asked for), when not the main family. */
  missingFamily?: Family;
}

const short = (n: string) => n.split(/[\\/]/).pop()!;

/**
 * The checkpoint + LoRAs for a request when the agent did not name a model: the LoRA that fits the subject and a
 * checkpoint of its base family; no fitting LoRA → a checkpoint of the family most LoRAs are for. FLUX only for a
 * FLUX LoRA, or when there is nothing else (or a reference picture must be kept, which only FLUX Klein can).
 */
export function autoStyle(o: { request: string; checkpoints: string[]; loras: LoraEntry[]; reference?: boolean; named?: string; sfw?: boolean; asks?: string }): AutoStyle {
  // R66: realism only when the USER asks for it (asks = their own words); the request also holds the model's prompts.
  const asks = o.asks ?? o.request;
  const pick = { request: asks, sfw: o.sfw ?? true };
  // A LoRA is used only when it fits the SUBJECT (and never an NSFW one in a safe-for-work picture): a word match in a long
  // site request put "View_Between_Legs_Fellatio + contrastslider" on every Gengar picture, 2026-12-11.
  const matches = matchLoras(o.request, o.loras).filter((m) => !(pick.sfw && NSFW_NAME.test(m.lora.name)));
  const usable = matches.filter((m) => checkpointFor(m.lora.family, o.checkpoints));
  // R78: a character LoRA only for the NAMED character (its name or trigger names it); with no name, only a LoRA whose
  // file name the request says — never one that matched a trigger word alone ("chubby" → a Tsubasa LoRA).
  const main = usable.find((m) => !HELPER.test(short(m.lora.name)) && (o.named ? loraNamesSubject(m.lora, o.named) : !!m.byName));
  if (main) {
    const ck = checkpointFor(main.lora.family, o.checkpoints, pick)!;
    // One helper LoRA that the request also names ("pixel art", "lighting"), of a family that fits the checkpoint.
    const helper = usable.find((m) => m !== main && HELPER.test(short(m.lora.name)) && (!KNOB.test(short(m.lora.name)) || KNOB.test(o.request)) && (m.lora.family === main.lora.family || (XL_LIKE.has(m.lora.family) && XL_LIKE.has(main.lora.family))));
    const loras = [{ name: main.lora.name, strength: 0.9 }, ...(helper ? [{ name: helper.lora.name, strength: 0.6 }] : [])];
    const triggers = [...new Set([...main.lora.triggers.slice(0, 2), ...(helper?.lora.triggers.slice(0, 1) ?? [])])].filter(Boolean);
    return {
      style: { model: ck.name, loras },
      triggers,
      note: `LoRA ${short(main.lora.name)} (strength 0.9) fits "${main.words.join(', ')}"${helper ? ` + ${short(helper.lora.name)} (0.6) for "${helper.words.join(', ')}"` : ''} — made for ${main.lora.family}, so the checkpoint is ${short(ck.name)} (${ck.exact ? 'same family' : `close family: no ${main.lora.family} checkpoint installed`})${triggers.length ? `; trigger words: ${triggers.join(', ')}` : ''}`,
    };
  }
  const missing = o.named;
  const why = matches.length ? `the fitting LoRA (${short(matches[0].lora.name)}) has no checkpoint of its family installed` : `no installed LoRA fits${missing ? ` "${missing}"` : ' this request'} (not installed here; use find_lora to look online)`;
  if (o.reference) return { triggers: [], note: `${why} — FLUX Klein draws it, because only it keeps the character of your reference picture`, ...(missing && { missing }) };
  // No LoRA fits: the house default is WAI Illustrious (anime), unless the request asks for a photo — then the user's
  // main family (which may be a realistic checkpoint) is used instead.
  if (!PHOTO.test(asks)) {
    const house = checkpointFor('illustrious', o.checkpoints, pick);
    if (house) return { style: { model: house.name }, triggers: [], note: `${why} — using ${short(house.name)}, the standard anime model (say “photo” or “realistic” for a photoreal model instead)`, ...(missing && { missing }) };
  }
  const fam = mainFamily(o.loras, o.checkpoints);
  const ck = fam ? checkpointFor(fam, o.checkpoints, pick) : undefined;
  if (ck && fam !== 'flux')
    return { style: { model: ck.name }, triggers: [], note: `${why} — using ${short(ck.name)}, a ${fam} checkpoint (the family most of your LoRAs are for), not FLUX`, ...(missing && { missing }) };
  return { triggers: [], note: `${why} — the default picture model draws it`, ...(missing && { missing }) };
}

/** A model name as stored in the settings ("waiIllustriousSDXL_v170") → the installed file, matching loosely. */
export function findModel(name: string, list: string[]): string | undefined {
  const want = name.trim().toLowerCase().replace(/\.(safetensors|ckpt|gguf)$/, '');
  if (!want) return undefined;
  const base = (n: string) => short(n).toLowerCase().replace(/\.(safetensors|ckpt|gguf)$/, '');
  return list.find((n) => n === name) ?? list.find((n) => base(n) === want) ?? list.find((n) => base(n).includes(want) || (want.length >= 6 && n.toLowerCase().includes(want)));
}

/** Words of a checkpoint name that never say which model the user means ("sdxl", "anime", "v170"). */
const NOT_A_MODEL_NAME = /^(?:v\d+\w*|sdxl|sd15|xl|il|ilxl|anime|realistic|real|photo|merge|mix|model|base|final|fp16|fp8|bf16|pruned|ema|noob|noobai|illustrious|pony|flux|dmd|lightning|turbo|hyper|lcm|nsfw|sfw|vae|inpaint|refiner|detail|style)$/;

/**
 * The checkpoint the user names in the request ("…512 by 512 by using wai" → waiIllustriousSDXL): a distinctive word
 * of its file name said as a whole word. The user's choice always comes first — the old code picked Nova Orange
 * because the Gengar LoRA said "sdxl", although the user asked for WAI.
 */
export function modelNamedIn(request: string, checkpoints: string[]): string | undefined {
  const text = ` ${request.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  let best: { name: string; hits: number } | undefined;
  for (const c of checkpoints) {
    if (/inpaint|refiner|vae/i.test(c)) continue;
    const ws = [...new Set(nameWords(c))].filter((w) => !NOT_A_MODEL_NAME.test(w) && !STOP.has(w) && !GENERIC.has(w));
    // A model is named by its FIRST distinctive word (its brand: "wai", "tales", "nova"): "Digital artwork of Gengar"
    // picked talesOfDigitalDesire as "the model you asked for" (2026-12-11).
    if (!ws.length || !text.includes(` ${ws[0]} `)) continue;
    const hits = ws.filter((w) => text.includes(` ${w} `)).length;
    if (hits && (!best || hits > best.hits)) best = { name: c, hits };
  }
  if (best) return best.name;
  // R78: two name words said together ("pony real" → duchaitenPonyReal_v20), generic ones included.
  for (const c of checkpoints) {
    if (/inpaint|refiner|vae/i.test(c)) continue;
    const ws = nameWords(c).filter((w) => !/^v\d/.test(w));
    for (let i = 0; i + 1 < ws.length; i++) if (text.includes(` ${ws[i]} ${ws[i + 1]} `) || text.includes(` ${ws[i]}${ws[i + 1]} `)) return c;
  }
  return undefined;
}

/**
 * R78: the checkpoint the user named most recently: the texts newest first (this message, then their earlier ones);
 * the first one that names a model wins ("go back to wai" after "use pony real").
 */
export function latestNamedModel(textsNewestFirst: string[], checkpoints: string[]): string | undefined {
  for (const t of textsNewestFirst) {
    const m = t ? modelNamedIn(t, checkpoints) : undefined;
    if (m) return m;
  }
  return undefined;
}

/** LoRAs of these families run on each other's checkpoints (all SDXL underneath); pony LoRAs stay on pony. */
const loraRunsOn = (lora: Family, ck: Family) => lora === ck || (lora !== 'pony' && ck !== 'pony' && XL_LIKE.has(lora) && XL_LIKE.has(ck));

/** FLUX.2 diffusion models (the unet + text encoder + VAE workflow); FLUX.1 needs other encoders and is left out. */
const FLUX2 = /flux[-_ .]?2|klein/i;

/** A FLUX.2 diffusion model as a style, with its text encoder and VAE found by name (else the stored files). */
export function flux2Style(unet: string, o: { clips?: string[]; vaes?: string[]; clip?: string; vae?: string }): PictureStyle {
  const clip = o.clips?.find((c) => /qwen[-_ ]?3[-_ ]?8b/i.test(c)) ?? o.clips?.find((c) => /qwen/i.test(c)) ?? o.clip;
  const vae = o.vaes?.find((v) => /flux[-_ ]?2/i.test(v)) ?? o.vae;
  return { model: unet, arch: 'flux2', ...(clip && { clip }), ...(vae && { vae }) };
}

/** The family a style draws with: a FLUX.2 diffusion model is flux, a checkpoint goes by its name. */
export const familyOfStyle = (s: PictureStyle): Family => (s.arch === 'flux2' ? 'flux' : familyOf(s.model));

export interface PictureCandidates extends AutoStyle {
  /** Best first: the first is used, the next ones when a model fails (error, missing file, wrong pictures twice). */
  list: PictureStyle[];
}

/**
 * Every installed picture model that fits a request, best first — no fixed default. The first is the LoRA's family
 * (a LoRA forces its family), else the preferred model (WAI Illustrious), else the best checkpoint for the request;
 * FLUX.2 first only to keep the look of an attached picture. Then the next candidates: other checkpoints of the same
 * family (keeping the LoRAs), the preferred one, close SDXL families, the rest, and FLUX.2 last.
 */
export function pictureCandidates(o: {
  request: string;
  checkpoints: string[];
  unets?: string[];
  clips?: string[];
  vaes?: string[];
  loras: LoraEntry[];
  /** The settings' preferred model (default WAI Illustrious). */
  preferred?: string;
  /** false: always the preferred model first (LoRAs only when they fit its family). */
  agentChooses?: boolean;
  /** A model the agent named itself: tried first. */
  given?: PictureStyle;
  reference?: boolean;
  named?: string;
  sfw?: boolean;
  /** The stored FLUX.2 encoder/VAE files, when none is found by name. */
  flux?: { clip?: string; vae?: string };
  max?: number;
  /** R66: the user's own words (realism and a named model count only from these); default: the request. */
  asks?: string;
  /** R78: the checkpoint the user named (this or a recent message, or a button pick): it always draws. */
  asked?: string;
}): PictureCandidates {
  const sfw = o.sfw ?? true;
  const asks = o.asks ?? o.request;
  const auto = autoStyle({ request: o.request, checkpoints: o.checkpoints, loras: o.loras, reference: o.reference, sfw, asks, ...(o.named && { named: o.named }) });
  const preferred = o.preferred ? findModel(o.preferred, o.checkpoints) : undefined;
  const asked = (o.asked && findModel(o.asked, o.checkpoints)) || modelNamedIn(asks, o.checkpoints);
  const fluxUnets = (o.unets ?? []).filter((u) => FLUX2.test(u) && !/inpaint|fill|controlnet|depth|canny/i.test(u));
  const flux = fluxUnets.map((u) => flux2Style(u, { clips: o.clips, vaes: o.vaes, ...o.flux }));
  const loras = auto.style?.loras;
  const lFam = auto.style?.loras?.length ? familyOf(auto.style.model) : undefined;
  const wantsPhoto = PHOTO.test(asks);
  let note = auto.note;
  let first: PictureStyle | undefined = o.given ?? auto.style;
  if (!o.given) {
    if (asked) {
      // The user named the model: it draws, with the fitting LoRA when that LoRA runs on it.
      // R78: the model decides the family: a LoRA of another family is dropped (never the model switched back); a LoRA
      // for the same character made for this family is used instead when one is installed.
      const aFam = familyOf(asked);
      const fits = !!lFam && loraRunsOn(lFam, aFam);
      const same = !fits && loras
        ? matchLoras(o.request, o.loras).find((m) => !HELPER.test(short(m.lora.name)) && loraRunsOn(m.lora.family, aFam) && (o.named ? loraNamesSubject(m.lora, o.named) : !!m.byName) && !(sfw && NSFW_NAME.test(m.lora.name)))
        : undefined;
      const use = fits ? loras : same ? [{ name: same.lora.name, strength: 0.9 }] : undefined;
      first = { model: asked, ...(use && { loras: use }) };
      note = `using ${short(asked)}, the model you asked for${loras ? (fits ? ` + LoRA ${loras.map((l) => short(l.name)).join(' + ')}` : `${same ? ` + LoRA ${short(same.lora.name)} (made for ${same.lora.family})` : ''} — the LoRA ${loras.map((l) => short(l.name)).join(' + ')} is for ${lFam}, so it is left out`) : ''}`;
      if (same) auto.triggers = same.lora.triggers.slice(0, 2).filter(Boolean);
      else if (!fits && loras) auto.triggers = [];
      if (!fits && !same && loras && o.named && aFam !== 'other' && aFam !== 'flux') {
        auto.missing = o.named;
        auto.missingFamily = aFam;
      }
    } else if (o.agentChooses === false && preferred) {
      // Fixed model: the preferred one, with the fitting LoRA only when it is of the same (or a close SDXL) family.
      const pf = familyOf(preferred);
      const fits = lFam && (lFam === pf || (XL_LIKE.has(lFam) && XL_LIKE.has(pf)));
      first = { model: preferred, ...(fits && loras && { loras }) };
      note = `using the preferred model ${short(preferred)} (the agent does not choose)${loras && !fits ? ` — the fitting LoRA is for ${lFam}, so it is left out` : ''}`;
    } else if (o.reference && flux.length) {
      first = flux[0];
    } else if (loras && lFam && preferred && auto.style?.model !== preferred && loraRunsOn(lFam, familyOf(preferred)) && !(wantsPhoto && !/realis|photo/i.test(preferred))) {
      // R75: not when the user asks for realism and the preferred model is an anime one (a realistic checkpoint of the
      // LoRA's family was picked for it).
      // The LoRA runs on the preferred model (WAI Illustrious; SDXL LoRAs too — it is SDXL underneath): that one draws.
      first = { model: preferred, loras };
      note = `${auto.note.split(' — ')[0]} — made for ${lFam}, so it runs on ${short(preferred)}, the preferred picture model`;
    } else if (!auto.style?.loras?.length && preferred && !(wantsPhoto && !/realis|photo/i.test(preferred))) {
      // No LoRA fits: the preferred model (WAI Illustrious) draws it.
      first = { model: preferred };
      note = `${auto.note.split(' — ')[0]} — using ${short(preferred)}, the preferred picture model`;
    }
  }
  const out: PictureStyle[] = [];
  const add = (s: PictureStyle | undefined) => {
    if (s && !out.some((x) => styleKey(x) === styleKey(s))) out.push(s);
  };
  add(first);
  // Then the same model with another LoRA, and without one (a LoRA can be what makes it look wrong).
  if (first && first.arch !== 'flux2' && first.loras?.length) {
    const ff = familyOf(first.model);
    // Another LoRA must name the subject too, and never an NSFW one in a safe-for-work list (a "View_Between_Legs_Fellatio"
    // LoRA was the fallback for a Gengar site, 2026-12-11).
    const subj = (o.named ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const namesSubject = (l: LoraEntry) => subj.length > 0 && subj.some((w) => `${short(l.name)} ${(l.triggers ?? []).join(' ')}`.toLowerCase().includes(w));
    const other = matchLoras(o.request, o.loras).find(
      (m) => !first!.loras!.some((l) => l.name === m.lora.name) && !HELPER.test(short(m.lora.name)) && loraRunsOn(m.lora.family, ff) && namesSubject(m.lora) && !(sfw && NSFW_NAME.test(m.lora.name)),
    );
    if (other) add({ model: first.model, loras: [{ name: other.lora.name, strength: 0.9 }] });
    add({ model: first.model });
  }
  const fam = first ? familyOfStyle(first) : lFam;
  if (preferred && first?.model !== preferred) add({ model: preferred, ...(loras && lFam && loraRunsOn(lFam, familyOf(preferred)) && { loras }) });
  const pick = { request: asks, sfw };
  const ranked = [...o.checkpoints].filter((c) => !/inpaint|refiner|vae/i.test(c)).sort((a, b) => suits(b, asks, sfw) - suits(a, asks, sfw) || a.localeCompare(b));
  // Same family as the first (the LoRA keeps working on these).
  if (fam && fam !== 'flux') for (const c of ranked) if (familyOf(c) === fam) add({ model: c, ...(loras && lFam === fam && { loras }) });
  if (preferred) add({ model: preferred, ...(loras && lFam && XL_LIKE.has(lFam) && XL_LIKE.has(familyOf(preferred)) && { loras }) });
  if (fam && XL_LIKE.has(fam)) for (const c of ranked) if (XL_LIKE.has(familyOf(c))) add({ model: c, ...(loras && lFam && XL_LIKE.has(lFam) && { loras }) });
  const best = checkpointFor('illustrious', o.checkpoints, pick)?.name;
  if (best) add({ model: best });
  for (const c of ranked) if (suits(c, o.request, sfw) >= 0 && familyOf(c) !== 'flux' && familyOf(c) !== 'other') add({ model: c });
  for (const f of flux) add(f);
  return { ...auto, note, list: out.slice(0, o.max ?? 6) };
}

/** LoRA file names that say they are sexual: never in a safe-for-work picture list. */
/** The LoRA names the subject (its file name or a trigger holds a word of it); with no known subject any match counts. */
export function loraNamesSubject(l: LoraEntry, named?: string): boolean {
  const subj = (named ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
  return !subj.length || subj.some((w) => `${short(l.name)} ${(l.triggers ?? []).join(' ')}`.toLowerCase().includes(w));
}

const NSFW_NAME = /fellatio|blowjob|nude|naked|nsfw|sex|porn|hentai|cum|pussy|penis|breasts?|nipples?|between[_ -]?legs|lewd|ahegao/i;

/** One model + LoRA recipe (two candidates with the same model but other LoRAs are different tries). */
export const styleKey = (s: PictureStyle) => `${s.arch ?? 'checkpoint'}|${s.model}|${(s.loras ?? []).map((l) => l.name).join('+')}`;

/** "waiIllustriousSDXL_v170 (illustrious checkpoint)" / "flux-2-klein-9b (FLUX.2 unet workflow)". */
export const styleLabel = (s: PictureStyle) =>
  `${short(s.model).replace(/\.safetensors$/, '')} (${s.arch === 'flux2' ? 'FLUX.2 unet workflow' : `${familyOf(s.model) === 'other' ? 'checkpoint' : `${familyOf(s.model)} checkpoint`}`}${
    s.arch === 'flux2' ? '' : s.loras?.length ? ` + LoRA ${s.loras.map((l) => short(l.name).replace(/\.safetensors$/, '')).join(' + ')}` : ', no LoRA'
  })`;

/**
 * R75: capitalized words that are never a character: views, framing, places, looks and plain English/Dutch words that
 * start a sentence ("Side view of Snorlax" made "Side" the character; the check then said "shows Snorlax, not Side").
 */
const NOT_A_NAME = new Set(
  (
    'side front back rear left right top bottom up down close closeup close-up full half wide low high far near view views angle angles shot shots portrait portraits landscape scene scenes ' +
    'realistic realism photorealistic photoreal photo photos photograph photography real hyperrealistic cinematic anime manga cartoon chibi pixel 3d render style styled detailed ' +
    'body head face upper lower standing sitting lying running walking flying sleeping eating smiling happy sad angry cute small big large tiny huge little giant fat thin tall short ' +
    'a an the in on at of for from to with without by near inside outside under over behind beside between after before during while when where what which who how why ' +
    'my his her their our your its it he she they we you me him them us there here today tonight morning evening night day sunset sunrise ' +
    'beautiful pretty nice good great best better new old young first second third last next another other same different more less many few some any all every each ' +
    'red blue green yellow orange purple pink black white grey gray brown golden silver dark light bright colorful colourful ' +
    'background foreground forest beach city street room house park garden sky sea ocean river mountain snow rain space field ' +
    'let lets let\'s just only maybe really very much try want need would should will could like love looks look keep put add remove change fix set turn put ' +
    'version variant variation copy same different another one two three four five six seven eight nine ten ' +
    // R79: a category, never the character ("Pokémon Trainer" made the subject "Pok").
    'pokémon pokemon pokémons pokemons trainer trainers digimon character characters creature creatures monster monsters hero heroes villain gym leader champion professor ' +
    // R79: sites, tools and drawing styles are no characters ("check Civitai for his trigger words").
    'civitai civit hugging huggingface google reddit danbooru gelbooru safebooru pixiv deviantart internet web online trigger triggers word words tag tags checkpoint checkpoints model models weight strength ' +
    'watercolor watercolour oil painting paint pastel sketch ink lineart pencil crayon digital illustration art artwork drawing manga-style ghibli-style ' +
    'zijkant zijaanzicht voorkant achterkant links rechts boven onder dichtbij ver vooraanzicht realistisch echt foto fotos tekening plaatje plaatjes afbeelding afbeeldingen ' +
    'maak teken geef laat toon kun kan wil graag een de het van met zonder op in aan bij voor naar uit en of maar ook nog nu dan dit dat deze die mijn jouw zijn haar hun ons ' +
    'mooi mooie leuk leuke klein kleine groot grote schattig schattige zelfde andere nieuwe nieuw'
  ).split(/\s+/),
);

/** A character / creature / style name in the request that a LoRA could exist for ("Snorlax", "Hatsune Miku"). */
export function namedSubject(request: string): string | undefined {
  const found = namesIn(request);
  return (found.find((f) => !f.start) ?? found[0])?.name;
}

/**
 * R79: every character named in the request, a name in the middle of a sentence first ("Sophocles holding Snorlax's
 * hand" → Sophocles, Snorlax). Unicode letters: "Pokémon" is one word (the ASCII \w stopped at "é" and made "Pok").
 */
export function namedSubjects(request: string): string[] {
  const found = namesIn(request);
  const out: string[] = [];
  for (const f of [...found.filter((x) => !x.start), ...found.filter((x) => x.start)]) if (!out.some((o) => o.toLowerCase() === f.name.toLowerCase())) out.push(f.name);
  return out;
}

/** R139: the names that only start a sentence ("Oké I want…"): capitalized anyway, so maybe no name at all. */
export function sentenceStartNames(request: string): string[] {
  const found = namesIn(request);
  return found.filter((f) => f.start && !found.some((x) => !x.start && x.name === f.name)).map((f) => f.name);
}

function namesIn(request: string): { name: string; start: boolean }[] {
  const skip = /^(I|I'm|I'll|Make|Please|Can|Could|Hey|Okay|Ok|Oké|Okey|Oke|Continue|Retry|Stop|Sure|Thanks|Thank|Sorry|Wait|Send|Find|Search|Download|Install|Get|Grab|Fetch|Try|Keep|Doe|Ga|Ja|Nee|Probeer|Zoek|Stuur|The|This|That|These|Those|Draw|Create|Give|Show|Use|And|But|So|Also|Then|Now|Yes|No|Check|Online|ComfyUI|Comfy|LoRA|Lora|Loras|LoRAs|WAI|Wai|Flux|FLUX|Illustrious|Pony|SDXL|Ask|Hey|If|Tell|Website|Site|NSFW|SFW|Nude|Naked|Sexy|Hentai|Lewd|Erotic|Explicit|Uncensored|Realistic|Photorealistic|Photo|Anime|Cartoon|Picture|Pictures|Image|Images|Generate|Render|Paint|Cute|Another|Again|More)$/i;
  // R78: a contraction is a plain word ("We've", "I'd", "Let's", "Don't"): "We've" became the character of a Snorlax.
  const plain = (w: string) => w.toLowerCase().replace(/['’]s$/, '');
  const common = (w: string) => skip.test(w) || /['’](?:ve|d|ll|re|m|t)$/i.test(w) || STOP.has(plain(w)) || NOT_A_NAME.has(plain(w));
  const found: { name: string; start: boolean }[] = [];
  for (const m of request.matchAll(/(?<![\p{L}\p{N}_'’-])(\p{Lu}[\p{L}\p{N}_'’-]{2,}(?:\s+\p{Lu}[\p{L}\p{N}_'’-]{2,})?)/gu)) {
    // R66: "NSFW Snorlax" names Snorlax — a skipped word in front is dropped, not the whole name.
    // R79: "Snorlax's hand" names Snorlax.
    const words = m[1].trim().split(/\s+/).map((w) => w.replace(/['’]s$|['’]$/, ''));
    // R75: "Side View" / "Full Body" — every word common: no name.
    while (words.length > 1 && common(words[0])) words.shift();
    while (words.length > 1 && common(words[words.length - 1])) words.pop();
    if (common(words[0])) continue;
    // A word right after a sentence start is capitalized anyway: a real name in the middle of a sentence wins.
    const before = request.slice(0, m.index ?? 0).trimEnd();
    found.push({ name: words.join(' ').replace(/['’]s$/, ''), start: !before || /[.!?:\n]$/.test(before) });
  }
  return found;
}

/**
 * R75: the subject an installed LoRA names in the request when the user wrote it in lower case ("side view of snorlax"
 * with Snorlax__Pokemon_Illustrious.safetensors installed → "Snorlax"). Generic LoRA words (pokemon, style, xl, v2…)
 * never count.
 */
export function loraSubject(request: string, loras: string[]): string | undefined {
  const said = new Set(request.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !STOP.has(w) && !NOT_A_NAME.has(w)));
  for (const l of loras) {
    if (HELPER.test(short(l)) || NSFW_NAME.test(l)) continue;
    const w = nameWords(l).find((x) => x.length >= 4 && said.has(x) && !LORA_GENERIC.test(x));
    if (w) return w[0].toUpperCase() + w.slice(1);
  }
  return undefined;
}
const LORA_GENERIC = /^(?:pokemon|pok[eé]mon|illustrious|noob|noobai|pony|sdxl|flux|lora|style|character|chara|detail|details|v\d.*|anime|realistic|photo|concept|xl|ilxl|epoch|final|slider|lighting|pixel)$/;

export interface JobPicture {
  n: number;
  path: string;
  prompt?: string;
}
export interface Verdict {
  ok?: boolean;
  problems: string[];
  /** R168: checked, but the check is not sure (with `details`: about what). */
  unsure?: true;
  details?: string;
}

export interface PictureJobDeps {
  /** Make ONE picture with these settings (ComfyUI); resolves when it is saved. */
  render(prompt: string, style: PictureStyle | undefined, remakeOf?: number): Promise<JobPicture>;
  /**
   * Make several pictures in ONE ComfyUI queue (they come back to back on the loaded model), in the order of the
   * prompts. It resolves with the pictures made so far: fewer than asked when a picture failed after some were made;
   * it rejects only when none was made. Used for the rest of the batch when the checker takes its turns on the GPU.
   */
  renderMany?(prompts: string[], style: PictureStyle | undefined, remakeOf?: (number | undefined)[]): Promise<JobPicture[]>;
  /** Let the vision model check one picture. */
  check(pic: JobPicture): Promise<Verdict>;
  /**
   * Check several pictures in one go: the vision model loads on the GPU once for all of them (ComfyUI lets go of it
   * first). Used when the checker and ComfyUI do not both fit in the GPU memory.
   */
  checkAll?(pics: JobPicture[]): Promise<Verdict[]>;
  /** After the test picture: whether the checker can check picture N while ComfyUI renders N+1 (both fit on the GPU). */
  together?(): Promise<boolean>;
  /** A watch note for the user. */
  note(text: string, warn?: boolean): void;
  /** A wrong picture: what the next try changes (shown under the picture). */
  learned?(pic: JobPicture, change: string): void;
  /**
   * The model failed (an error, a missing file, or two wrong pictures in a row): the next candidate, with the workflow
   * of its family (it says so in one line itself) — undefined: there is none left.
   */
  fallback?(why: string, failed: PictureStyle | undefined): PictureStyle | undefined;
  /**
   * R74: a wrong picture is first held against the LoRA's card (missing trigger words, not the recommended weight):
   * what to change, or undefined when the card has nothing to change (then the usual fixes run).
   */
  cardFix?(style: PictureStyle | undefined, prompt: string): { style?: PictureStyle; add: string[]; note: string } | undefined;
  signal: AbortSignal;
}

export interface PictureJobResult {
  good: JobPicture[];
  /** Pictures that failed and were not replaced. */
  bad: { pic: JobPicture; problems: string[] }[];
  /** Pictures that failed but were replaced by a good one (no longer needed). */
  replaced: JobPicture[];
  learned: string[];
  style?: PictureStyle;
  /** The test picture never passed: the batch was not made. */
  testFailed?: boolean;
  /** Pictures whose check gave no verdict (checker failed / GPU busy): made, but NOT counted as good. */
  unchecked: JobPicture[];
  /** The models it switched to (after errors or wrong pictures), in order. */
  switched: string[];
}

const has = (problems: string[], rx: RegExp) => problems.some((p) => rx.test(p));

/** R148: a check that threw: "not checked" WITH the reason (it was an empty verdict, said nowhere). */
const checkFailed = (e: unknown): Verdict => ({ problems: [`not checked: the check failed (${String((e as Error)?.message ?? e).slice(0, 160)})`] });

/**
 * What a failed check teaches: a stronger character LoRA when it does not look like the character, a weaker one when
 * bodies melt or double, and tags for the prompt and the negative. Returns the changed settings and a short note.
 */
export function learnFrom(
  problems: string[],
  style: PictureStyle | undefined,
  fix: PictureFix,
  sfw = true,
  others = false,
  ctx: { made?: string; asked?: string } = {},
): { style?: PictureStyle; note: string; maxed: string[] } {
  const changes: string[] = [];
  // R143: the note names only what is NEW in this try (it repeated everything ever learned as if it were new).
  const hadPrompt = new Set(fix.prompt);
  const hadNegative = new Set(fix.negative);
  let st = style ? { ...style, ...(style.loras && { loras: style.loras.map((l) => ({ ...l })) }) } : undefined;
  const main = st?.loras?.[0];
  if (has(problems, /does not look|doesn'?t look|wrong (?:character|species|shape|colou?r)|not the same|missing|different|costume|person|human/i)) {
    if (main && (main.strength ?? 1) < 1.2) {
      main.strength = Math.round(Math.min(1.2, (main.strength ?? 1) + 0.15) * 100) / 100;
      changes.push(`character LoRA stronger (${main.strength})`);
    }
    fix.prompt.add('accurate character design');
    // R71: not when a human or a second subject was asked for ("Snorlax with a man": "no humans" made the man go away).
    if (!others && has(problems, /costume|person|human/i)) {
      fix.negative.add('human');
      fix.negative.add('costume');
      fix.prompt.add('no humans');
    }
  }
  // The picture check names the parts it misses ('missing "long tail"', "missing the tail"). R143: each climbs a ladder
  // against the prompt the picture was really made with: added → stronger right behind the subject → maxed; words that
  // fight the fix go out. R71: never "solo"/"no humans" when a human or a second subject was asked for.
  const step = fixStep(problems, fix, { made: ctx.made ?? '', ...(ctx.asked !== undefined && { asked: ctx.asked }), flux: st?.arch === 'flux2', others });
  const stepPrompt = new Set(step.changes.filter((c) => /^prompt \+ "/.test(c)).map((c) => c.slice(10, -1)));
  if (has(problems, /extra|merged|melt|cut in half|second|copy|duplicate|two |more of|limbs|heads?\b|paws?\b/i)) {
    if (main && (main.strength ?? 1) > 1.0) {
      main.strength = Math.round(((main.strength ?? 1) - 0.1) * 100) / 100;
      changes.push(`character LoRA a bit weaker (${main.strength})`);
    }
    if (!others) for (const t of ['solo', 'single character']) fix.prompt.add(t);
    for (const t of ['duplicate', 'multiple views', 'extra limbs', 'merged bodies']) fix.negative.add(t);
  }
  if (has(problems, /text|letters|watermark|signature/i)) for (const t of ['text', 'watermark', 'signature']) fix.negative.add(t);
  // R64: only a locked (safe-for-work) chat learns "nsfw, nude" for the negative; an unlocked chat never gets them.
  if (sfw && has(problems, /nsfw|nud|sexual/i)) for (const t of ['nsfw', 'nude']) fix.negative.add(t);
  if (st && fix.negative.size) {
    const neg = new Set((st.negative ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    for (const t of fix.negative) neg.add(t);
    st = { ...st, negative: [...neg].join(', ') };
  }
  // Only what is new: tags added now (the ladder says its own), then the ladder's other steps, then the new negatives.
  const added = [...fix.prompt].filter((t) => !hadPrompt.has(t) || stepPrompt.has(plainTag(t)));
  if (added.length) changes.push(`prompt + "${added.join(', ')}"`);
  changes.push(...step.changes.filter((c) => !/^prompt \+ "|^negative \+ "/.test(c) && !/in the negative$/.test(c)));
  const negNew = [...fix.negative].filter((t) => !hadNegative.has(t));
  if (negNew.length && st) changes.push(`negative + "${negNew.join(', ')}"`);
  if (step.maxed.length) changes.push(`${step.maxed.map((t) => `'${t}'`).join(', ')} still missing at the top weight (${TOP_WEIGHT}) — the prompt cannot push ${step.maxed.length > 1 ? 'them' : 'it'} further`);
  return { style: st, note: changes.join('; ') || 'nothing in the prompt or settings to change for this — only a new seed', maxed: step.maxed };
}

/**
 * The prompt with the trigger words first and what was learned: R143 also the wanted character first, the boosted
 * tags right behind the subject at their weight and the words that fought a fix taken out (plain words for FLUX.2).
 */
export function withLearned(prompt: string, triggers: string[], fix: Set<string> | PictureFix, o: { flux?: boolean; subject?: string } = {}): string {
  return buildPrompt(prompt, triggers, fix, o);
}

/**
 * Makes `prompts.length` good pictures: one test picture first (2+ pictures), changed and tried again until it passes
 * (3 tries); then the rest — the check of each picture running while the next one renders when both fit on the GPU,
 * else in turns: render a batch, check the whole batch in one load of the checker, render the remakes, check those;
 * a wrong picture is made again for its slot with what was learned; it stops at the asked number of good pictures (or
 * the render budget).
 */
export async function runPictureJob(
  o: {
    prompts: string[];
    style?: PictureStyle;
    triggers?: string[];
    testTries?: number;
    fix?: PictureFix;
    sfw?: boolean;
    others?: boolean;
    skipTest?: boolean;
    /** R143: the user's own words: what they asked for is never "fixed" away (a sleeping Snorlax keeps closed eyes). */
    asked?: string;
    /** R143: the subject's name: boosted tags go right behind it in the prompt. */
    subject?: string;
  },
  d: PictureJobDeps,
): Promise<PictureJobResult> {
  const want = o.prompts.length;
  const triggers = o.triggers ?? [];
  const tries = o.testTries ?? 3;
  // What earlier jobs of this turn learned is used from the first picture on.
  const fix = o.fix ?? { prompt: new Set<string>(), negative: new Set<string>() };
  let style = o.style;
  /** The prompt of a slot with what was learned (R143: weights only for a model that reads them). */
  const promptFor = (slot: number) => withLearned(o.prompts[slot], triggers, fix, { flux: style?.arch === 'flux2', ...(o.subject && { subject: o.subject }) });
  /** R143: what each picture was really made with (prompt + settings): a retry must change one of them. */
  const sent = new Map<number, { prompt: string; key: string }>();
  const remember = (pic: JobPicture, prompt: string) => sent.set(pic.n, { prompt, key: renderKey(prompt, style) });
  const learned: string[] = [];
  const good: (JobPicture | undefined)[] = new Array(want).fill(undefined);
  const failed = new Map<number, { pic: JobPicture; problems: string[] }>();
  const replaced: JobPicture[] = [];
  const unchecked: JobPicture[] = [];
  const switched: string[] = [];
  // Each picture gets 3 tries at most per model, like the test picture.
  const tried = new Map<number, number>();
  let renders = 0;
  // Two wrong pictures in a row on one model: the next model is tried (with the fallback).
  let wrongInRow = 0;
  let extraTries = 0;
  // Room for a few re-makes, never an endless loop (a model switch adds room for the new model's own tries).
  let budget = want + Math.max(2, Math.ceil(want / 2)) + (want >= 2 ? tries - 1 : 0);
  const switchModel = (why: string): boolean => {
    const next = d.fallback?.(why, style);
    if (!next) return false;
    // R143: the negative learned so far goes with it (the new model started without it).
    const neg = new Set([...(next.negative ?? '').split(','), ...fix.negative].map((s) => s.trim()).filter(Boolean));
    style = neg.size ? { ...next, negative: [...neg].join(', ') } : next;
    wrongInRow = 0;
    switched.push(next.model);
    budget += Math.min(want, 2) + 1;
    // The new model gets its own tries for every slot that is not good yet.
    tried.clear();
    return true;
  };
  /** One render; a model that fails (error, missing file) is swapped for the next candidate by itself. */
  // R50: a picture made again for a wrong one says which (the chat folds the wrong one under it).
  const render = async (prompt: string, remakeOf?: number): Promise<JobPicture> => {
    for (;;) {
      try {
        const pic = await d.render(prompt, style, remakeOf);
        remember(pic, prompt);
        return pic;
      } catch (e) {
        if (d.signal.aborted || !switchModel(`failed: ${(e as Error).message.slice(0, 160)}`)) throw e;
      }
    }
  };
  /**
   * A batch of renders: one ComfyUI queue when the job can (renderMany: the pictures come back to back on the loaded
   * model), else one after the other. A model that fails with nothing made is swapped like a single render.
   */
  const renderBatch = async (prompts: string[], remakeOf: (number | undefined)[] = []): Promise<JobPicture[]> => {
    if (!d.renderMany) {
      const out: JobPicture[] = [];
      for (const [i, p] of prompts.entries()) out.push(await render(p, remakeOf[i]));
      return out;
    }
    for (;;) {
      try {
        const pics = await d.renderMany(prompts, style, remakeOf);
        pics.forEach((pic, i) => remember(pic, prompts[i]));
        return pics;
      } catch (e) {
        if (d.signal.aborted || !switchModel(`failed: ${(e as Error).message.slice(0, 160)}`)) throw e;
      }
    }
  };
  // R74: the LoRA card is read first, once per model (after that the usual fixes may move the weight on).
  const cardFixed = new Set<string>();
  const learn = (slot: number, pic: JobPicture, v: Verdict) => {
    const problems = v.problems.length ? v.problems : ['does not show what was asked'];
    const key = style ? styleKey(style) : '';
    const made = sent.get(pic.n) ?? { prompt: pic.prompt ?? promptFor(slot), key: renderKey(pic.prompt ?? promptFor(slot), style) };
    const cf = !cardFixed.has(key) ? d.cardFix?.(style, made.prompt) : undefined;
    if (!cardFixed.has(key)) cardFixed.add(key);
    const l = cf
      ? (() => {
          for (const t of cf.add) fix.prompt.add(t);
          return { style: cf.style, note: `LoRA card first: ${cf.note}`, maxed: [] as string[] };
        })()
      : learnFrom(problems, style, fix, o.sfw ?? true, o.others ?? false, { made: made.prompt, ...(o.asked !== undefined && { asked: o.asked }) });
    style = l.style ?? style;
    let note = l.note;
    // R143: never the same prompt, negative and settings again: a part at the top weight, or nothing left to change,
    // goes to another model or LoRA when there is one — else the note says that only the seed is new.
    const same = renderKey(promptFor(slot), style) === made.key;
    const stuck = l.maxed.length > 0 || same;
    const old = failed.get(slot);
    if (old) replaced.push(old.pic);
    failed.set(slot, { pic, problems });
    const why = l.maxed.length ? `still misses ${l.maxed.map((t) => `'${t}'`).join(', ')} at the top weight` : same ? 'has nothing left to change in the prompt or settings' : 'made 2 wrong pictures in a row';
    wrongInRow++;
    if ((stuck || wrongInRow >= 2) && switchModel(why)) {
      extraTries++;
      note = `${note}; switching to another model (${short(style?.model ?? '')}${style?.loras?.length ? ` + ${style.loras.map((x) => short(x.name)).join(' + ')}` : ', no LoRA'})`;
      d.learned?.(pic, note);
      learned.push(`picture ${pic.n}: ${problems.join('; ')} → another model: ${short(style?.model ?? '')}`);
      return note;
    }
    if (same && !/only a new seed/.test(note)) note = `${note} — nothing else is left to change and no other model fits: only the seed is new`;
    else if (same) note = `${note}; no other model fits either`;
    else if (l.maxed.length) note = `${note}; no other model or LoRA fits to try instead`;
    d.learned?.(pic, note);
    learned.push(`picture ${pic.n}: ${problems.join('; ')} → ${note}`);
    return note;
  };
  /** No verdict (the checker failed or the GPU stayed busy): kept, but never counted as a good picture. */
  const notChecked = (slot: number, pic: JobPicture) => {
    unchecked.push(pic);
    good[slot] = pic;
    const old = failed.get(slot);
    if (old) {
      replaced.push(old.pic);
      failed.delete(slot);
    }
  };
  const passed = (slot: number, pic: JobPicture) => {
    wrongInRow = 0;
    good[slot] = pic;
    const old = failed.get(slot);
    if (old) {
      replaced.push(old.pic);
      failed.delete(slot);
    }
  };

  // 1. The test picture: the settings are only trusted once one picture passed.
  let start = 0;
  // R75: "Make them anyway" (the user's choice after a failed test picture): no gate, every picture is still checked.
  if (want >= 2 && !o.skipTest) {
    // A model switch gives the new model its own tries (at most two switches' worth).
    const maxTries = () => tries + Math.min(extraTries, 2) * 2;
    for (let t = 1; t <= maxTries() && !d.signal.aborted; t++) {
      d.note(`Rendering the test picture${t > 1 ? ` (try ${t} of ${maxTries()})` : ''}…`);
      const pic = await render(promptFor(0), failed.get(0)?.pic.n);
      renders++;
      const v = await d.check(pic).catch(checkFailed);
      if (v.ok !== false) {
        if (v.ok === true) passed(0, pic);
        else notChecked(0, pic);
        // Not checked (GPU busy) is never "passed": said as it is, and the user is asked at the end.
        d.note(
          v.ok === true
            ? `The test picture (picture ${pic.n}) passed${t > 1 ? ` on try ${t}` : ''} — making the other ${want - 1} with these settings`
            : v.unsure
              ? `The check is not sure about the test picture (picture ${pic.n}): ${(v.details ?? v.problems[0] ?? 'it could not tell').replace(/^not sure:\s*/i, '')} — making the other ${want - 1} with these settings`
              : `The test picture (picture ${pic.n}) could NOT be checked — making the other ${want - 1} unchecked; you are asked about the check at the end`,
          v.ok !== true,
        );
        break;
      }
      const change = learn(0, pic, v);
      d.note(`The test picture (picture ${pic.n}, try ${t} of ${maxTries()}) is wrong: ${v.problems.join('; ') || 'does not show what was asked'}${t < maxTries() ? ` — changing: ${change}` : ''}`, true);
    }
    if (!good[0]) {
      if (!d.signal.aborted) d.note(`The test picture failed ${tries} times — not making the other ${want - 1} with settings that do not work`, true);
      return { good: [], bad: [...failed.values()], replaced, learned, style, testFailed: true, unchecked, switched };
    }
    start = 1;
  }

  const queue = Array.from({ length: want - start }, (_, i) => i + start);
  const goodCount = () => good.filter(Boolean).length;
  const done = (): PictureJobResult => ({ good: good.filter((p): p is JobPicture => !!p && !unchecked.includes(p)), bad: [...failed.values()], replaced, learned, style, unchecked, switched });
  const wrong = (slot: number, pic: JobPicture, v: Verdict) => {
    const change = learn(slot, pic, v);
    if (renders < budget && (tried.get(slot) ?? 0) < tries) {
      queue.push(slot);
      d.note(`Picture ${pic.n} is wrong (${v.problems.join('; ') || 'does not show what was asked'}) — remaking it: ${change}`, true);
    }
  };

  // 2a. The checker and ComfyUI do not both fit on the GPU: they take turns. Render a batch, then check all of it in one
  // load of the checker, then render the remakes, and so on.
  const overlap = !queue.length || !d.checkAll || !d.together ? true : await d.together().catch(() => false);
  if (!overlap) {
    while (!d.signal.aborted && goodCount() < want && queue.length && renders < budget) {
      const n = Math.min(queue.length, budget - renders, want - goodCount());
      d.note(`Rendering ${n} picture${n > 1 ? 's' : ''}${n > 1 && d.renderMany ? ' in one ComfyUI queue' : ''}…`);
      const slots = queue.splice(0, n);
      for (const slot of slots) tried.set(slot, (tried.get(slot) ?? 0) + 1);
      const pics = await renderBatch(
        slots.map((slot) => promptFor(slot)),
        slots.map((slot) => failed.get(slot)?.pic.n),
      );
      renders += pics.length;
      // Not rendered (the queue stopped at a failure): they go back to the front, in their order.
      queue.unshift(...slots.slice(pics.length));
      if (!pics.length || d.signal.aborted) break;
      const batch = pics.map((pic, i) => ({ slot: slots[i], pic }));
      const vs = await d.checkAll!(pics).catch((e: unknown): Verdict[] => pics.map(() => checkFailed(e)));
      batch.forEach((b, i) => {
        const v = vs[i] ?? { problems: [] };
        if (v.ok === true) passed(b.slot, b.pic);
        else if (v.ok === undefined) notChecked(b.slot, b.pic);
        else wrong(b.slot, b.pic, v);
      });
    }
    return done();
  }

  // 2b. Both fit (or the checker needs no GPU): ComfyUI renders the next picture while the checker looks at the last one.
  const pending = new Set<Promise<void>>();
  while (!d.signal.aborted && (queue.length || pending.size)) {
    if (goodCount() >= want) break;
    // Enough pictures are being checked to reach the count: wait for those checks before rendering more.
    if (!queue.length || renders >= budget || goodCount() + pending.size >= want) {
      if (!pending.size) break;
      await Promise.race(pending);
      continue;
    }
    const slot = queue.shift()!;
    tried.set(slot, (tried.get(slot) ?? 0) + 1);
    const pic = await render(promptFor(slot), failed.get(slot)?.pic.n);
    renders++;
    const c: Promise<void> = d
      .check(pic)
      .catch(checkFailed)
      .then((v) => (v.ok === true ? passed(slot, pic) : v.ok === undefined ? notChecked(slot, pic) : wrong(slot, pic, v)))
      .finally(() => pending.delete(c));
    pending.add(c);
  }
  await Promise.all(pending);
  return done();
}

/** R85: a character the request names whose installed LoRA was left out because it is made for another family. */
export interface DroppedCharacter {
  /** The character's name ("Snorlax"). */
  subject: string;
  /** The installed LoRA that was left out, and its family. */
  lora: string;
  loraFamily: Family;
  /** The family of the model that draws (the LoRA to look for). */
  family: Family;
  /** An installed LoRA for this character that DOES run on the model (used instead of a download). */
  installed?: LoraEntry;
}

/**
 * R85: every character LoRA the request names by file name ("char/Snorlax.safetensors" for "… and Snorlax") that does
 * not run on the checkpoint that draws, where no LoRA in use names that character. Each one must end up with a LoRA of
 * the checkpoint's family or an explicit reason — never just dropped.
 */
export function droppedCharacters(o: { request: string; loras: LoraEntry[]; model: string; used: string[] }): DroppedCharacter[] {
  const fam = familyOf(o.model);
  if (fam === 'flux' || fam === 'other') return [];
  const used = o.loras.filter((l) => o.used.includes(l.name));
  const usedText = [...used.map((l) => `${short(l.name)} ${(l.triggers ?? []).join(' ')}`), ...o.used.map(short)].join(' ').toLowerCase();
  const out: DroppedCharacter[] = [];
  for (const m of matchLoras(o.request, o.loras)) {
    if (!m.byName || HELPER.test(short(m.lora.name)) || o.used.includes(m.lora.name)) continue;
    const words = m.words.filter((w) => short(m.lora.name).toLowerCase().includes(w));
    if (!words.length || words.some((w) => usedText.includes(w))) continue;
    const subject = words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
    if (out.some((d) => d.subject.toLowerCase() === subject.toLowerCase())) continue;
    // A second named character whose LoRA runs on the model but was not picked (only one main LoRA is): add it too.
    if (loraRunsOn(m.lora.family, fam)) {
      out.push({ subject, lora: m.lora.name, loraFamily: m.lora.family, family: fam, installed: m.lora });
      continue;
    }
    const installed = o.loras.find((l) => l !== m.lora && loraRunsOn(l.family, fam) && !HELPER.test(short(l.name)) && words.every((w) => short(l.name).toLowerCase().includes(w)));
    out.push({ subject, lora: m.lora.name, loraFamily: m.lora.family, family: fam, ...(installed && { installed }) });
  }
  return out;
}


/**
 * R101: what a locked view (a normal chat, or the screen while not unlocked) may see of ComfyUI: only the preferred
 * picture model and the LoRAs HiveMind put in loras/HiveMind/ for normal chats. Unlocked: everything.
 */
export function forLock<T extends { checkpoints: string[]; unets?: string[]; loras: (string | { name: string })[] }>(
  m: T,
  o: { unlocked: boolean; preferred?: string; locked?: (name: string) => boolean },
): T {
  if (o.unlocked) return m;
  const pref = o.preferred ? findModel(o.preferred, m.checkpoints) : undefined;
  const visible = (n: string) => {
    if (o.locked) return !o.locked(n);
    const x = n.replace(/\\/g, '/');
    return /^HiveMind\//i.test(x) && !/^HiveMind\/Hidden\//i.test(x);
  };
  return { ...m, checkpoints: pref ? [pref] : [], unets: [], loras: m.loras.filter((l) => visible(typeof l === 'string' ? l : l.name)) } as T;
}
