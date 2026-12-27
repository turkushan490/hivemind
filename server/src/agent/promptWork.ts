// R222: writing a prompt. A user with a prompt skill pasted a finished prompt and asked to change two things; the answer
// had a character, a skin colour and an effect from other chats in it, took minutes, and broke the skill's syntax. Why:
// every turn got pieces of earlier chats as "use it when it helps", a long message or "fix" with ${…} in it was read as
// code (the deep model, all tools), and the syntax was judged by a model. A prompt is text about what THIS message says,
// so it gets one plain call: the skill, the message, the prompt it works on. Code checks the syntax. Pure.
import { MEMORY_WORDS } from './promptWords.js';

/** The user's own prompt marks: ${main=…}, ${main}, <Picture 1>, <d>…<d>. */
export const PROMPT_MARKS = /\$\{\s*[\w-]+\s*[=}]|<\s*picture\s+\d+\s*>|<d>/i;
export const hasPromptMarks = (t: string) => PROMPT_MARKS.test(t);

/** A skill that says how to write a prompt: its own marks, or its name / description says prompt. */
export const isPromptSkill = (s: { name: string; text: string }) =>
  hasPromptMarks(s.text) || /prompt/i.test(s.name) || /\bprompts?\b/i.test(s.text.match(/^description:\s*(.+)$/m)?.[1] ?? '');

/** The words of a message without its marks and numbered pictures (they name things, they ask for nothing). */
export const withoutMarks = (t: string) => t.replace(/\$\{[^}]*\}/g, ' ').replace(/<\s*picture\s+\d+\s*>|<\/?d>/gi, ' ').replace(/\b(?:pictures?|pics?|images?|photos?|foto'?s?|afbeelding(?:en)?|plaatjes?)\s*#?\d+\b/gi, ' ');

/** The message points at something outside this chat (a saved memory, an earlier chat). */
export const pointsBack = (t: string) => MEMORY_WORDS.test(t.replace(/\$\{[^}]*\}/g, ' '));

/** What the writer is told. The skill is the format; the message is the only source of what is in it. */
export function writerSystem(o: { skills: { name: string; text: string }[]; way?: string; locked?: string; picture?: string; memory?: string }): string {
  return [
    `You write prompts for a picture or video model. The user's newest message is the whole job.
- What is in the prompt comes ONLY from the user: this message, and the prompt they are working on. Never add a person, name, look, colour, object, place or effect they did not give.
- When the message holds a prompt, or changes one you wrote before, that prompt is the base: change exactly what they ask and keep every other word, name, number and mark as it is. A person, place or action they replace is gone everywhere in the prompt, with the words that belonged only to it.
- A \${name} is always a person, an animal or a thing that takes part, never an action, a place or a time. The format shows two as an example: define exactly the ones the user gives, one or five. "from picture 1" is not part of a description: it becomes <Picture 1> after the name in the scene, if the format has that mark.
- Follow what happens in the order they say it: who does it, from where to where, next to whom, who says what to whom.
- Read past typing and dictation mistakes.
- Hard line: never sexual content involving minors.
- Answer with the finished prompt only: no introduction, no explanation, no question, no code fence. Write it in the language of the prompt they are working on, or else of their message; spoken words stay in the language they gave.`,
    ...(() => {
      const n = Math.max(0, ...o.skills.map((s) => promptsWanted(s.text) ?? 0));
      return n > 1 ? [`This job is ${n} prompts. Every change the user asks for goes into ALL ${n}, the first one too: no replaced person, place or action comes back in any of them. The ${n} have the same characters but each shows something else happening: other actions and other spoken words, in the place the user gave.`] : [];
    })(),
    ...(o.locked ? [o.locked] : []),
    ...(o.way ? [`Way of working: ${o.way}`] : []),
    ...o.skills.map((s) => `THE FORMAT, from the user's skill "${s.name}". Follow every rule in it exactly:\n\n${s.text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()}`),
    ...(o.picture ? [o.picture] : []),
    ...(o.memory ? [`The user asked to use something from before. Take only what they point at:\n${o.memory}`] : []),
  ].join('\n\n');
}

const NUMBERS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6 };
/** How many separate prompts the skill wants, divided by a line with only ---. */
export function promptsWanted(rules: string): number | undefined {
  const m = /`?---`?/.test(rules.replace(/^---\n[\s\S]*?\n---\n/, '')) ? rules.match(/\b(?:exactly|precies)\s+(\d+|[a-z]+)\b[^.\n]{0,40}\bprompts?\b/i) : null;
  return m ? (Number(m[1]) || NUMBERS[m[1].toLowerCase()]) : undefined;
}
export const splitPrompts = (t: string) => t.split(/^\s*---\s*$/m).map((x) => x.trim()).filter(Boolean);

