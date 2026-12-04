// Skill maker (Chat preset "skillMaker"): draft a skill, TEST it on an example, and SAVE only after the user's
// explicit OK. Drafting and saving are two distinct steps here — draftSkill never persists anything, saving happens
// only through saveDraftedSkill when the user confirms. The model call is behind SkillModelCall so tests run offline.
import type { ChatMessage } from '../providers/types.js';
import { toSkillMd } from './skillFormats.js';
import { saveSkill } from './skills.js';
import type { Skill } from '@hivemind/shared';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** A user as the skill maker needs it (same shape as the API's User, kept narrow so tests can pass a stub). */
export interface SkillMakerUser {
  id: string;
  role: string;
  scope?: unknown;
}

/** A drafted skill, before it is saved. */
export interface SkillDraft {
  name: string;
  description: string;
  /** The skill's instructions (SKILL.md body). */
  body: string;
  /** One or two example invocations that show how the skill is used. */
  examples: string[];
  /** The assembled SKILL.md, exactly what saving would write. */
  skillMd: string;
}

/** The result of the quick self-test run on one example (nothing is persisted). */
export interface SkillTest {
  example: string;
  output: string;
  ok: boolean;
  note: string;
}

export interface DraftResult {
  draft: SkillDraft;
  test: SkillTest;
  /** Always false here: a draft is never saved. The web shows this so the user knows to confirm. */
  saved: false;
}

/**
 * Calls a chat model with these messages and returns the whole answer as text. The default (below) picks a usable
 * text model for the user; tests inject a stub with setSkillModelCall so nothing hits the network.
 */
export type SkillModelCall = (user: SkillMakerUser, messages: ChatMessage[], opts: { json?: boolean }) => Promise<string>;

// ---- The real model call (overridden in tests) ----

async function streamToText(adapter: { stream: (req: never, signal: AbortSignal) => AsyncIterable<{ type: string; text?: string }> }, req: unknown, signal: AbortSignal): Promise<string> {
  let out = '';
  for await (const chunk of adapter.stream(req as never, signal)) {
    if (chunk.type === 'token' && chunk.text) out += chunk.text;
  }
  return out;
}

const defaultModelCall: SkillModelCall = async (user, messages, opts) => {
  // Imported lazily so this module (and its tests) don't drag in the whole providers/access stack unless used.
  const { usableRows, adapterFor, allowedModelsOf } = await import('../api/providers.js');
  const { allowedFor } = await import('../services/access.js');
  const access = allowedFor(user as Parameters<typeof allowedFor>[0]);
  for (const row of usableRows(user as Parameters<typeof usableRows>[0], access)) {
    if (row.kind === 'comfyui' || row.kind === 'decision') continue;
    let models;
    try {
      models = await allowedModelsOf(row, access);
    } catch {
      continue;
    }
    const m = models.find((x) => x.kind !== 'image' && x.kind !== 'decision');
    if (!m) continue;
    const adapter = adapterFor(row) as unknown as Parameters<typeof streamToText>[0];
    return streamToText(adapter, { model: m.model, messages, temperature: 0.4, maxTokens: 2000, json: opts.json }, AbortSignal.timeout(120_000));
  }
  throw err(503, 'No usable text model — add an AI provider in Settings → AI providers first');
};

let modelCall: SkillModelCall = defaultModelCall;
/** Tests: swap in a stub model so drafting/testing runs offline. */
export function setSkillModelCall(fn: SkillModelCall): void {
  modelCall = fn;
}
/** Tests: restore the real model call. */
export function resetSkillModelCall(): void {
  modelCall = defaultModelCall;
}

// ---- Draft ----

const DRAFT_SYSTEM =
  'You design reusable "skills" (a SKILL.md: a name, a one-line description, then instructions). ' +
  'Given a goal, write a focused skill. Answer with JSON only: ' +
  '{"name": string, "description": string, "body": string (the instructions, markdown), "examples": string[] (1-2 example user requests this skill handles)}.';

function parseDraftJson(text: string): { name: string; description: string; body: string; examples: string[] } {
  const slice = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(slice) as Record<string, unknown>;
  } catch {
    throw err(502, 'The model did not return a usable skill draft');
  }
  const name = String(obj.name ?? '').trim();
  const description = String(obj.description ?? '').trim();
  const body = String(obj.body ?? '').trim();
  const examples = Array.isArray(obj.examples) ? obj.examples.map((e) => String(e).trim()).filter(Boolean).slice(0, 2) : [];
  if (!name || !body) throw err(502, 'The skill draft is missing a name or instructions');
  return { name, description: description || `${name}: ${body.slice(0, 80)}`, examples: examples.length ? examples : [`Use the ${name} skill.`], body };
}

/**
 * Drafts a skill for a goal and runs one quick self-test on an example. Nothing is persisted: the caller shows the
 * draft and only persists it (saveDraftedSkill) after the user says OK.
 */
export async function draftSkill(user: SkillMakerUser, goal: string, opts: { modelCall?: SkillModelCall } = {}): Promise<DraftResult> {
  const text = String(goal ?? '').trim();
  if (!text) throw err(400, 'Say what the skill should do');
  const call = opts.modelCall ?? modelCall;
  const raw = await call(user, [
    { role: 'system', content: DRAFT_SYSTEM },
    { role: 'user', content: `Goal: ${text}` },
  ], { json: true });
  const parsed = parseDraftJson(raw);
  const skillMd = toSkillMd({ name: parsed.name, description: parsed.description, body: parsed.body, rawExtra: '' });
  const draft: SkillDraft = { name: parsed.name, description: parsed.description, body: parsed.body, examples: parsed.examples, skillMd };

  // Self-test: run the drafted skill (its body as the system prompt) against the first example. No persistence.
  const example = parsed.examples[0];
  let output = '';
  let note = '';
  try {
    output = (await call(user, [
      { role: 'system', content: `You are running the skill "${parsed.name}".\n\n${parsed.body}` },
      { role: 'user', content: example },
    ], {})).trim();
    note = output ? 'The skill produced an answer for the example.' : 'The skill produced no output for the example — refine it before saving.';
  } catch (e) {
    note = `The test could not run: ${(e as Error).message}`;
  }
  const test: SkillTest = { example, output, ok: !!output, note };
  return { draft, test, saved: false };
}

// ---- Save (only on confirm) ----

/**
 * Persists a drafted skill — only ever reached when the user confirmed. The route checks `confirm === true` before
 * calling this, so a draft is never auto-saved.
 */
export function saveDraftedSkill(user: SkillMakerUser, draft: { name: string; description?: string; body: string }): Skill {
  const name = String(draft.name ?? '').trim();
  const body = String(draft.body ?? '').trim();
  if (!name || !body) throw err(400, 'A skill needs a name and instructions');
  const md = toSkillMd({ name, description: String(draft.description ?? '').trim() || name, body, rawExtra: '' });
  return saveSkill(user, [{ path: 'SKILL.md', data: Buffer.from(md) }]).skill;
}
