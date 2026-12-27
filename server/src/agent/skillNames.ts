// R229 (2026-12-27): "/image-prompt a squirrel" and "use the image prompt skill" name a skill that was not attached: it
// was left out, and a picture was made instead of the prompt.

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "image-prompt" as people type and dictate it: "image-prompt", "image prompt", "Image_Prompt". */
const loose = (name: string) => name.trim().split(/[\s_-]+/).map(esc).join(String.raw`[\s_-]+`);
const B = String.raw`(?<![\p{L}\d_/-])`;
const E = String.raw`(?![\p{L}\d_-])`;
/** A skill that is itself the subject ("change the image-prompt skill", "without the skill"), not one to follow. */
const ABOUT = /\b(?:without|don'?t|not|delete|remove|rename|edit|change|update|improve|zonder|niet|geen|verwijder\w*|verander\w*|hernoem|pas)\b[^.?!\n]{0,40}\bskills?\b|\bskills?\b[^.?!\n]{0,30}\b(?:aanpassen|veranderen|verwijderen)\b/i;

/** The skills the message names: "/name" at the start, or its name together with the word skill. */
export function skillsNamed(text: string, names: string[]): string[] {
  const out: string[] = [];
  const add = (n: string) => out.includes(n) || out.push(n);
  // The longest name first: "video-prompt-triple" is not "video-prompt".
  const sorted = [...names].sort((a, b) => b.length - a.length);
  let rest = text.trimStart();
  for (;;) {
    const hit = sorted.map((n) => ({ n, m: new RegExp(String.raw`^/(?:skill\s+)?${esc(n)}${E}\s*`, 'iu').exec(rest) })).find((x) => x.m);
    if (!hit?.m) break;
    add(hit.n);
    rest = rest.slice(hit.m[0].length);
  }
  if (out.length || !/\bskills?\b/i.test(text) || ABOUT.test(text)) return out;
  let left = text;
  for (const n of sorted) {
    const near = new RegExp(String.raw`${B}${loose(n)}${E}`, 'iu');
    // A name of one plain word ("sfw", "docs") counts only right next to the word skill.
    const oneWord = !/[\s_-]/.test(n.trim());
    const re = oneWord ? new RegExp(String.raw`\bskill\s+(?:called\s+|named\s+)?["'/]?${esc(n)}${E}|${B}${esc(n)}["']?\s+skill\b`, 'iu') : near;
    if (!re.test(left)) continue;
    add(n);
    left = left.replace(re, ' ');
  }
  return out;
}
