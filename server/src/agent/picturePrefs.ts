// R67: ask when a picture request leaves the look open, and remember what the user picks or likes.
// The answer to "which look / which model?" and a "this one I like" are saved in the chat memory (in the chat's own
// locked/unlocked space) as one line each; the next picture request starts with the liked one and asks no more.

/** The chat memory file the picture preferences live in. */
export const PREF_FILE = 'picture-preferences.md';
export const PREF_NAME = 'Picture preferences';
export const PREF_DESCRIPTION = 'picture models, LoRAs and styles the user picked or liked (newest last)';

export interface PicturePref {
  kind: 'liked' | 'picked';
  model: string;
  loras: string[];
  style: string;
  for: string;
  date: string;
}

const short = (n: string) => n.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|gguf)$/i, '');

/** "anime", "realistic" or "other" from a checkpoint name. */
export function styleOfModel(model: string): 'anime' | 'realistic' | 'other' {
  if (/realis|\breal\b|photo|(?:^|\/)irl\//i.test(model)) return 'realistic';
  if (/wai|illustrious|noob|anime|pony|animagine|cartoon|toon/i.test(model)) return 'anime';
  return 'other';
}

/** One line in the memory file. */
export const prefLine = (p: PicturePref) =>
  `- ${p.kind}: model=${p.model}; loras=${p.loras.join('+')}; style=${p.style}; for=${p.for.replace(/[;\n()]/g, ' ').trim().slice(0, 60)} (${p.date})`;

/** The preferences in a memory file's text (old first). */
export function parsePrefs(text: string | undefined): PicturePref[] {
  const out: PicturePref[] = [];
  for (const m of (text ?? '').matchAll(/^- (liked|picked): model=([^;\n]+); loras=([^;\n]*); style=([^;\n]*); for=([^\n]*?) \((\d{4}-\d{2}-\d{2})\)\s*$/gm))
    out.push({ kind: m[1] as PicturePref['kind'], model: m[2].trim(), loras: m[3].split('+').map((s) => s.trim()).filter(Boolean), style: m[4].trim(), for: m[5].trim(), date: m[6] });
  return out;
}

/** The memory body with this preference added (the same model + LoRAs + subject once, newest last, at most 30). */
export function withPref(text: string | undefined, p: PicturePref): string {
  const key = (x: PicturePref) => `${x.model}|${x.loras.join('+')}|${x.for.toLowerCase()}`;
  const added = parsePrefs(prefLine(p))[0] ?? p;
  const all = parsePrefs(text).filter((x) => key(x) !== key(added));
  all.push(added);
  return all.slice(-30).map(prefLine).join('\n');
}

/**
 * The preference to start a picture with: a liked one for this subject, else any liked one, else the last picked one.
 * Only models that are installed count; the installed file name is returned.
 */
export function bestPref(prefs: PicturePref[], o: { subject?: string; installed: string[] }): (PicturePref & { file: string }) | undefined {
  const fileOf = (p: PicturePref) => o.installed.find((c) => c === p.model || short(c).toLowerCase() === short(p.model).toLowerCase());
  const ok = prefs.filter((p) => fileOf(p)).reverse();
  const subj = (o.subject ?? '').toLowerCase();
  const forThis = (p: PicturePref) => !!subj && p.for.toLowerCase().includes(subj);
  const best = ok.find((p) => p.kind === 'liked' && forThis(p)) ?? ok.find((p) => p.kind === 'liked') ?? ok.find((p) => p.kind === 'picked' && forThis(p)) ?? ok.find((p) => p.kind === 'picked');
  return best && { ...best, file: fileOf(best)! };
}

/** "I like this one", "love it", "perfect, keep this look" — a short message about the last picture. */
export function likesPicture(text: string): boolean {
  const t = text.trim();
  if (t.length > 160 || /\b(not|don'?t|doesn'?t|never|no)\b/i.test(t)) return false;
  return /\b(i (really |do )?(like|love)|(this|that) one i like|love (this|that|it|these|them)|perfect|great|awesome|beautiful|amazing|keep (this|that) (look|style|model)|this is (the )?(one|it))\b/i.test(t);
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
