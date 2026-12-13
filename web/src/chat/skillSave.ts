// R89: a skill-like file in the chat (a SKILL.md, or a .zip/.skill with one) can be saved straight into HiveMind's
// skills, through the same import the Skills tab uses. An unlocked chat saves it locked (hidden), like its other data.
import { fileUrl } from '../components/AnswerView';

/** SKILL.md (any case, also "my-skill.SKILL.md") or a skill archive. */
export const isSkillFile = (name: string) => /(^|[./_-])skill\.md$/i.test(name) || /\.(zip|skill)$/i.test(name);

export const SKILLS_LINK = '/?tab=skills';

/** Saves the chat file as a HiveMind skill; returns the new skill's name. */
export async function saveFileAsSkill(path: string, name: string, hidden: boolean, f: typeof fetch = fetch): Promise<string> {
  const got = await f(fileUrl(path, false));
  if (!got.ok) throw new Error(`Could not read ${name}`);
  const q = `?name=${encodeURIComponent(name)}${hidden ? '&hidden=1' : ''}`;
  const archive = /\.(zip|skill)$/i.test(name);
  const res = await f(`/api/skills/import${q}`, {
    method: 'POST',
    headers: { 'content-type': archive ? 'application/zip' : 'application/json' },
    body: archive ? await got.arrayBuffer() : JSON.stringify({ text: await got.text(), name: name.replace(/\.md$/i, '') }),
  });
  const out = (await res.json().catch(() => ({}))) as { skill?: { name: string }; error?: string };
  if (!res.ok || !out.skill) throw new Error(out.error ?? `Could not save ${name} as a skill`);
  return out.skill.name;
}
