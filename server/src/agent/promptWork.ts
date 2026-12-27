// R222: writing a prompt. A user with a prompt skill pasted a finished prompt and asked to change two things; the answer
// had a character, a skin colour and an effect from other chats in it, took minutes, and broke the skill's syntax. Why:
// every turn got pieces of earlier chats as "use it when it helps", a long message or "fix" with ${…} in it was read as
// code (the deep model, all tools), and the syntax was judged by a model. A prompt is text about what THIS message says,
// so it gets one plain call: the skill, the message, the prompt it works on. Code checks the syntax. Pure.
import { MEMORY_WORDS } from './promptWords.js';

/** The user's own prompt marks: ${main=…}, <Picture 1>, <d>…<d>. A bare ${main} counts only in a chat about prompts: code has ${name} too. */
const STRONG_MARKS = /\$\{\s*[^}=\n]+=|<\s*picture\s+\d+\s*>|<d>/i;
const BARE_MARK = /\$\{\s*[\p{L}\d][^}\n]*\}/u;
/** R224: code or a shell script, not a prompt ("const a = `hi ${name}`"). */
const LOOKS_CODE =
  /=>|\b(?:const|let|var)\s+(?:\w+|[{[][^\]}\n]*[\]}])\s*(?::[^=\n]{1,40})?=(?!=)|\bfunction\b\s*\w*\s*\(|^\s*(?:import|export)\s.+\bfrom\b|^\s*#!|\bconsole\.\w+\(|\becho\s+["$]|\);\s*$|<\/(?:div|span|html|body|script)>/im;
export const hasPromptMarks = (t: string, promptChat = false) => (STRONG_MARKS.test(t) || (promptChat && BARE_MARK.test(t))) && !LOOKS_CODE.test(t);

/** The text of a skill without its front matter (also one saved on Windows). */
export const skillBody = (t: string) => t.replace(/\r\n?/g, '\n').replace(/^﻿?\s*---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, '');

/** A skill that says how to write a prompt: its own marks, or its name / description says prompt (not "prompts the user for …"). */
export const isPromptSkill = (s: { name: string; text: string }) =>
  hasPromptMarks(s.text) || /prompt/i.test(s.name) || /\bprompts?\b(?!\s+(?:the|you|your|a|an|users?)\b)/i.test(s.text.match(/^description:\s*(.+)$/m)?.[1] ?? '');

const PIC = String.raw`(?:pictures?|pics?|images?|photos?|foto'?s?|afbeelding(?:en)?|plaatjes?)`;
const NUMBER_WORDS: Record<string, number> = {
  one: 1, first: 1, een: 1, één: 1, eerste: 1, two: 2, second: 2, twee: 2, tweede: 2, three: 3, third: 3, drie: 3, derde: 3,
  four: 4, fourth: 4, vier: 4, vierde: 4, five: 5, fifth: 5, vijf: 5, vijfde: 5, six: 6, sixth: 6, zes: 6, zesde: 6,
};
const COUNT = String.raw`(?:\d+|one|two|three|four|five|six|een|één|twee|drie|vier|vijf|zes)`;
const PLACE = String.raw`(?:\d+(?:st|nd|rd|th|e|de)|first|second|third|fourth|fifth|sixth|eerste|tweede|derde|vierde|vijfde|zesde)`;
/** "picture 1", "foto twee", "the first picture": one the prompt works with (not "make an image two dogs …"). */
const NUMBERED = String.raw`(?<!\b(?:a|an|een)\s)\b${PIC}\s*#?${COUNT}(?![\p{L}\d])|(?<![\p{L}\d])${PLACE}\s+${PIC}(?![\p{L}\d])`;

/** The words of a message without its marks, spoken lines and numbered pictures (they name things, they ask for nothing). */
export const withoutMarks = (t: string) =>
  t
    .replace(/<d>[^<\n]*<\/?d>/gi, ' ')
    .replace(/\$\{[^}]*=[^}]*\}/g, ' ')
    .replace(/\$\{[^}]*\}/g, ' someone ')
    .replace(/<\s*picture\s+\d+\s*>|<\/?d>/gi, ' ')
    .replace(new RegExp(NUMBERED, 'giu'), ' ');

/** The message points at something outside this chat (a saved memory, an earlier chat). */
export const pointsBack = (t: string) => MEMORY_WORDS.test(withoutMarks(t));

// ---- R224: which messages are a prompt to write. When it is not sure, the planner reads the message (slower, never wrong). ----

/** What the user says around a prompt they pasted (its lines carry the marks); all of it when it is one piece. */
export const aroundPrompt = (t: string) => t.split('\n').filter((l) => !hasPromptMarks(l, true)).join('\n').trim() || t.trim();

const ASKS = /\?\s*$|^(?:what|why|how|who|when|where|which|explain|tell me|describe|is|are|does|do|did|wat|waarom|hoe|wie|wanneer|waar|welke|klopt|zijn|heeft|vertel|leg\b.*\buit)\b/i;
const POLITE = /^(?:please\s+)?(?:can|could|would|will|may|kan|kun|mag|zou|wil)\b/i;
const EXPLAIN = /\b(?:explain|tell me|means?|meaning|difference|uitleggen|uitleg|vertellen|betekent?|bedoel\w*|verschil)\b/i;
/** A question about a prompt ("what does main2 do?"), not a change of it ("can you make him walk outside?"). */
export function asksAbout(text: string): boolean {
  const t = aroundPrompt(text);
  if (t.length > 200) return false;
  return POLITE.test(t) ? EXPLAIN.test(t) : ASKS.test(t);
}

const REACTION =
  /(?<![\p{L}\d])(?:ok(?:ay)?|thanks?|thank|thx|great|perfect|nice|good|cool|awesome|super|love|like|it|that|this|is|was|looks?|works?|work|job|you|so|much|very|really|exactly|what|i|wanted|needed|the|best|are|yes|no|now|top|mooi|goed|prima|fijn|bedankt|dank|je|jij|wel|heel|erg|dit|dat|het|zo|precies|wat|ik|wilde|bent|de|beste|ja|nee|nu|lekker|leuk|gedaan|hi|hey|hello|hallo|hoi|s)(?![\p{L}\d])/giu;
/** More than "thanks, that's perfect": words are left that can be a change. */
export const saysMore = (t: string) => (t.replace(REACTION, ' ').match(/[\p{L}\d]+/gu)?.length ?? 0) >= 2;

