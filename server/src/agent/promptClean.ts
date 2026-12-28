// R153 — the ice cream that never went away. A purple Pokémon on a beach, and the user said again and again: no ice
// cream. Over 94 pictures: "cream belly" (a colour word that is also food) made the image model draw ice cream cones,
// "no ice cream cone" in the POSITIVE prompt made it worse (an image model does not read "no": it draws the thing),
// the negative never had "ice cream", "remove that" / "stop with the icecream" gave no wish at all, and the checker saw
// "a swirled ice cream cone in her right hand" and still passed the picture. Here, in code and before every render:
// "no X" leaves the positive prompt for the negative, food colours become plain colours, a thing in both the prompt and
// the negative (or an opposite pair) is settled, and what the user refused is read in all its usual shapes and found
// back in a caption. Pure, so it is easy to test.

/** Near words of one thing: a refusal of the head covers them all (no model call, a small list). */
interface ThingGroup {
  head: string;
  /** Spellings and near words (for reading the user and for the caption/tags of a picture). */
  near: string[];
  /** What goes in the negative prompt (never a word that also means a shape, like a bare "cone"). */
  neg: string[];
}

const GROUPS: ThingGroup[] = [
  { head: 'ice cream', near: ['ice cream', 'icecream', 'ice cream cone', 'ice-cream', 'soft serve', 'soft-serve', 'gelato', 'sundae', 'popsicle', 'ice lolly', 'waffle cone', 'cone', 'ijsje', 'ijshoorntje', 'softijs', 'ijs'], neg: ['ice cream', 'ice cream cone'] },
  { head: 'umbrella', near: ['umbrella', 'parasol', 'beach umbrella', 'paraplu'], neg: ['umbrella', 'parasol'] },
  { head: 'sunglasses', near: ['sunglasses', 'sun glasses', 'shades', 'zonnebril'], neg: ['sunglasses'] },
  { head: 'text', near: ['text', 'letters', 'writing', 'watermark', 'signature', 'tekst'], neg: ['text', 'watermark'] },
  { head: 'human', near: ['human', 'humans', 'person', 'people', 'mens', 'mensen'], neg: ['human', 'person'] },
];

/** A spelling key: letters only, doubled letters once ("ice ccream", "icecream", "ice cream" → "icecream"). */
export const spellKey = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z]/g, '')
    .replace(/(.)\1+/g, '$1');

const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRx = (w: string, flags = 'i') => new RegExp(`(?<![\\p{L}\\p{N}])${rx(w)}(?![\\p{L}\\p{N}])`, `${flags}u`);

/** One thing, singular: "hats" → hat, "dresses" → dress, "glasses" stays. */
export function singular(t: string): string {
  if (/glasses$/.test(t)) return t;
  if (/(?:ss|sh|ch|x)es$/.test(t)) return t.slice(0, -2);
  if (/(?:ss|us|is)$/.test(t)) return t;
  if (/[^s]s$/.test(t)) return t.slice(0, -1);
  return t;
}

/** The group a phrase belongs to ("swirled ice cream cone", "ice ccream", "ijsje" → ice cream), else undefined. */
function groupOf(phrase: string): ThingGroup | undefined {
  const k = spellKey(phrase);
  const words = phrase.toLowerCase().split(/[^a-z]+/).filter(Boolean).map(singular);
  for (const g of GROUPS)
    for (const n of g.near) {
      // A short single word ("ijs", "cone") only as a whole word; a longer one may sit inside ("swirledicecreamcone").
      if (!/\s|-/.test(n) && n.length < 6 ? words.includes(singular(n)) : k.includes(spellKey(n))) {
        // "cone-shaped horn" is a shape, not an ice cream.
        if (n === 'cone' && /cone[\s-]*(?:shaped|like)/i.test(phrase)) continue;
        return g;
      }
    }
  return undefined;
}

/** The thing a refused phrase means, in one form: the group's head, else the phrase singular. */
export function canonicalThing(phrase: string): string {
  const p = phrase.toLowerCase().replace(/\s+/g, ' ').trim();
  const g = groupOf(p);
  if (g) return g.head;
  const words = p.split(' ');
  words[words.length - 1] = singular(words[words.length - 1]);
  return words.join(' ');
}