/** Takes the wrapping off (a fence, "Here is your prompt:") and writes the marks as the skill does. */
export function tidyPrompt(answer: string, rules: string, message = ''): string {
  let t = answer.replace(/^```[^\n]*$/gm, '').trim();
  // A model that first copies the skill (or the message) into its answer: those lines go, and so do headings.
  if (/\$\{\s*[\w-]+\s*=/.test(rules)) {
    const copied = new Set([...rules.split('\n'), ...message.split('\n').filter((l) => !hasPromptMarks(l))].map((l) => l.trim()).filter((l) => l && !/^-{3,}$/.test(l)));
    t = t.split('\n').filter((l) => !/^#{1,6}\s/.test(l) && !copied.has(l.trim())).join('\n').replace(/^(?:\s*-{3,}[ \t]*(?:\n|$))+/, '').replace(/(?:\n\s*-{3,}[ \t]*)+\s*$/, '').trim();
  }
  const first = t.search(/\$\{/);
  // An opening line of its own before a format that starts with a definition.
  if (first > 0 && first < 200 && /\$\{\s*[\w-]+\s*=/.test(rules) && /:\s*$/.test(t.slice(0, first).trim())) t = t.slice(first);
  // <d>spoken<d>: a model that knows HTML closes it with </d>.
  if (/<d>/.test(rules) && !/<\/d>/.test(rules)) t = t.replace(/<\s*\/\s*d\s*>/gi, '<d>');
  if (/<Picture /.test(rules)) t = t.replace(/<\s*picture\s*#?\s*(\d+)\s*\/?>/gi, '<Picture $1>');
  // Small models keep the skill's [ ]: a place still holding the skill's own words is empty and goes, around real content
  // only the brackets go.
  if (/\bbrackets\b/i.test(rules)) {
    const holders = new Set([...rules.matchAll(/\[([^\]\n]+)\]/g)].map((m) => m[1].trim().toLowerCase()));
    t = t.replace(/ ?\[([^\[\]\n]*)\]/g, (all: string, x: string) => (!x.trim() || holders.has(x.trim().toLowerCase()) ? '' : (all.startsWith(' ') ? ' ' : '') + x.trim()));
  }
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/** What is wrong with the marks, for one more try. Only marks the rules (or the prompt it works on) use are judged. */
export function promptFaults(answer: string, o: { rules: string; asked: string; pictures?: number }): string[] {
  const out: string[] = [];
  const like = `${o.rules}\n${o.asked}`;
  if (!answer.trim()) return ['the prompt is empty'];
  const want = promptsWanted(o.rules);
  const all = want ? splitPrompts(answer) : [answer];
  if (want && all.length !== want) out.push(`write exactly ${want} prompts with a line containing only --- between them (there are ${all.length})`);
  if (want && all.length > 1 && new Set(all.map((p) => p.replace(/\s+/g, ' ').toLowerCase())).size < all.length) out.push(`the ${want} prompts must differ: let something else happen and be said in each, with the same characters`);
  if (/\$\{\s*[\w-]+\s*=/.test(like))
    all.forEach((p, i) => {
      const at = all.length > 1 ? ` in prompt ${i + 1}` : '';
      const defs = [...p.matchAll(/\$\{\s*([\w-]+)\s*=/g)].map((m) => m[1]);
      const uses = new Set([...p.matchAll(/\$\{\s*([\w-]+)\s*\}/g)].map((m) => m[1]));
      if (!defs.length) out.push(`define every character at the top with \${main=…}${at}`);
      for (const d of new Set(defs)) {
        if (defs.filter((x) => x === d).length > 1) out.push(`\${${d}=…} is defined twice${at}: define it once, then write \${${d}}`);
        if (!uses.has(d)) out.push(`\${${d}=…} is defined${at} but \${${d}} is never used in the scene`);
      }
      for (const u of uses) if (defs.length && !defs.includes(u)) out.push(`\${${u}} is used${at} but never defined at the top`);
    });
  if (/\bbrackets\b/i.test(o.rules) && /\[[^\]\n]*\]/.test(answer)) out.push(`no [ ] may be left: ${answer.match(/\[[^\]\n]*\]/)![0].slice(0, 60)}`);
  if (/<Picture /i.test(like)) {
    const given = new Set([...o.asked.matchAll(/\d+/g)].map((m) => Number(m[0])));
    for (let i = 1; i <= (o.pictures ?? 0); i++) given.add(i);
    const wrong = [...new Set([...answer.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1])))].filter((n) => !given.has(n));
    if (wrong.length) out.push(`the user gave no picture ${wrong.join(', ')}: leave ${wrong.map((n) => `<Picture ${n}>`).join(', ')} out`);
  }
  if (/<d>/.test(like)) all.forEach((p) => (p.match(/<d>/g)?.length ?? 0) % 2 && out.push('every spoken line needs <d> directly before and directly after it'));
  if (/<d>/.test(like) && all.some((p) => p.split('<d>').some((x, i, l) => i % 2 === 1 && i < l.length - 1 && !x.trim()))) out.push('nothing is said between two <d>: leave that spoken line out');
  return [...new Set(out)];
}

/** How it stands in the chat: each prompt in a block of its own, so every mark shows and each has a Copy button. */
export const promptBlocksOf = (answer: string, rules: string): string =>
  (promptsWanted(rules) ? splitPrompts(answer) : [answer]).map((p) => `\`\`\`prompt\n${p}\n\`\`\``).join('\n\n');