const MAKE_VERB = String.raw`(?:make|generate|create|draw|render|paint|produce|give|maak|genereer|teken|schilder|geef|(?:i|ik)\s+(?:want|need|would like|wil))`;
const FILLER = String.raw`(?:(?:me|us|mij|ons|er|now|nu|also|ook|hier|daar|hiervan|daarvan|eens|even|please)\s+)*`;
const HOW_MANY = String.raw`(?:(?:a|an|the|this|that|these|some|more|another|\d+|one|two|three|four|five|six|een|de|het|dit|deze|nog|twee|drie|vier|vijf|zes|wat)\s+)*`;
/** A word of the picture itself ("a nice big picture"), not of a sentence with a picture in it ("make him hold a photo"). */
const LOOK_WORD = String.raw`(?:(?!(?:someone|him|her|them|he|she|it|they|in|on|of|from|to|at|with|and|or|for|by|a|an|the|hem|haar|ze|zij|hij|van|op|met|bij|naar|uit|en|voor|een|de|het|prompts?)\b)[\w'-]+\s+)`;
const MAKES_PICTURE = new RegExp(
  String.raw`\b${MAKE_VERB}\s+${FILLER}${HOW_MANY}${LOOK_WORD}{0,3}${PIC}\b(?!(?:\s+to\s+\w+)?\s+prompts?\b)|\b(?:ik|je|jij|u)\s+[^.?!\n]{0,30}?\b(?:een|wat|${COUNT})\s+${LOOK_WORD}{0,2}${PIC}\s[^.?!\n]{0,60}?\b(?:maken|genereren|tekenen|renderen)\b|\binto\s+an?\s+${PIC}\b`,
  'i',
);
/** The message wants the picture itself: the picture is what is made, not a thing in the scene. */
export const wantsPicture = (words: string) => MAKES_PICTURE.test(words);

const END = String.raw`(?:\s+(?:now|please|for me|then|nu|maar|dan|alsjeblieft|aub|voor me|voor mij))*\s*(?:[.!?,]|$)`;
const THING = String.raw`(?:it|them|that|this|het|hem|ze|die|dat|dit|(?:the|this|that|my|de|het|dit|deze|die|mijn)\s+(?:video|clip|film\w*))`;
/** "now generate it", "and make it.", "maak het": the thing itself is wanted ("make it night" is a change). */
const MAKES_IT = new RegExp(String.raw`\b(?:make|create|run|maak|draai)\s+${THING}${END}|\b(?:generate|render|draw|genereer|teken)\s+${THING}\b`, 'im');
const USES_PROMPT = /\b(?:use|using|with|from|run|take|gebruik|met)\s+(?:this|that|the|these|those|my|your|deze|dit|die|de|mijn)\s+(?:(?!skill)\w+\s+){0,2}prompts?\b(?!\s+skill)/i;
const CHANGES = /\b(?:change|replace|fix|but|instead|without|add|remove|maar|verander\w*|vervang|pas\b.{0,30}\baan|zonder|voeg|haal|in plaats)\b/i;
/** A prompt that is there is put to work: that may need more than words. */
const usesPrompt = (words: string) => MAKES_IT.test(words) || (USES_PROMPT.test(words) && !CHANGES.test(words));

const FILE = /\b(?:in|as|als|to|into|naar)\s+(?:an?\s+|een\s+)?(?:\.?(?:md|markdown|txt|json|pdf|docx?)\b|(?:\w+\s+){0,2}(?:file|bestand)\b)|\bdownload\b/i;
/** The user wants it saved or in a file. "He walks to the store", "she saves the dog" and "keep it the same" are no such wish. */
export function wantsSaved(text: string, asksToSave: (t: string) => boolean): boolean {
  const words = withoutMarks(aroundPrompt(text));
  const own = words
    .replace(/\bkeep it\b/gi, ' ')
    .replace(/\b(?:the|a|an|this|that)\s+(?:\w+\s+)?stores?\b/gi, ' ')
    .replace(/\b(?:he|she|they|who|someone|main\d*|hij|zij|ze|die)\s+(?:\w+\s+){0,3}(?:saves?|stores?|bewaart?|slaat?)\b/gi, ' ');
  return asksToSave(own) || FILE.test(words);
}

const NEW_PROMPT =
  /\b(?:make|write|create|generate|draft|prepare|need|want|like|give|send|maak|schrijf|geef|genereer|bedenk|wil)\s+(?:(?:me|us|mij|ons|er|please|now|nu|to have)\s+)*(?:(?:an?|another|new|one|two|three|\d+|een|nog|nieuwe|twee|drie)\s+(?:(?!(?:that|which|for|from|with|of|die|van|met|voor)\b)[\w-]+\s+){0,5}prompts?\b(?!\s+(?:skill|node|page|tab|box|field|veld|knop|button|editor|builder|library)\b)|(?:(?:the|de)\s+)?(?:[\w-]+\s+){0,2}prompts?\s+(?:for|of|about|voor|van|over)\s+(?!(?:picture|image|pic|foto|afbeelding|plaatje)\b))/i;
/** A new prompt is asked for ("write a prompt for …"), not one that exists ("the prompt you used") or how prompts work. */
const asksNewPrompt = (words: string) =>
  NEW_PROMPT.test(words) && !/\bprompts?\b[^.?!\n]{0,20}\b(?:you|u|je|jij|we|i|ik)\s+(?:\w+\s+)?(?:made|used|wrote|gave|maakte|gebruikte|schreef|gaf|hebt)\b/i.test(words);