/** Every word that counts as this thing (the head, its spellings and near words). */
export function nearWords(thing: string): string[] {
  const g = GROUPS.find((x) => x.head === thing) ?? groupOf(thing);
  const t = thing.toLowerCase();
  return [...new Set([t, ...(g ? g.near : [`${t}s`])])];
}

/** What goes in the negative prompt for a refused thing. */
export const negWords = (thing: string) => (GROUPS.find((x) => x.head === thing) ?? groupOf(thing))?.neg ?? [thing.toLowerCase()];

// ---- reading refusals: "remove that", "stop with the icecream", "why is there an ice cream cone?", "haal X weg" ----

/** Openings of a refusal; the thing follows (or, for Dutch, sits between it and "weg"/"meer"/"in"). */
const OPENINGS: RegExp[] = [
  /\b(?:remove|delete|erase|ditch|verwijder)\s+/g,
  /\bget\s+rid\s+of\s+/g,
  /\btake\s+(?:out|away|off)\s+/g,
  /\btake\s+(?=\S+(?:\s+\S+){0,3}\s+(?:out|away|off)\b)/g,
  /\bstop\s+(?:with|adding|drawing|putting|giving(?:\s+(?:it|her|him|them))?|making|using|including|showing)\s+/g,
  /\bwhy\s+(?:is|are)\s+there\s+(?:still\s+)?/g,
  /\bwhy\s+(?:does|do|did|has)\s+(?:(?:it|she|he|they|this|that|the\s+\w+)\s+)?(?:still\s+)?(?:have|has|got|hold|holds|show|shows)\s+/g,
  /\bwhy\s+(?:is|are)\s+(?:it|she|he|they|the\s+\w+)\s+(?:still\s+)?(?:holding|eating|carrying|licking|wearing)\s+/g,
  /\bstill\s+(?:has|have|got|holds?|holding|shows?|showing|eating|carrying)\s+/g,
  /\bi\s+(?:do\s+not|don'?t|dont)\s+want\s+/g,
  /\b(?:don'?t|do\s+not|dont|never)\s+(?:add|draw|put|give(?:\s+(?:it|her|him|them))?|include|show)\s+/g,
  /\bno\s+more\s+/g,
  /\bhaal\s+/g,
  /\bgeen\s+(?=\S+(?:\s+\S+){0,3}\s+meer\b)/g,
  /\bik\s+wil\s+geen\s+/g,
  /\bwaarom\s+(?:zit|zitten|staat|staan|is|ligt|liggen)\s+er\s+(?:nog\s+)?(?:steeds\s+)?/g,
  /\bwaarom\s+heeft\s+(?:hij|zij|ze|het)\s+(?:nog\s+)?(?:steeds\s+)?/g,
];

/** Words skipped before the thing ("the", "a fucking"). */
const LEAD = new Set(['a', 'an', 'the', 'any', 'some', 'these', 'those', 'de', 'het', 'een', 'deze', 'fucking', 'fuckin', 'freaking', 'damn', 'damned', 'stupid', 'bloody', 'weird', 'random', 'dumb', 'silly', 'stomme', 'rare', 'more', 'all', 'that', 'this', 'die', 'dat', 'dit']);
/** Words that end the thing. */
const BREAK = new Set(['and', 'or', 'but', 'please', 'pls', 'plz', 'in', 'on', 'at', 'from', 'with', 'remove', 'delete', 'it', 'there', 'here', 'now', 'anymore', 'again', 'still', 'too', 'also', 'everywhere', 'already', 'ok', 'okay', 'lol', 'thanks', 'thank', 'you', 'then', 'so', 'because', 'cuz', 'is', 'are', 'was', 'to', 'out', 'away', 'off', 'meer', 'weg', 'op', 'bij', 'er', 'nog', 'aan', 'uit', 'en', 'of', 'maar', 'alsjeblieft', 'aub', 'that', 'this', 'its', 'her', 'his', 'their', 'she', 'he', 'they', 'for', 'when', 'if', 'like', 'next', 'beside', 'near', 'by', 'haal', 'stop', 'why', 'waarom']);
const PRONOUN = new Set(['that', 'it', 'this', 'them', 'those', 'these', 'dat', 'die', 'het', 'dit']);
/** No thing to keep out of a picture. */
const NOT_A_THING = /^(?:files?|bestand(?:en|je)?|lora|loras|lore|model|models|style|picture|pictures|image|images|photo|prompt|prompts|problem|idea|way|thing|things|stuff|one|ones|different|other|another|new|same|it|that|this|you|me|him|her|them|time|waiting|asking|talking|search|searching|online|no|not|geen|niet|the|a|an)\b/;

const PUNCT = /^[.,;:!?\n]$/;
const tokens = (s: string) => s.match(/[\p{L}\p{N}'-]+|[.,;:!?\n]/gu) ?? [];
const normalize = (text: string) =>
  ` ${text.toLowerCase()} `
    .replace(/[’`]/g, "'")
    .replace(/(?<=\s)w+h?y+(?=\s)/g, 'why')
    .replace(/\bdoesnt\b/g, "doesn't")
    .replace(/[ \t]+/g, ' ');

export interface Refusal {
  /** The thing, in one form ("ice cream"). */
  thing: string;
  /** The user's own words. */
  words: string;
  /** It was named by a pronoun ("remove that"): resolved to the thing named before. */
  pronoun?: boolean;
}

/** R245: "delete removes the wrong item", "the remove button does not work": a bug that is told, no wish either. */
const BROKEN_DELETE = /[^.?!,;\n]*\b(?:(?:deletes|removes|clears|verwijdert|wist)\b[^.?!,;\n]*\b(?:wrong|verkeerde?)|(?:delet|remov|clear|verwijder|wis)\w*\b[^.?!,;\n]*\b(?:does ?n[o']t|doesnt|never|nothing|fails?|is broken|werkt niet|is kapot))\b[^.?!,;\n]*/gi;
/** R241: "I can add an amount … and delete an entry" is what an app must do, not a wish to take entries away. */
const CAN_DELETE = /(\b(?:i|users?|people|we|they|ik|je|men)\s+(?:can|could|(?:want|need|must|should)(?: to)? be able to|kan|kunnen|wil kunnen)\b[^.?!\n]*?)(?:,|\band\b|\bor\b|\/|\ben\b)\s*(?:to\s+)?(?:delete|remove|clear|verwijder\w*|wissen)\b[^,.?!\n]*/gi;

/**
 * The things one message refuses ("why does it still have ice ccream remove that" → ice cream, "stop with the
 * icecream" → ice cream). A complaint that something must be there ("why is there no tail") is no refusal. `last` is
 * what "remove that" means when the message names nothing itself (the last thing complained about).
 */
/** R301: "you can take the base off if you need": leave to do it, not a wish. */
const MAY_DO = /\b(?:you|u|je|jij)\s+(?:can|could|may|might|kan|kunt|mag)\s+(?:also\s+|ook\s+)?(?:take|remove|delete|leave|drop|haal|verwijder|weghalen|weglaten)\b[^.?!\n]*|\b(?:take|remove|delete|leave|haal|verwijder)\b[^.?!,;\n]*\bif\s+you\s+(?:need|want|like|have)\b[^.?!,;\n]*|\b(?:haal|verwijder)\b[^.?!,;\n]*\bals\s+(?:je|dat|het)\b[^.?!,;\n]*\b(?:wilt?|nodig|moet)\b/gi;
export function readRefusals(text: string, last?: string): Refusal[] {
  text = text.replace(MAY_DO, ' ').replace(CAN_DELETE, '$1').replace(BROKEN_DELETE, ' ');
  const t = normalize(text);
  const out: Refusal[] = [];
  const pronouns: string[] = [];
  for (const re of OPENINGS) {
    re.lastIndex = 0;
    for (const m of t.matchAll(re)) {
      const after = tokens(t.slice(m.index! + m[0].length));
      // A pronoun on its own ("remove that", "haal dat weg") stands for the thing named before.
      if (after[0] && PRONOUN.has(after[0]) && (after.length === 1 || PUNCT.test(after[1]) || BREAK.has(after[1]))) {
        pronouns.push(`${m[0].trim()} ${after[0]}`);
        continue;
      }
      let i = 0;
      while (i < after.length && LEAD.has(after[i])) i++;
      const first = after[i];
      if (!first || PUNCT.test(first)) continue;
      // "why is there no tail", "why does it have no horn": something is missing — no refusal.
      if (/^(?:no|not|geen|niet|none|nothing)$/.test(first)) continue;
      const words: string[] = [];
      for (let j = i; j < after.length && words.length < 4; j++) {
        const w = after[j];
        if (PUNCT.test(w) || BREAK.has(w)) break;
        words.push(w);
      }
      const phrase = words.join(' ').trim();
      if (phrase.length < 2 || NOT_A_THING.test(phrase)) continue;
      const thing = canonicalThing(phrase);
      if (thing.length < 2 || out.some((r) => r.thing === thing)) continue;
      out.push({ thing, words: `${m[0].trim()} ${phrase}`.replace(/\s+/g, ' ') });
    }
  }
  const named = out[out.length - 1]?.thing ?? last;
  if (named && pronouns.length && !out.some((r) => r.thing === named)) out.push({ thing: named, words: pronouns[0], pronoun: true });
  return out;
}

/** The message names the thing (any of its near words) — not in a refusal and not after "no"/"without". */
export function asksFor(text: string, thing: string): boolean {
  if (readRefusals(text).some((r) => r.thing === thing)) return false;
  const low = normalize(text);
  for (const w of nearWords(thing)) {
    const m = new RegExp(`(?<![\\p{L}\\p{N}])((?:no|without|zonder|geen|not)\\s+(?:any\\s+|a\\s+|an\\s+|the\\s+|more\\s+)?)?${rx(w)}(?![\\p{L}\\p{N}])`, 'giu');
    for (const x of low.matchAll(m)) {
      if (x[1]) continue;
      if (w === 'cone' && /^cone[\s-]*(?:shaped|like)/.test(low.slice(x.index!))) continue;
      return true;
    }
  }
  return false;
}

// ---- the prompt, cleaned before every render ----

/** Danbooru tags with "no" that image models were trained with: they stay in the positive prompt. */
const TRAINED_NO = /^no[ _](?:humans|pupils|sclera|nose|mouth|eyes|shoes|socks|headwear|legwear|gloves|wings|tail|lineart|background|text)$/i;

/** Food words that are also colours, and the plain colour for them (only when they colour a body part or thing). */
const FOOD_COLOURS: Record<string, string> = {
  cream: 'beige',
  chocolate: 'dark brown',
  caramel: 'golden brown',
  coffee: 'dark brown',
  peach: 'light orange',
  mint: 'pale green',
  lemon: 'bright yellow',
  honey: 'amber',
  vanilla: 'off-white',
  cherry: 'deep red',
  butterscotch: 'golden yellow',
};
const FOOD = Object.keys(FOOD_COLOURS).join('|');
const COLOUR = 'red|blue|green|yellow|orange|purple|violet|pink|white|black|grey|gray|brown|beige|tan|gold|golden|silver|teal|cyan|magenta|lavender|lilac|crimson|navy';
const BODY =
  'belly|underbelly|stomach|chest|torso|body|skin|fur|hide|scales?|plates?|plating|shell|carapace|underside|abdomen|markings?|spots?|stripes?|patches|patch|accents?|tummy|muzzle|snout|face|cheeks?|ears?|eyes?|hair|mane|tail|wings?|feathers?|horns?|claws?|paws?|feet|hands?|legs?|arms?|spikes?|coat|cloak|dress|shirt|jacket|robe|scarf|armor|armour|outfit|clothes|boots?|gloves?|ribbon|bow|walls?|background|colou?r|colou?ring|tones?|highlights?';
/** "cream-colored", "cream coloured", "cream toned". */
const FOOD_SUFFIX = new RegExp(`\\b(${FOOD})(?:[\\s-]*(?:colou?red|toned|tone|hued|tinted))\\b`, 'gi');
/** "mint green", "lemon yellow", "cherry red". */
const FOOD_PLUS_COLOUR = new RegExp(`\\b(${FOOD})[\\s-]+(${COLOUR})\\b`, 'gi');
/** "cream belly", "purple and cream body", "cream and purple scales", "cream underbelly". */
const FOOD_BEFORE_BODY = new RegExp(`\\b(${FOOD})(?=(?:\\s+(?:and|&|\\/|or)\\s+[a-z-]+)?(?:\\s+[a-z-]+)?\\s+(?:${BODY})\\b)`, 'gi');

/** The user really means the food (an ice cream, a chocolate cake): that word is not touched. */
function wantsFood(food: string, asked: string, refused: string[]): boolean {
  if (refused.some((r) => wordRx(food).test(r))) return false;
  const low = asked.toLowerCase();
  if (!wordRx(food).test(low)) return false;
  // Only as a colour in the user's words too ("a cream belly"): no food wish.
  const plain = low.replace(FOOD_SUFFIX, ' ').replace(FOOD_PLUS_COLOUR, ' ').replace(FOOD_BEFORE_BODY, ' ');
  return wordRx(food).test(plain);
}

/** A comma part without weights or brackets, lower case: "(ice cream:1.3)" → "ice cream". */
export const plainPart = (p: string) =>
  p
    .toLowerCase()
    .replace(/\\([()])/g, '$1')
    .replace(/^\(+\s*(.*?)\s*(?::\s*[\d.]+)?\s*\)+$/, '$1')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
/** A phrase out of one comma part, with the "or"/"and"/"with" that joined it: "closed eyes or small fangs" → "small fangs". */
function dropPhrase(part: string, phrase: string): string {
  const p = rx(phrase);
  return part
    .replace(new RegExp(`\\(\\s*${p}\\s*:\\s*[\\d.]+\\s*\\)`, 'gi'), ' ')
    .replace(new RegExp(`(?:\\b(?:holding|eating|licking|with|and)\\s+)?(?:\\b(?:a|an|the|some)\\s+)?(?<![\\p{L}\\p{N}])${p}(?![\\p{L}\\p{N}])`, 'giu'), ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\s*(?:or|and|with|,)\s+/i, '')
    .replace(/\s+(?:or|and|with|holding|eating|a|an|the)\s*$/i, '')
    .replace(/\b(?:or|and)\s+(?=(?:or|and)\b)/gi, '')
    .replace(/^(?:or|and|with|holding|eating|a|an|the)$/i, '')
    .trim();
}
/** The phrase stands in the text as a thing (not after "no"/"without"/"not"). */
const hasPlain = (text: string, phrase: string) => new RegExp(`(?<!\\b(?:no|without|not)\\s)(?<![\\p{L}\\p{N}])${rx(phrase)}(?![\\p{L}\\p{N}])`, 'iu').test(text.replace(/_/g, ' '));

/** Opposites: only one of each pair can be in one picture. The first is kept when nobody says which. */
const OPPOSITES: [string[], string[]][] = [
  [['open eyes', 'eyes open'], ['closed eyes', 'eyes closed']],
  [['open mouth', 'mouth open'], ['closed mouth', 'mouth closed']],
];

export interface CleanResult {
  prompt: string;
  negative: string;
  /** What was changed, in short plain words (one watch line); empty when nothing changed. */
  changes: string[];
}

/**
 * The prompt and negative of one render, cleaned: "no X" parts go to the negative (known tags like "no humans" stay),
 * food colours become plain colours (not when the user asked for the food), every refused thing leaves the prompt and
 * goes to the negative (weighted when it came back before), and a thing in both the prompt and the negative or an
 * opposite pair is settled (the user's words, then the references; the other goes out). `flux`: no weights.
 */
export function cleanPrompt(
  prompt: string,
  negative: string | undefined,
  o: { asked?: string; refused?: { thing: string; weight?: number }[]; refTags?: string[]; keepNegative?: string[]; flux?: boolean } = {},
): CleanResult {
  const asked = (o.asked ?? '').toLowerCase();
  const refused = o.refused ?? [];
  const refusedWords = refused.flatMap((r) => nearWords(r.thing));
  const refTags = (o.refTags ?? []).map((t) => t.replace(/_/g, ' ').replace(/\\/g, '').toLowerCase());
  const keepNeg = new Set((o.keepNegative ?? []).map((w) => w.toLowerCase().trim()));
  const changes: string[] = [];
  let ps = split(prompt);
  const neg = split(negative ?? '');
  const addNeg = (w: string) => {
    if (!neg.some((n) => plainPart(n) === w.toLowerCase())) neg.push(w);
  };

  // 1. "no X" / "without X" / "not X" leave the positive prompt; X goes to the negative.
  const moved: string[] = [];
  ps = ps
    .map((part) => {
      if (TRAINED_NO.test(plainPart(part))) return part;
      return part.replace(/(?<![\p{L}\p{N}])(?:no|without|not)\s+(?:any\s+|a\s+|an\s+|the\s+|more\s+)?([a-z][a-z' -]*?)(?=\s+(?:or|and|but|with|while)\b|$)/giu, (all, thing: string) => {
        const x = thing.trim().replace(/\s+/g, ' ');
        if (!x || TRAINED_NO.test(`no ${x}`)) return all;
        moved.push(x);
        addNeg(x.toLowerCase());
        return ' ';
      });
    })
    .map((p) => p.replace(/\s+/g, ' ').replace(/^\s*(?:or|and|with|but)\s+|\s+(?:or|and|with|but)\s*$/gi, '').trim())
    .filter(Boolean);
  if (moved.length) changes.push(`${moved.map((m) => `"no ${m}"`).join(', ')} moved to the negative (an image model draws what it reads)`);

  // 2. Food colours → plain colours, when they colour a body part or thing.
  const colourChanges: string[] = [];
  const foodOk = (food: string) => !wantsFood(food.toLowerCase(), asked, refusedWords);
  // Cream the Rabbit (a character) keeps her name.
  const named = (part: string, at: number) => /^cream\s+the\s+rabbit\b/i.test(part.slice(at));
  ps = ps.map((part) => {
    const before = part;
    let p = part.replace(FOOD_SUFFIX, (all, food: string, at: number) => (!foodOk(food) || named(part, at) ? all : FOOD_COLOURS[food.toLowerCase()]));
    p = p.replace(FOOD_PLUS_COLOUR, (all, food: string, colour: string) => {
      if (!foodOk(food)) return all;
      const to = FOOD_COLOURS[food.toLowerCase()];
      // "mint green" → "pale green": the colour it names, plain.
      return to.split(' ').pop() === colour.toLowerCase() ? to : `${to.split(' ')[0]} ${colour.toLowerCase()}`;
    });
    const mid = p;
    p = p.replace(FOOD_BEFORE_BODY, (all, food: string, at: number) => (!foodOk(food) || named(mid, at) ? all : FOOD_COLOURS[food.toLowerCase()]));
    if (p !== before) colourChanges.push(`"${before}" → "${p}"`);
    return p;
  });
  if (colourChanges.length) changes.push(`${colourChanges.join(', ')} (a food word as a colour draws the food)`);

  // 3. A refused thing leaves the positive prompt and goes to the negative (weighted when it came back before).
  const outOfPrompt = new Set<string>();
  for (const r of refused) {
    for (const w of nearWords(r.thing).sort((a, b) => b.length - a.length)) {
      if (w === 'cone') continue;
      ps = ps
        .map((part) => {
          if (!hasPlain(part, w)) return part;
          outOfPrompt.add(r.thing);
          return dropPhrase(part, w);
        })
        .filter(Boolean);
    }
    const weight = o.flux ? 1 : (r.weight ?? 1);
    for (const w of negWords(r.thing)) {
      // One entry per word, at the highest weight asked for.
      const at = neg.findIndex((n) => plainPart(n) === w);
      const was = at >= 0 ? Number(/:\s*([\d.]+)\s*\)\s*$/.exec(neg[at])?.[1] ?? 1) : 0;
      const entry = weight > 1 ? `(${w}:${weight})` : w;
      if (at < 0) neg.push(entry);
      else if (weight > was) neg[at] = entry;
    }
  }
  if (outOfPrompt.size) changes.push(`${[...outOfPrompt].map((t) => `"${t}"`).join(', ')} out of the prompt — you said no to it`);
  if (refused.length) changes.push(`negative has ${refused.map((r) => ((r.weight ?? 1) > 1 && !o.flux ? `(${negWords(r.thing)[0]}:${r.weight})` : negWords(r.thing)[0])).join(', ')}`);

  // 4. A thing in both the prompt and the negative: the user's words win, then the references; else the negative.
  const userWants = (w: string) => hasPlain(asked, w) && !refusedWords.some((r) => wordRx(r).test(w));
  const refsHave = (w: string) => refTags.includes(w);
  for (let i = neg.length - 1; i >= 0; i--) {
    const w = plainPart(neg[i]);
    if (!w || w.length < 3 || !ps.some((p) => hasPlain(p, w))) continue;
    if (!keepNeg.has(w) && !refusedWords.includes(w) && (userWants(w) || refsHave(w))) {
      neg.splice(i, 1);
      changes.push(`"${w}" out of the negative (${userWants(w) ? 'you asked for it' : 'the references have it'})`);
    } else {
      ps = ps.map((p) => dropPhrase(p, w)).filter(Boolean);
      changes.push(`"${w}" out of the prompt (it is in the negative too)`);
    }
  }
  // 5. Opposites in the prompt (open and closed eyes): the user's words, then the references; else the first kind.
  for (const [a, b] of OPPOSITES) {
    const inA = a.filter((w) => ps.some((p) => hasPlain(p, w)));
    const inB = b.filter((w) => ps.some((p) => hasPlain(p, w)));
    if (!inA.length || !inB.length) continue;
    const said = (ws: string[]) => ws.some((w) => hasPlain(asked, w));
    const refs = (ws: string[]) => ws.some((w) => refsHave(w));
    const keepB = said(b) && !said(a) ? true : said(a) ? false : refs(b) && !refs(a);
    const [gone, kept, keptWs] = keepB ? [inA, inB, b] : [inB, inA, a];
    for (const w of gone) ps = ps.map((p) => dropPhrase(p, w)).filter(Boolean);
    changes.push(`"${gone[0]}" out (it fights "${kept[0]}"; ${said(keptWs) ? 'you asked for that' : refs(keptWs) ? 'the references have that' : 'the usual look'})`);
  }
  const outPrompt = ps.join(', ');
  const outNeg = neg.join(', ');
  const same = outPrompt === prompt.split(',').map((x) => x.trim()).filter(Boolean).join(', ') && outNeg === split(negative ?? '').join(', ');
  return { prompt: outPrompt, negative: outNeg, changes: same ? [] : changes };
}

// ---- the check: something the user refused, or nobody asked for, in the picture ----

const NEG_WORD = /^(?:no|not|without|lacks?|lacking|missing|absent|nor|never|none|free|zero|neither)$/;

/** The caption or tags of a picture show the thing (not "no ice cream is visible"): the words that show it, else undefined. */
export function shows(caption: string | undefined, tags: Record<string, number> | undefined, thing: string): string | undefined {
  const near = nearWords(thing);
  for (const [tag, score] of Object.entries(tags ?? {})) {
    if (score < 0.35) continue;
    const t = tag.replace(/_/g, ' ').toLowerCase();
    if (near.some((w) => w !== 'cone' && wordRx(w).test(t))) return `tag "${t}"`;
  }
  for (const clause of (caption ?? '').toLowerCase().split(/[.;!?]|,|\bbut\b|\bwhile\b|\bwhereas\b|\bhowever\b/)) {
    const flat = (clause.match(/[\p{L}\p{N}'-]+/gu) ?? []).join(' ');
    for (const w of near) {
      const m = wordRx(w).exec(flat);
      if (!m) continue;
      if (w === 'cone' && /^cone[\s-]*(?:shaped|like)/.test(flat.slice(m.index))) continue;
      const before = flat.slice(0, m.index).split(' ').filter(Boolean).slice(-4);
      const after = flat.slice(m.index + m[0].length).split(' ').filter(Boolean).slice(0, 4);
      if (before.some((x) => NEG_WORD.test(x))) continue;
      if (/^(?:is|are|was|were|can|could)$/.test(after[0] ?? '') && after.slice(1).some((x) => NEG_WORD.test(x) || x === 'be')) continue;
      if (/^(?:isn't|aren't|wasn't|can't|cannot)$/.test(after[0] ?? '')) continue;
      return clause.trim().slice(0, 140);
    }
  }
  return undefined;
}

/** Objects in a subject's hands that are no news (a rock, water, its own tail): never a note. */
const PLAIN_THINGS = /^(?:rocks?|stones?|pebbles?|water|sand|clouds?|leaf|leaves|grass|sticks?|branch|branches|waves?|air|nothing|light|sunlight|its|his|her|their|own|tail|tails|hands?|paws?|claws?|arms?|legs?|feet|head|face|belly|horns?|knees?|chest|cheeks?|wings?|pose|position|balance|ground|shore|beach|sea|ocean|sky|sun|breath|fists?|fingers?|hand|up|onto|on)$/;

export interface Stray {
  /** The thing ("swirled ice cream cone"). */
  thing: string;
  /** Held by the subject or in front of it (then the picture is no longer "good"). */
  held: boolean;
  /** The caption's words. */
  words: string;
}

/**
 * Something striking in the caption that nobody asked for and the references do not have: an object in the hand, food,
 * a second character. Small and conservative: a rock, water or its own tail is never one.
 */
export function strayThing(caption: string | undefined, o: { asked?: string; prompt?: string; refTags?: string[]; others?: boolean } = {}): Stray | undefined {
  if (!caption) return undefined;
  const c = caption.toLowerCase();
  const known = `${o.asked ?? ''} ${o.prompt ?? ''} ${(o.refTags ?? []).join(' ').replace(/_/g, ' ')}`.toLowerCase();
  const isKnown = (thing: string) => {
    const words = thing.split(/\s+/).filter((w) => w.length > 2);
    const head = singular(words[words.length - 1] ?? thing);
    const g = groupOf(thing);
    return wordRx(head).test(known) || wordRx(`${head}s`).test(known) || (!!g && nearWords(g.head).some((w) => w !== 'cone' && wordRx(w).test(known)));
  };
  const clean = (t: string) => t.replace(/^(?:a|an|the|some|its|his|her|their|one)\s+/, '').trim();
  const held = [
    /\b(?:holding|holds|clutching|clutches|carrying|carries|grasping|grasps|gripping|grips|wielding|wields|eating|eats|licking|licks|offering|offers)\s+((?:[a-z-]+\s+){0,4}?[a-z-]+)(?=\s+(?:in|with|on|while|and|as|up|out|to|near|close)\b|\s*[,.;]|\s*$)/g,
    /\b(?:a|an|one)\s+((?:[a-z-]+\s+){0,3}?[a-z-]+)\s+in\s+(?:his|her|its|their|one|the|both)?\s*(?:right\s+|left\s+|raised\s+)?(?:hand|hands|paw|paws|claw|claws|mouth|grip|arms)\b/g,
  ];
  for (const re of held)
    for (const m of c.matchAll(re)) {
      const thing = clean(m[1]);
      const head = singular(thing.split(/\s+/).pop() ?? '');
      if (!thing || PLAIN_THINGS.test(head) || PLAIN_THINGS.test(thing.split(/\s+/)[0]) || isKnown(thing)) continue;
      return { thing, held: true, words: m[0].trim() };
    }
  if (!o.others) {
    const m = /\b(?:another|a second|a smaller|a different)\s+(pok[eé]mon|character|creature|monster)\b/.exec(c);
    if (m && !isKnown(m[1])) return { thing: `a second ${m[1]}`, held: true, words: m[0] };
  }
  return undefined;
}

/** A capitalised name in the caption that looks like the subject's but is another one ("Nidoqueen" for Nidoking). */
export function lookAlikeName(caption: string | undefined, subject: string | undefined): string | undefined {
  if (!caption || !subject) return undefined;
  const want = subject.toLowerCase();
  if (want.length < 5) return undefined;
  for (const m of caption.matchAll(/\b([A-Z][a-zé]{3,})(?:'s|’s)?\b/g)) {
    const k = m[1].toLowerCase();
    if (k === want || k === `${want}s` || want.startsWith(k) || k.startsWith(want)) continue;
    let p = 0;
    while (p < k.length && p < want.length && k[p] === want[p]) p++;
    if (p >= 4 && k.length >= 5) return m[1];
  }
  return undefined;
}
