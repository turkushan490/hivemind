// R302: "Languages I speak" (Settings → Voice, default English and Dutch). Speech was heard as Polish; the recogniser
// now picks among these: a result in another language, or one it was not sure of, is heard again in the likeliest of them.
import { SPOKEN_LANGUAGES } from '@hivemind/shared';
import { getSetting } from '../db/index.js';

const DEFAULT = ['en', 'nl'];
const known = (codes: unknown): string[] => (Array.isArray(codes) ? [...new Set(codes.map((c) => String(c).trim().toLowerCase()))].filter((c) => SPOKEN_LANGUAGES[c]).slice(0, 8) : []);
/** A clean list; an empty or unknown one is the default. */
export const cleanLanguages = (codes: unknown): string[] => {
  const k = known(codes);
  return k.length ? k : DEFAULT;
};

export function voiceLanguages(): { code: string; name: string }[] {
  let codes: unknown;
  try {
    codes = (JSON.parse(getSetting('voice') ?? '{}') as { languages?: unknown }).languages;
  } catch {
    /* the default */
  }
  return cleanLanguages(codes).map((code) => ({ code, name: SPOKEN_LANGUAGES[code] }));
}

/** What the recogniser said about the language itself. */
export interface Heard {
  /** A code ("pl") or a name ("polish"). */
  language?: string;
  probability?: number;
  /** Code → probability, when the engine gives them. */
  all?: Record<string, number>;
}
const SURE = 0.6;
/** The language a recording was last understood in: the guess when an engine gives no probabilities. */
let lastGood: string | undefined;

const codeOf = (l: string | undefined) => {
  const low = l?.trim().toLowerCase();
  return low && low.length > 3 ? (Object.keys(SPOKEN_LANGUAGES).find((c) => SPOKEN_LANGUAGES[c].toLowerCase() === low) ?? low) : low;
};

/** The language to hear it again in; undefined = the result is fine. */
export function againIn(h: Heard | undefined, mine: string[], last?: string): string | undefined {
  const got = codeOf(h?.language);
  if (!got || (mine.includes(got) && (h!.probability ?? 1) >= SURE)) return undefined;
  const byChance = h!.all && mine.filter((c) => h!.all![c] !== undefined).sort((a, b) => h!.all![b] - h!.all![a])[0];
  const best = byChance ?? (mine.includes(got) ? got : last && mine.includes(last) ? last : mine[0]);
  return best === got ? undefined : best;
}

/** Hears a recording in the owner's languages. `fixed` = the caller or the setting already says which one. */
export async function inMyLanguages(fixed: string | undefined, hear: (language: string | undefined, report: (h: Heard) => void) => Promise<string>): Promise<string> {
  if (fixed) return hear(fixed, () => {});
  let h: Heard | undefined;
  const text = await hear(undefined, (x) => (h = x));
  if (!text) return text;
  const mine = voiceLanguages().map((l) => l.code);
  const again = againIn(h, mine, lastGood);
  if (!again) {
    const got = codeOf(h?.language);
    if (got && mine.includes(got)) lastGood = got;
    return text;
  }
  return (await hear(again, () => {})) || text;
}