const WEB = /\b(?:google|internet|online|on the web|opzoeken|look (?:it |this |that )?up)\b/i;
const CODE = /\b(?:bugs?|debug\w*|refactor\w*|code|function|script|error|html|css|javascript|typescript|python|website|web ?page|login)\b/i;
/** The user talks about themselves ("I am tired"), not about a scene ("I want a man on a bench"). */
const ABOUT_ME = /(?<!\p{L})(?:i|ik)(?:'m|\s+(?!(?:would|want|need|like|wil|wou|zou|mean|bedoel|said|zei)\b))/iu;

/**
 * R224: sure without the planner that a prompt must be written or changed. `chat`: a prompt skill or a prompt way of
 * working is on; `rough`: "/prompt", where any rough idea is the subject; `follows`: the last answer is a prompt;
 * `newPrompt`: the words ask for a prompt and not for a picture.
 */
export function sureOfPrompt(text: string, o: { chat: boolean; rough: boolean; follows: boolean; intents: readonly string[]; newPrompt: boolean }): boolean {
  const words = withoutMarks(text);
  const around = withoutMarks(aroundPrompt(text));
  if (MEMORY_WORDS.test(words) || wantsPicture(words) || usesPrompt(words) || asksAbout(text)) return false;
  if (o.newPrompt && asksNewPrompt(words) && !CODE.test(words)) return true;
  if (WEB.test(around) || (!o.rough && CODE.test(around)) || o.intents.includes('list')) return false;
  if (hasPromptMarks(text, o.chat || o.follows)) return true;
  if (!saysMore(words)) return false;
  if (o.follows) return !o.intents.includes('project');
  if (!o.chat || text.trim().length <= 40) return false;
  return o.rough || (!ABOUT_ME.test(words) && !o.intents.some((i) => i === 'search' || i === 'memory' || i === 'project'));
}

/** What the writer is told. The skill is the format; the message is the only source of what is in it. */
export function writerSystem(o: { /** The number of prompts the message asks for. */ count?: number; /** Any prompt, not one for a picture or video ("/prompt"). */ general?: boolean; skills: { name: string; text: string }[]; way?: string; locked?: string; picture?: string; memory?: string }): string {
  return [
    `You write prompts${o.general ? ' for an AI' : ' for a picture or video model'}. The user's newest message is the whole job.
- What is in the prompt comes ONLY from the user: this message, and the prompt they are working on. Never add a person, name, look, colour, object, place or effect they did not give.
- When the message holds a prompt, or changes one you wrote before, that prompt is the base: change exactly what they ask and keep every other word, name, number and mark as it is. A person, place or action they replace is gone everywhere in the prompt, with the words that belonged only to it.
- A \${name} is always a person, an animal or a thing that takes part, never an action, a place or a time. The format shows two as an example: define exactly the ones the user gives, one or five. "from picture 1" is not part of a description: it becomes <Picture 1> after the name in the scene, if the format has that mark.
- Follow what happens in the order they say it: who does it, from where to where, next to whom, who says what to whom.
- More than one prompt (when the format or the user asks for it): each one whole, with a line containing only --- between them.
- Give each scene the user names its own prompt when there are several, with only the characters that take part in it: the first prompt tells only the first scene, the second only the second, never the whole story in one. Write whole, correct sentences. What somebody holds at the end of a scene is still with them in the next one.
- Nobody speaks unless the user has them speak or talk: a scene without words has no spoken line. Somebody who is outside the picture has no <Picture N>.
- "main 1" is \${main}, "main 2" is \${main2}, "main 3" is \${main3}.
- A definition says who or what somebody is, never what they do: "a squirrel that is walking on the ice" is \${main=a squirrel}, and it walks on the ice in the scene. The action, the place and the way of moving they give stay the same everywhere: who walks on the water never swims.
- "Make it a small story": the scenes tell one story in order, from what the user gives. First on the way there, then the moment they come together, last what they do together, as an ending. No time of day, weather or light they did not give. Every scene plays in the place they gave; make up no other place (no cliff, forest or city) and no fall, fight or danger they did not ask for. Each scene is two or three full sentences that follow on from the one before. In one single picture: the one moment that tells the story best, with everybody in it.
- Read past typing and dictation mistakes.
- Hard line: never sexual content involving minors.
- Answer with the finished prompt only: no introduction, no explanation, no question, no code fence. Write it in the language of the prompt they are working on, or else of their message; spoken words stay in the language they gave.`,
    ...(() => {
      const n = o.count ?? Math.max(0, ...o.skills.map((s) => promptsWanted(s.text) ?? 0));
      return n > 1 ? [`This job is ${n} prompts. Every change the user asks for goes into ALL ${n}, the first one too: no replaced person, place or action comes back in any of them. The ${n} have the same characters but each shows something else happening: other actions and other spoken words, in the place the user gave.`] : [];
    })(),
    ...(o.locked ? [o.locked] : []),
    ...(o.way ? [`Way of working: ${o.way}`] : []),
    ...o.skills.map((s) => `THE FORMAT, from the user's skill "${s.name}". Follow every rule in it exactly:\n\n${skillBody(s.text).trim()}`),
    ...(o.picture ? [o.picture] : []),
    ...(o.memory ? [`The user asked to use something from before. Take only what they point at:\n${o.memory}`] : []),
  ].join('\n\n');
}

/** How many separate prompts the skill wants, divided by a line with only ---. "Exactly two people in the prompt" counts no prompts. */
export function promptsWanted(rules: string): number | undefined {
  const t = skillBody(rules);
  const m = /---/.test(t) ? t.match(/\b(?:exactly|precies)\s+(\d+|\p{L}+)\s+(?:(?!(?:in|per|for|of|to|each|every|the|voor|van|de|het|elke?)\b)[\w-]+,?\s+){0,3}prompts?\b/iu) : null;
  return m ? Number(m[1]) || NUMBER_WORDS[m[1].toLowerCase()] : undefined;
}
const HOW_MANY_SAID = String.raw`(\d{1,2}|one|two|three|four|five|six|één|twee|drie|vier|vijf|zes)`;
const PROMPTS_SAID = new RegExp(String.raw`(?<![\p{L}\d])${HOW_MANY_SAID}\s+(?:(?!(?:of|in|per|for|the|van|voor|de)\b)[\w-]+\s+){0,2}(?:prompts?|versions?|versies?|variants?|varianten?|variations?|variaties)\b`, 'iu');
const MAKE_SO_MANY = new RegExp(String.raw`\b(?:make|give|write|create|maak|geef|schrijf)\s+(?:(?:me|us|er|mij|now|nu|just|only|maar)\s+)*${HOW_MANY_SAID}(?=\s*(?:[.!?,]|$)|\s+(?:of (?:them|these)|different|verschillende|please|van)(?!\p{L}))`, 'iu');
/** R224: the number the message itself asks for ("three prompts", "now make three", "maak er drie"); it wins over the skill's. */
export function promptsAsked(text: string): number | undefined {
  const t = withoutMarks(aroundPrompt(text));
  const m = t.match(PROMPTS_SAID) ?? t.match(MAKE_SO_MANY);
  const n = m ? Number(m[1]) || NUMBER_WORDS[m[1].toLowerCase()] : 0;
  return n >= 1 && n <= 10 ? n : undefined;
}

const DEFINES = /\$\{\s*[^}=\n]+=/;
export const splitPrompts = (t: string) => t.split(/^\s*---\s*$/m).map((x) => x.trim()).filter(Boolean);
/** The separate prompts of an answer. Without a number asked for: only when every part defines its own characters. */
function partsOf(answer: string, want?: number): string[] {
  const all = splitPrompts(answer);
  return want || (all.length > 1 && all.every((p) => DEFINES.test(p))) ? all : [answer];
}

/** How a spoken line closes in this text: with <d> again, or with </d>. A text that shows both ("not <d>x</d>") means <d>. */
const closesWith = (t: string): '<d>' | '</d>' | undefined => (/<d>[^<\n]*<d>/.test(t) ? '<d>' : /<d>[^<\n]*<\/d>/.test(t) ? '</d>' : /<d>/.test(t) ? '<d>' : undefined);
/** The skill's format starts with a definition: nothing goes before it but a heading. */
function startsWithDefinition(rules: string): boolean {
  const t = skillBody(rules);
  const i = t.search(/^[ \t]*\$\{\s*[^}=\n]+=/m);
  return i >= 0 && /^$|:$|^#|^```/.test((t.slice(0, i).trim().split('\n').at(-1) ?? '').trim());
}
/** A last line about the work, not of the prompt ("Let me know if …"). */
const AFTERWORD = /^(?:let me know|i(?:'ve| have| changed| made| kept)\b|note:|changes?(?: made)?:|(?:i )?hope |feel free|laat (?:me|het)\b.*\bweten|ik heb\b|let op:|opmerking:|aangepast:|wijzigingen:)/i;
/** The skill says its [ ] must be filled in. */
const fillsBrackets = (rules: string) => /\b(?:no|never|without|replace|remove|fill|geen|zonder|vervang)\b[^.\n]{0,40}(?:\bbrackets\b|\bhaken\b|\[\s*\])|\bbrackets\b[^.\n]{0,30}\b(?:gone|removed|filled|replaced)\b/i.test(rules);
const FENCED = /^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;

/** Takes the wrapping off (a fence, "Here is your prompt:", thinking out loud, a closing remark) and writes the marks as the skill does. */
export function tidyPrompt(answer: string, rules: string, asked = '', count?: number): string {
  // Cut off while it was still thinking: nothing of that is the prompt.
  let t = answer.replace(/\r\n?/g, '\n').replace(/<think>[\s\S]*$/i, '').trim();
  const blocks = [...t.matchAll(FENCED)].map((m) => m[1].trim()).filter(Boolean);
  // The prompt stands in a block and the talk around it has no marks: only the block (each block is a prompt of its own).
  if (blocks.length && !hasPromptMarks(t.replace(FENCED, ''), true) && (blocks.length === 1 || blocks.every((b) => hasPromptMarks(b, true)))) t = blocks.join('\n\n---\n\n');
  t = t.replace(/^[ \t]*```[^\n]*$/gm, '').trim();
  // A model that first copies the skill into its answer: those lines go, and what stands before the first definition too.
  let copiedSkill = false;
  if (DEFINES.test(rules)) {
    const ofSkill = new Set(rules.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l && !/^-{3,}$/.test(l) && !asked.includes(l)));
    const lines = t.split('\n');
    const own = lines.filter((l) => !ofSkill.has(l.trim()) && (!/^#{1,6}\s/.test(l) || asked.includes(l.trim())));
    copiedSkill = lines.length - own.length >= 3;
    t = own.join('\n').replace(/^(?:\s*-{3,}[ \t]*(?:\n|$))+/, '').replace(/(?:\n\s*-{3,}[ \t]*)+\s*$/, '').trim();
  }
  const first = t.search(/^[ \t]*\$\{\s*[^}=\n]+=/m);
  const head = first > 0 ? t.slice(0, first).trim() : '';
  if (head && DEFINES.test(rules) && (copiedSkill || (!asked.includes(head) && (/:$/.test(head) || startsWithDefinition(rules))))) t = t.slice(first);
  for (let i = t.lastIndexOf('\n\n'); i > 0; i = t.lastIndexOf('\n\n')) {
    const last = t.slice(i).trim();
    if (last && (!AFTERWORD.test(last) || hasPromptMarks(last, true) || asked.includes(last))) break;
    t = t.slice(0, i).trimEnd();
  }
  // <d>spoken<d>: a model that knows HTML closes it with </d>. Only a skill (or the user's prompt) that does so keeps it.
  if ((closesWith(rules) ?? closesWith(asked)) === '<d>') t = t.replace(/<\s*\/\s*d\s*>/gi, '<d>');
  if (/<Picture /.test(rules)) t = t.replace(new RegExp(String.raw`<\s*${PIC}\s*#?\s*(\d+)\s*\/?>`, 'gi'), '<Picture $1>');
  // Small models keep the skill's [ ]: a place still holding the skill's own words is empty and goes, around real content
  // only the brackets go. [ ] of the user's own prompt stays.
  if (fillsBrackets(rules)) {
    const holders = new Set([...rules.matchAll(/\[([^\]\n]+)\]/g)].map((m) => m[1].trim().toLowerCase()));
    t = t.replace(/ ?\[([^\[\]\n]*)\]/g, (all: string, x: string) => {
      if (!x.trim() || holders.has(x.trim().toLowerCase())) return EMPTY;
      return asked.includes(all.trim()) ? all : (all.startsWith(' ') ? ' ' : '') + x.trim();
    });
  }
  // "${main} [next action] and pets it": the joining word goes with the empty place.
  t = t.replace(new RegExp(`${EMPTY}(?:\\s*,)?\\s+(?:and|en)\\b`, 'gi'), '').replaceAll(EMPTY, '');
  return repairMarks(t.replace(/\n{3,}/g, '\n\n').trim(), rules, asked, count);
}

/** An empty place of the format, until the words that joined it to the next ("[next action] and pets it") are gone too. */
const EMPTY = '\u0000';
/** The message (or the prompt it works on) has somebody say something. */
const SPEAKS = /<d>|["“”]|\b(?:say|says|said|saying|talk\w*|speak\w*|spoken|ask|asks|tell|tells|answer\w*|repl(?:y|ies)|shout\w*|whisper\w*|greet\w*|call(?:s|ing)? out|chat|chats|chatting|dialog(?:ue)?|conversation|discuss\w*|argu\w*|jok(?:e|es|ing)|sing(?:s|ing)?|scream\w*|yell\w*|voice|words?|zeg\w*|zegt|praat\w*|praten|spreek\w*|vra(?:ag|agt|gen)|vertel\w*|antwoord\w*|roep\w*|fluister\w*|gesprek)\b/i;
/** The message counts scenes or characters, so its numbers are no pictures. */
const SCENES = /\bmain\s*\d|\bscenes?\b|\bsc[eè]nes?\b/i;
const SAYS = String.raw`(?:says?|said|asks?|whispers?|shouts?|calls out|speaks|replies|adds|zegt|vraagt|roept|fluistert)`;

/** Several scenes without the --- between them: cut where the definitions start again, or one line per scene. */
function scenesApart(parts: string[], want: number | undefined, isDef: (l: string) => boolean, rules: string, byScene: boolean): string[] {
  if (!want || want < 2) return parts;
  const tell = (p: string) => p.split('\n').filter((l) => l.trim() && !isDef(l));
  if (parts.length > want) {
    // One too many that says the same as another.
    const seen = new Set<string>();
    const own = parts.filter((p) => !seen.has(tell(p).join(' ')) && seen.add(tell(p).join(' ')));
    return own.length === want ? own : parts;
  }
  // The whole story in every prompt while the user tells it scene by scene: the first one, cut.
  if (byScene && parts.length === want && parts.every((p) => tell(p).length === want)) return tell(parts[0]).map((x, i) => (i ? x : `${parts.flatMap((p) => p.split('\n').filter(isDef)).join('\n')}\n\n${x}`));
  if (parts.length !== 1) return parts;
  const label = /^[\s*#_]*(?:scene|sc[eè]ne|prompt|video)\s*\d+[\s*_]*(?:[:.)–-][\s*_]*)?/i;
  const lines = parts[0].split('\n').map((l) => (/\b(?:scene|prompt|video)\s*\d/i.test(rules) ? l : l.replace(label, '')));
  const groups: string[][] = [[]];
  let told = false;
  for (const l of lines) {
    if (isDef(l) && told) {
      groups.push([]);
      told = false;
    } else if (l.trim() && !isDef(l)) told = true;
    groups.at(-1)!.push(l);
  }
  if (groups.length === want) return groups.map((g) => g.join('\n').trim());
  const scenes = lines.filter((l) => l.trim() && !isDef(l));
  const blocks = lines.join('\n').split(/\n\s*\n/).map((b) => b.split('\n').filter((l) => l.trim() && !isDef(l)).join('\n')).filter(Boolean);
  const cut = scenes.length === want ? scenes : blocks;
  return cut.length === want ? cut.map((x, i) => (i ? x : [...lines.filter(isDef), '', x].join('\n')).trim()) : parts;
}

/**
 * R225: what code can put right for certain, instead of a rewrite by the AI. With several prompts a character belongs in
 * the ones it plays in: a definition nobody uses goes, one that is missing is copied from another prompt. <Picture N>
 * stands once. Words nobody asked for ("says, hello") go when the user has nobody speak and wants no made-up scenes.
 */
function repairMarks(answer: string, rules: string, asked: string, count?: number): string {
  if (!DEFINES.test(rules)) return answer;
  const want = count ?? promptsWanted(rules);
  const DEF = /\$\{\s*([^{}=\n]+?)\s*=[^{}\n]*\}/g;
  // Words nobody asked for go, also between plain quotes.
  const mute = !!asked.trim() && !SPEAKS.test(asked);
  const silent = (part: string) => {
    if (!mute) return part;
    let p = part;
    p = p
      .replace(new RegExp(String.raw`(?:^|(?<=[.!?]\s))\$\{[^}=\n]+\}\s+(?:then\s+|dan\s+)?${SAYS}\b[^<.\n]{0,40}<d>[^<\n]*<\/?d>[ \t]*[.!?]?[ \t]*`, 'gim'), '')
      .replace(new RegExp(String.raw`,?\s+(?:(?:and|then|while|en|dan|terwijl)\s+)*${SAYS}\b[^<.\n]{0,40}<d>[^<\n]*<\/?d>`, 'gi'), '');
    // R229: a spoken line that nobody says ("…waves its tail. <d>Hey!<d>").
    p = p.replace(/(^|[.!?])[ \t]*<d>[^<\n]*<\/?d>[ \t]*[.!?]?/gm, '$1');
    return p
      .replace(new RegExp(String.raw`,?\s+(?:(?:and|then|while|en|dan|terwijl)\s+)*${SAYS}\b[^<.\n"“]{0,40}["“][^"”\n]*["”]`, 'gi'), '')
      .replace(/(?<=[.!?])[ \t]*["“][^"”\n]*["”][.!?]?/g, '');
  };
  // A line with nothing but definitions (one or more).
  const isDef = (l: string) => /\$\{[^{}=\n]+=/.test(l) && !/[\p{L}\p{N}<$]/u.test(l.replace(DEF, ''));
  const parts = scenesApart(partsOf(answer, want).map(silent), want, isDef, rules, SCENES.test(asked));
  const defs = new Map<string, string>();
  for (const p of parts) for (const m of p.matchAll(DEF)) if (!defs.has(bareName(m[1]))) defs.set(bareName(m[1]), m[0].trim());
  // R229: "main is a squirrel", and the answer says "a squirrel" without ever defining it.
  const missed = mainsSaid(asked).filter((m) => !defs.has(m.name) && ![...defs.values()].some((d) => new RegExp(String.raw`(?<![\p{L}])${m.noun}(?![\p{L}])`, 'iu').test(d)));
  for (const m of missed) defs.set(m.name, `\${${m.name}=${m.what}}`);
  // "a squirrel that is walking on the ice" is who and what at once: the walking belongs in the scene, when it stands there.
  const ofUser = mainsSaid(asked).filter((m) => new RegExp(String.raw`(?<![\p{L}])${m.noun}(?![\p{L}])`, 'iu').test(defs.get(m.name) ?? ''));
  const onWater = walksOnWater(asked);
  const told = parts.map((p) => p.split('\n').filter((l) => !isDef(l)).join(' ')).join(' ');
  const short = (d: string) =>
    d.replace(/\s+(?:that|who|which|die|dat)\s+(?:is|are)\s+(\p{L}{3,5})\p{L}*ing\b[^{}]*(?=\}$)/iu, (all: string, root: string) => {
      const last = /([\p{L}]+)\s*$/u.exec(all)?.[1] ?? '';
      return new RegExp(String.raw`(?<![\p{L}])${root}\p{L}*[^.]{0,40}?(?<![\p{L}])${last}(?![\p{L}])`, 'iu').test(told) ? '' : all;
    });
  for (const [n, d] of defs) defs.set(n, short(d));
  // Which picture belongs to whom in the format: "${main2} in <Picture 2>".
  const owner = new Map([...rules.matchAll(/\$\{\s*([^{}=\n]+?)\s*\}\s+in\s+<Picture (\d+)>/g)].map((m) => [m[2], m[1]]));
  const ours = asked.trim() && SCENES.test(asked) ? picturesGiven(asked, rules) : null;
  const given = picturesGiven(asked, rules);
  const fixed = parts.map((raw) => {
    let part = raw.replace(DEF, (d: string) => short(d));
    // Who the message calls main or main 2 always stands as ${main}: "a squirrel", "the squirrel", "and squirrel".
    const marked = (l: string) => {
      if (isDef(l)) return l;
      let x = l;
      for (const m of ofUser) x = x.replace(new RegExp(String.raw`(?<![\p{L}\d=]|=\s)(?:(?:an?|the|een|de|het)\s+|(?<=\b(?:and|with|to|towards?|meets?|sees?|en|met|naar)\s+))${m.noun}(?![\p{L}\d'’-])`, 'giu'), () => `\${${m.name}}`);
      // "In <Picture 1> ${main} walks": the picture stands after the name (it comes back there below).
      if (ofUser.length) x = x.replace(/^(\s*)in\s+<Picture \d+>,?\s+(?=\$\{)/i, '$1');
      // "${main2} in <Picture 2> ${main} and ${main2} walk": a name in front with nothing it does.
      if (ofUser.length) x = x.replace(/^(\s*)\$\{([^{}=]+)\}(?:\s+in\s+<Picture \d+>)?\s+(?=\$\{[^{}=]+\}(?:\s+in\s+<Picture \d+>)?\s+and\s+\$\{\2\})/i, '$1');
      return onWater ? walks(x) : x;
    };
    part = part.split('\n').map(marked).join('\n');
    if (parts.length === 1) for (const m of [...missed].reverse()) if (part.includes(`\${${m.name}}`)) part = `${defs.get(m.name)}\n${part}`;
    // Defined on top and once more inside the scene: there it is only the name.
    const onTop = new Set(part.split('\n').filter(isDef).flatMap((l) => [...l.matchAll(DEF)].map((m) => bareName(m[1]))));
    const done = new Set<string>();
    let p = part
      .split('\n')
      .map((l) => (isDef(l) ? l.replace(DEF, (all: string, n: string) => (done.has(bareName(n)) ? '' : (done.add(bareName(n)), all))) : l.replace(DEF, (all: string, n: string) => (onTop.has(bareName(n)) ? `\${${n}}` : all))))
      .filter((l, i, a) => l.trim() || a.length < 2 || part.split('\n')[i].trim() === '')
      .join('\n');
    // <d>"Hello"<d>: the marks are the quotes.
    p = p.replace(/<d>\s*["“”]([^<"“”\n]*)["“”]\s*(<\/?d>)/g, '<d>$1$2');
    // "with ${main2} in <Picture 2> in <Picture 1>": the second one goes to the character it belongs to.
    p = p.replace(/(<Picture \d+>)\s+in\s+<Picture (\d+)>/g, (all: string, first: string, n: string) => (owner.has(n) ? `${first}\u0001${n}\u0001` : all));
    for (const m of [...p.matchAll(/\u0001(\d+)\u0001/g)]) {
      p = p.replace(m[0], '');
      const mark = `\${${owner.get(m[1])}}`;
      if (!p.includes(`<Picture ${m[1]}>`)) p = p.replace(`${mark} `, () => `${mark} in <Picture ${m[1]}> `);
    }
    // A picture nobody gave ("main 3" is no picture 3).
    if (ours) p = p.replace(/\s+in\s+<Picture (\d+)>/gi, (all: string, n: string) => (ours.has(Number(n)) || owner.has(n) ? all : ''));
    const seen = new Set<string>();
    p = p.replace(/(\b(?:of|from|off|outside|beyond|near|into|leaves|leaving|enters|van|uit|buiten)\s+)?(\s?\bin\s+)?<Picture (\d+)>/gi, (all: string, out: string | undefined, _in: string | undefined, n: string) => {
      if (out) return `${out}the picture`;
      if (seen.has(n)) return '';
      seen.add(n);
      return all;
    });
    const spoken = mute && /<d>/.test(answer);
    const named: [RegExp, string][] = [];
    // "picks up the dog" with ${main3=a dog}: that is ${main3} (only a plain name of one word, never inside spoken words).
    for (const [, d] of defs) {
      const m = /^\$\{\s*([^}=\n]+?)\s*=\s*(?:(?:an?|the|een|de|het)\s+)?([\p{L}]+)\s*\}$/iu.exec(d);
      if (m) named.push([new RegExp(String.raw`(?<![\p{L}\d])(?:the|de|het)\s+${m[2]}(?![\p{L}\d'’-])`, 'giu'), `\${${m[1]}}`]);
    }
    const byName = (l: string) => l.split(/(<d>[^<]*<\/?d>)/).map((x, i) => (i % 2 ? x : named.reduce((t, [re, to]) => t.replace(re, () => to), x))).join('');
    p = p.split('\n').map((l) => (isDef(l) ? l : byName(l))).join('\n').trim();
    // What stood before the words that went, or a scene of several, ends as a sentence (a prompt that was stopped does not).
    if ((spoken || parts.length > 1) && /[\p{L}\d}]$/u.test(p) && !isDef(p.split('\n').at(-1)!)) p += '.';
    if (parts.length > 1) {
      // Each prompt stands on its own: the definitions on top, only names in the scene.
      let scene = p.split('\n').filter((l) => !isDef(l)).join('\n').trim().replace(DEF, (_all: string, n: string) => `\${${n}}`);
      // A picture shown in one scene is shown in every scene that character is in.
      for (const [n, who] of owner) {
        if (scene.includes(`<Picture ${n}>`) || !/<Picture \d/.test(answer) || !(answer.includes(`<Picture ${n}>`) || given.has(Number(n)))) continue;
        const at = scene.indexOf(`\${${who}}`) + who.length + 3;
        if (at > who.length + 2 && !/^[^.$]{0,30}\b(?:outside|buiten)\b/i.test(scene.slice(at))) scene = `${scene.slice(0, at)} in <Picture ${n}>${scene.slice(at)}`;
      }
      const used = usedNames(scene);
      // The order of the definitions stays main, main2, main3.
      const own = [...defs].filter(([n]) => used.has(n)).map(([, d]) => d);
      if (scene && own.length) p = `${own.join('\n')}\n\n${scene}`;
    }
    p = p.split('\n').map((l) => {
      if (isDef(l)) return l;
      // R231: "${main2} in <Picture 2> ${main2} stands", "sits. ${main2} ${main2} walks": the name stands once.
      let x = l.replace(/(\$\{([^{}=]+)\}(?:\s+in\s+<Picture \d+>)?)(?:\s+\$\{\2\})+(?!\s+in\s+<Picture)/g, '$1').replace(/(\$\{([^{}=]+)\})\s+(?=\$\{\2\}\s+in\s+<Picture)/g, '');
      // "walking on the water ${main2}": the word between them is missing.
      if (onWater) x = x.replace(/(\bwalk\w*\s+(?:on|over|across)\s+(?:the\s+)?water)\s+(?=\$\{)/gi, '$1 toward ');
      return x;
    }).join('\n');
    if (asked.trim() && !LIGHT.test(asked)) p = withoutLight(p, isDef);
    return p.replace(/[ \t]+([.,!?])/g, '$1').replace(/([^\n ])[ \t]{2,}/g, '$1 ').trim();
  });
  return fixed.join(parts.length > 1 ? '\n\n---\n\n' : '');
}

/** R229: a time of day, weather or light the user never gave ("at sunset", "The sky is overcast, casting a soft light"). */
const LIGHT = /\b(?:sun\w*|dusk|dawn|moon\w*|night|evening|morning|sky|skies|clouds?|cloudy|overcast|fog\w*|mist\w*|rain\w*|snow\w*|storm\w*|weather|light\w*|glow\w*|golden hour|zon\w*|avond|nacht|ochtend|lucht|weer|licht)\b/i;
const withoutLight = (p: string, isDef: (l: string) => boolean) =>
  p.split('\n').map((l) => {
    if (isDef(l)) return l;
    const x = l
      .replace(/(^|[.!?]\s+)(?:the|a|an|soft|warm|golden)\s+(?:\w+\s+)?(?:sky|sun|sunset|sunrise|sunlight|moonlight|light|lighting|weather|air|clouds?)\s+[^.!?$]*[.!?]/gi, '$1')
      .replace(/,?\s+(?:at|during|under|in)\s+(?:the\s+|an?\s+)?(?:\w+\s+)?(?:sunset|sunrise|dusk|dawn|twilight|moonlight|sunlight|golden hour|sky|setting sun|rising sun)(?=[.,!?]|$)/gim, '')
      .replace(/[ \t]{2,}/g, ' ').trimEnd();
    return /[\p{L}]/u.test(x) ? x : l;
  }).join('\n');
/** R229: they walk on the water, and nobody swims. */
const walksOnWater = (asked: string) => /\bwalk\w*\s+(?:on|over|across)\s+(?:the\s+)?water\b/i.test(asked) && !/\bsw[iau]m|\bdiv(?:e|ing)/i.test(asked);
/** Small models have a water animal swim whatever was asked, also after a second look: the verb is put right by code. */
const walks = (t: string) =>
  t.replace(/\s+underwater\b/gi, '').replace(/\bsw(im(?:s|ming)?|am|um)\b/gi, (w) => {
    const to = { swim: 'walk', swims: 'walks', swimming: 'walking', swam: 'walked', swum: 'walked' }[w.toLowerCase()] ?? w;
    return /^S/.test(w) ? to[0].toUpperCase() + to.slice(1) : to;
  });

/** R229: who the message calls main, main 2, …: "main is a squirrel that …", "main 2 is an old bear". */
function mainsSaid(asked: string): { name: string; what: string; noun: string }[] {
  return [...asked.matchAll(/\bmain\s*(\d+)?\s+(?:is|=)\s+((?:an?|the|een|de|het)\s+)([\p{L}-]+)(?=\s*(?:$|[.,;!?\n]|(?:that|who|which|and|die|dat|en)\b))/giu)].map((m) => ({
    name: !m[1] || m[1] === '1' ? 'main' : `main${m[1]}`,
    what: `${/^(?:the|de|het)/i.test(m[2]) ? (/^the/i.test(m[2]) ? 'a ' : 'een ') : m[2].toLowerCase()}${m[3]}`,
    noun: m[3],
  }));
}

/** The name inside ${…} without what hangs on it: ${Main} and ${main's} are main. */
const bareName = (x: string) => x.trim().toLowerCase().replace(/['’]s?$/, '');
const usedNames = (t: string) => new Set([...t.matchAll(/\$\{\s*([^}=\n]+?)\s*\}/g)].map((m) => bareName(m[1])));
/** Every number a text can mean a picture with: digits, and words when it talks about pictures ("the first and second picture"). */
function numbersIn(t: string): Set<number> {
  const out = new Set([...t.matchAll(/\d+/g)].map((m) => Number(m[0])));
  if (new RegExp(String.raw`\b${PIC}\b`, 'i').test(t)) for (const w of t.toLowerCase().match(/\p{L}+/gu) ?? []) if (NUMBER_WORDS[w]) out.add(NUMBER_WORDS[w]);
  return out;
}

/** The pictures the message gives. R225: "main 3", "one with 3" and "the third scene" are no picture 3; for the ones the format itself has (1 and 2) any number will do. */
function picturesGiven(asked: string, rules: string): Set<number> {
  const inFormat = new Set([...rules.matchAll(/<Picture (\d+)>/gi)].map((m) => Number(m[1])));
  const rest = !SCENES.test(asked)
    ? asked
    : asked
        .replace(/\b(?:main|scenes?|sc[eè]nes?|prompts?|with|met)\s*#?\d+\b|\b\d+\s+(?:scenes?|sc[eè]nes?|prompts?)\b/gi, ' ')
        .replace(/\b(?:first|second|third|fourth|last|eerste|tweede|derde|vierde|laatste)\s+(?:one|scene|prompt|video|sc[eè]ne|keer)\b|\b(?:de|het)\s+(?:eerste|tweede|derde|vierde)\b(?!\s+(?:foto|plaatje|afbeelding))/gi, ' ');
  return new Set([...numbersIn(rest), ...[...numbersIn(asked)].filter((n) => inFormat.has(n))]);
}

/** What is wrong with the marks, for one more try. Only marks the rules (or the prompt it works on) use are judged. */
export function promptFaults(answer: string, o: { rules: string; asked: string; pictures?: number; /** The number of prompts the message asks for. */ count?: number }): string[] {
  const out: string[] = [];
  const rules = skillBody(o.rules);
  const like = `${rules}\n${o.asked}`;
  if (!answer.trim()) return ['the prompt is empty'];
  const want = o.count ?? promptsWanted(rules);
  const all = partsOf(answer, want);
  if (want && all.length !== want) out.push(`write exactly ${want} prompt${want > 1 ? 's with a line containing only --- between them' : ''} (there are ${all.length})`);
  if (want && all.length > 1 && new Set(all.map((p) => p.replace(/\s+/g, ' ').toLowerCase())).size < all.length) out.push(`the ${want} prompts must differ: let something else happen and be said in each, with the same characters`);
  // R224: the format of a skill is a rule; without one the user's own prompt is the measure, with the habits it has.
  const ruled = DEFINES.test(rules);
  const theirs = usedNames(o.asked);
  if (DEFINES.test(like))
    all.forEach((p, i) => {
      const at = all.length > 1 ? ` in prompt ${i + 1}` : '';
      const defs = [...p.matchAll(/\$\{\s*([^}=\n]+?)\s*=/g)].map((m) => m[1]);
      const names = defs.map(bareName);
      const uses = usedNames(p);
      // "${main=a man} walks to the bench": defined right where it is used.
      const inPlace = new Set(p.split('\n').filter((l) => /\p{L}/u.test(l.replace(/\$\{[^}]*\}/g, ''))).flatMap((l) => [...l.matchAll(/\$\{\s*([^}=\n]+?)\s*=/g)].map((m) => bareName(m[1]))));
      if (!defs.length && ruled) out.push(`define every character at the top with \${main=…}${at}`);
      for (const d of new Set(defs)) {
        const n = bareName(d);
        if (names.filter((x) => x === n).length > 1) out.push(`\${${d}=…} is defined twice${at}: define it once, then write \${${d}}`);
        if (!uses.has(n) && !inPlace.has(n) && (ruled || theirs.has(n))) out.push(`\${${d}=…} is defined${at} but \${${d}} is never used in the scene`);
      }
      for (const u of uses) if (defs.length && !names.includes(u) && (ruled || !theirs.has(u))) out.push(`\${${u}} is used${at} but never defined at the top`);
    });
  // [ ] of the skill must be filled in; [ ] the user wrote themselves (and the skill does not have) stays.
  if (fillsBrackets(rules)) {
    const left = [...answer.matchAll(/\[[^\]\n]*\]/g)].map((m) => m[0]).find((b) => rules.includes(b) || !o.asked.includes(b));
    if (left) out.push(`no [ ] may be left: ${left.slice(0, 60)}`);
  }
  if (/<Picture /i.test(like)) {
    const given = picturesGiven(o.asked, rules);
    for (let i = 1; i <= (o.pictures ?? 0); i++) given.add(i);
    // They named no picture at all: the ones the format itself has are right, unless the skill says to leave out what is not given.
    // R229: who counts the characters ("main 2 is a bear") uses the format's own places: picture 2 is where main 2 stands.
    const counted = /\bmain\s*\d/i.test(o.asked);
    if ((counted || !/\bleave\b[^.\n]{0,30}\bout\b/i.test(rules)) && !o.pictures && !/<\s*picture\s+\d/i.test(o.asked) && !new RegExp(NUMBERED, 'iu').test(o.asked)) for (const m of rules.matchAll(/<Picture (\d+)>/gi)) given.add(Number(m[1]));
    const wrong = [...new Set([...answer.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1])))].filter((n) => !given.has(n));
    if (/<Picture \d+>\s+in\s+<Picture/.test(answer)) out.push('each <Picture N> stands directly after the character it shows: ${main} in <Picture 1> … ${main2} in <Picture 2>');
    if (wrong.length) out.push(`the user gave no picture ${wrong.join(', ')}: leave ${wrong.map((n) => `<Picture ${n}>`).join(', ')} out`);
  }
  // R229: what the user gave stays what it is.
  if (walksOnWater(o.asked) && /\bsw[iau]m\w*|\bunderwater\b/i.test(answer)) out.push('who walks on the water never swims: write that they walk on the water, or stand on it');
  if (/\bstory\b|\bverhaal/i.test(o.asked) && !/\bshort\b|\bkort\b/i.test(o.asked) && all.length > 1)
    all.forEach((p, i) => {
      const scene = p.replace(/\$\{[^}]*=[^}]*\}/g, '').replace(/<[^>]*>/g, ' ');
      if ((scene.match(/[\p{L}$]+/gu) ?? []).length < 20) out.push(`prompt ${i + 1} is too thin for a story: tell this scene in two or three full sentences`);
    });
  const close = closesWith(rules) ?? closesWith(o.asked);
  if (close)
    for (const p of all) {
      const opens = p.match(/<d>/g)?.length ?? 0;
      const ends = p.match(/<\/d>/g)?.length ?? 0;
      if (close === '</d>' ? opens !== ends : (opens + ends) % 2) out.push(`every spoken line needs <d> directly before and ${close} directly after it`);
      else if (close === '<d>' && p.split('<d>').some((x, i, l) => i % 2 === 1 && i < l.length - 1 && !x.trim())) out.push('nothing is said between two <d>: leave that spoken line out');
    }
  return [...new Set(out)];
}

/** How it stands in the chat: each prompt in a block of its own, so every mark shows and each has a Copy button. */
export const promptBlocksOf = (answer: string, rules: string, count?: number): string =>
  partsOf(answer, count ?? promptsWanted(rules)).map((p) => `\`\`\`prompt\n${p}\n\`\`\``).join('\n\n');
