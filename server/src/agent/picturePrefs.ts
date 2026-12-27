// R67: ask when a picture request leaves the look open, and remember what the user picks or likes.
// The answer to "which look / which model?" and a "this one I like" are saved in the chat memory (in the chat's own
// locked/unlocked space) as one line each; the next picture request starts with the liked one and asks no more.

import { oneOffLine } from '../services/memoryCatch.js';

/** The chat memory file the picture preferences live in. */
export const PREF_FILE = 'picture-preferences.md';
export const PREF_NAME = 'Picture preferences';
export const PREF_DESCRIPTION = 'picture models, LoRAs and styles the user picked, liked (👍) or disliked (👎) (newest last)';

export interface PicturePref {
  /** R73: disliked = the user gave a picture made this way 👎 (avoided next time). */
  kind: 'liked' | 'picked' | 'disliked';
  model: string;
  loras: string[];
  style: string;
  for: string;
  date: string;
  /** R73 (disliked): what was wrong ("Wrong style", or the user's words). */
  why?: string;
  /** R73 (a liked example): the settings and the start of the prompt it was made with. */
  settings?: string;
  prompt?: string;
}

const short = (n: string) => n.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|gguf)$/i, '');

/** "anime", "realistic" or "other" from a checkpoint name. */
export function styleOfModel(model: string): 'anime' | 'realistic' | 'other' {
  if (/realis|\breal\b|photo|(?:^|\/)irl\//i.test(model)) return 'realistic';
  if (/wai|illustrious|noob|anime|pony|animagine|cartoon|toon/i.test(model)) return 'anime';
  return 'other';
}

const clean = (t: string, max: number) => t.replace(/[;\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** One line in the memory file. */
export const prefLine = (p: PicturePref) =>
  `- ${p.kind}: model=${p.model}; loras=${p.loras.join('+')}; style=${p.style}; for=${p.for.replace(/[;\n()]/g, ' ').trim().slice(0, 60)}` +
  `${p.why ? `; why=${clean(p.why, 120)}` : ''}${p.settings ? `; settings=${clean(p.settings, 80)}` : ''}${p.prompt ? `; prompt=${clean(p.prompt, 160)}` : ''} (${p.date})`;

/** The preferences in a memory file's text (old first). */
export function parsePrefs(text: string | undefined): PicturePref[] {
  const out: PicturePref[] = [];
  for (const m of (text ?? '').matchAll(/^- (liked|picked|disliked): model=([^;\n]+); loras=([^;\n]*); style=([^;\n]*); for=([^;\n]*?)((?:; (?:why|settings|prompt)=[^;\n]*)*) \((\d{4}-\d{2}-\d{2})\)\s*$/gm)) {
    const extra = (k: string) => m[6].match(new RegExp(`; ${k}=([^;\\n]*)`))?.[1]?.trim();
    const why = extra('why');
    const settings = extra('settings');
    const prompt = extra('prompt');
    out.push({
      kind: m[1] as PicturePref['kind'],
      model: m[2].trim(),
      loras: m[3].split('+').map((s) => s.trim()).filter(Boolean),
      style: m[4].trim(),
      for: m[5].trim(),
      date: m[7],
      ...(why && { why }),
      ...(settings && { settings }),
      ...(prompt && { prompt }),
    });
  }
  return out;
}

/** R73: a recipe's settings in a few words ("832x1216, 28 steps, cfg 6"). */
export function settingsOf(r: { width?: number; height?: number; steps?: number; cfg?: number } | undefined): string | undefined {
  if (!r) return undefined;
  const bits = [r.width && r.height ? `${r.width}x${r.height}` : '', r.steps ? `${r.steps} steps` : '', r.cfg !== undefined ? `cfg ${r.cfg}` : ''].filter(Boolean);
  return bits.length ? bits.join(', ') : undefined;
}

const sameRecipe = (a: Pick<PicturePref, 'model' | 'loras'>, b: Pick<PicturePref, 'model' | 'loras'>) =>
  short(a.model).toLowerCase() === short(b.model).toLowerCase() && a.loras.map(short).join('+').toLowerCase() === b.loras.map(short).join('+').toLowerCase();

/**
 * R73: the models the user gave 👎 and did not like again later (newest vote per model + LoRAs wins). A model counts
 * as disliked only when every one of its newest votes is a 👎 (a 👍 on it with another LoRA keeps it).
 */
export function dislikedModels(prefs: PicturePref[]): string[] {
  const newest = new Map<string, PicturePref>();
  for (const p of prefs) if (p.kind !== 'picked') newest.set(`${short(p.model).toLowerCase()}|${p.loras.map(short).join('+').toLowerCase()}`, p);
  const byModel = new Map<string, PicturePref[]>();
  for (const p of newest.values()) byModel.set(short(p.model).toLowerCase(), [...(byModel.get(short(p.model).toLowerCase()) ?? []), p]);
  return [...byModel.values()].filter((ps) => ps.every((p) => p.kind === 'disliked')).map((ps) => ps[ps.length - 1].model);
}

/** R73: is this model (file or short name) one the user disliked? */
export const isDisliked = (prefs: PicturePref[], model: string) => dislikedModels(prefs).some((m) => short(m).toLowerCase() === short(model).toLowerCase());

/** The memory body with this preference added (the same model + LoRAs + subject once, newest last, at most 30). */
export function withPref(text: string | undefined, p: PicturePref): string {
  // A like and a dislike of the same recipe + subject replace each other (the newest vote wins).
  const key = (x: PicturePref) => `${x.kind === 'picked' ? 'picked' : 'vote'}|${x.model}|${x.loras.join('+')}|${x.for.toLowerCase()}`;
  const added = parsePrefs(prefLine(p))[0] ?? p;
  const all = parsePrefs(text).filter((x) => key(x) !== key(added));
  all.push(added);
  return all.slice(-30).map(prefLine).join('\n');
}

/**
 * The preference to start a picture with: a liked one for this subject, else any liked one, else the last picked one.
 * Only models that are installed count; the installed file name is returned.
 */
export function bestPref(prefs: PicturePref[], o: { subject?: string; installed: string[]; style?: 'anime' | 'realistic' }): (PicturePref & { file: string }) | undefined {
  const fileOf = (p: PicturePref) => o.installed.find((c) => c === p.model || short(c).toLowerCase() === short(p.model).toLowerCase());
  // R73: a recipe the user gave 👎 later is never started with again.
  // R75: the user asks for a look ("realistic"): a liked model of another look never overrides it.
  const ok = prefs
    .filter((p) => p.kind !== 'disliked' && fileOf(p) && !prefs.some((d) => d.kind === 'disliked' && sameRecipe(d, p) && d.date >= p.date && prefs.indexOf(d) > prefs.indexOf(p)))
    .filter((p) => !o.style || styleOfModel(p.model) === o.style)
    .reverse();
  const subj = (o.subject ?? '').toLowerCase();
  const forThis = (p: PicturePref) => !!subj && p.for.toLowerCase().includes(subj);
  const best = ok.find((p) => p.kind === 'liked' && forThis(p)) ?? ok.find((p) => p.kind === 'liked') ?? ok.find((p) => p.kind === 'picked' && forThis(p)) ?? ok.find((p) => p.kind === 'picked');
  return best && { ...best, file: fileOf(best)! };
}

/** "I like this one", "love it", "perfect, keep this look" — a short message about the last picture. */
export function likesPicture(text: string): boolean {
  const t = text.trim();
  if (t.length > 160 || /\b(not|don'?t|doesn'?t|never|no)\b/i.test(t)) return false;
  // R223: "make a beautiful kettle" is a new request, not a word about the last picture.
  const said = t
    .split(/[.!?,;\n]+|\b(?:and|but|en|maar)\b/i)
    .filter((c) => !/^\s*(?:(?:now|please|then|can you|could you|nu|dan)\s+)*(?:make|draw|create|generate|render|write|give|show|maak|teken|schrijf|geef)\b/i.test(c))
    .join('. ');
  return /\b(i (really |do )?(like|love)|(this|that) one i like|love (this|that|it|these|them)|perfect|great|awesome|beautiful|amazing|keep (this|that) (look|style|model)|this is (the )?(one|it))\b/i.test(said);
}

export interface LookChoice {
  label: string;
  model: string;
}

export const PICK_FOR_ME = 'Pick for me';

/**
 * ONE short question with the models it would pick as buttons (best guess first, then a realistic one, then another
 * look) and "Pick for me". `models` is the candidate checkpoints, best first.
 */
export function pictureLookAsk(o: { subject?: string; models: string[] }): { question: string; buttons: string[]; choices: LookChoice[] } {
  const seen = new Set<string>();
  const picks: string[] = [];
  const add = (m: string | undefined) => {
    if (m && !seen.has(short(m).toLowerCase()) && picks.length < 3) {
      seen.add(short(m).toLowerCase());
      picks.push(m);
    }
  };
  add(o.models[0]);
  add(o.models.find((m) => styleOfModel(m) === 'realistic'));
  add(o.models.find((m) => styleOfModel(m) !== styleOfModel(picks[0] ?? '')));
  for (const m of o.models) add(m);
  const word = (m: string) => ({ anime: 'Anime', realistic: 'Realistic', other: 'Other look' })[styleOfModel(m)];
  const choices = picks.map((m, i) => ({ label: `${word(m)} — ${short(m)}${i === 0 ? ' (my pick)' : ''}`, model: m }));
  const what = o.subject ? `the ${o.subject} picture` : 'the picture';
  return {
    question: `Which look should ${what} get? These are the models I'd pick — or tell me what you want (style, pose, how many).`,
    buttons: [...(choices.length ? choices.map((c) => c.label) : ['Anime (my pick)', 'Realistic']), PICK_FOR_ME],
    choices,
  };
}

/** Which button (or words) the answer picked; 'pick' = "Pick for me". */
export function chosenLook(choices: LookChoice[] | undefined, answer: string): LookChoice | 'pick' | undefined {
  const a = answer.trim().toLowerCase();
  if (!a) return undefined;
  if (a === PICK_FOR_ME.toLowerCase() || /\b(pick|choose|decide)\b.*\b(for me|yourself)\b|\bup to you\b/.test(a)) return 'pick';
  const list = choices ?? [];
  const exact = list.find((c) => c.label.toLowerCase() === a);
  if (exact) return exact;
  const byName = list.find((c) => a.includes(short(c.model).toLowerCase()));
  if (byName) return byName;
  if (/\b(real|realistic|photo\w*)\b/.test(a)) return list.find((c) => styleOfModel(c.model) === 'realistic');
  if (/\b(anime|manga|cartoon|drawn|illustrat\w*)\b/.test(a)) return list.find((c) => styleOfModel(c.model) === 'anime');
  return undefined;
}

/** R75: the look the user's own words ask for ("realistic" / "anime"), else undefined. */
export function askedLook(userWords: string): 'realistic' | 'anime' | undefined {
  if (/\bphoto|realistic|real life|photoreal|realistisch|fotorealistisch|\becht(?:e)? foto/i.test(userWords)) return 'realistic';
  if (/\b(anime|manga|cartoon|tekenfilm)\b/i.test(userWords)) return 'anime';
  return undefined;
}

/**
 * R75: the picture preferences a turn's memory gets: the models, LoRAs-for-a-look and settings carry over, but a
 * remembered SUBJECT never enters a new picture unless this message names it. A preference made for another subject
 * keeps its model and settings, and loses its subject, its prompt and the LoRAs named after that subject (Snorlax from
 * an earlier chat showed up in a new picture request).
 * R223: the same for a prompt saved without a subject, for "what worked" lines of another subject, and for old lines
 * that were only a wish for one result: they stay stored, but no longer come along by themselves.
 */
export function prefsForMessage(text: string, message: string): string {
  const said = message.toLowerCase();
  const names = (subject: string) => subject.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 3);
  const named = (subject: string) => !subject || /^pictures?$/i.test(subject) || names(subject).some((w) => new RegExp(`\\b${w}`).test(said));
  return text
    .split('\n')
    .map((line) => {
      const p = parsePrefs(line)[0];
      if (!p) {
        const worked = /^(?:-\s*)?(?:\d{4}-\d{2}-\d{2}:\s*)?(.+?): model .+ — the pictures passed the check$/.exec(line.trim());
        return oneOffLine(line) || (worked && !named(worked[1])) ? '' : line;
      }
      if (!p.for || /^pictures?$/i.test(p.for)) return p.prompt ? prefLine({ ...p, prompt: undefined }) : line;
      if (named(p.for)) return line;
      const words = names(p.for);
      const loras = p.loras.filter((l) => !words.some((w) => short(l).toLowerCase().includes(w)));
      return prefLine({ ...p, for: 'another subject', loras, prompt: undefined });
    })
    .filter((line) => line.trim())
    .join('\n');
}
