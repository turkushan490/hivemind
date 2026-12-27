// Part "do it instead of saying it": the JSON the small models must answer in, as flat schemas the engine can enforce
// (Ollama's `format`). The reason comes first and the decision after it, so the decision follows from the reason. The
// same shape is written in each prompt: a provider that cannot enforce a schema still reads it there.
import { INTENT_NAMES } from './intentNames.js';

type Schema = Record<string, unknown>;
const text: Schema = { type: 'string' };
const yes: Schema = { type: 'boolean' };
const list: Schema = { type: 'array', items: { type: 'string' } };
const oneOf = (...names: readonly string[]): Schema => ({ type: 'string', enum: [...names] });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({ type: 'object', properties, required });

/** The planner. `files` is one line per task ("index.html, style.css"). */
export const PLAN_SCHEMA = object(
  {
    why: text,
    // R235: what a right answer needs, before the level is chosen.
    web: yes,
    exact: yes,
    items: list,
    unclear: text,
    intents: { type: 'array', items: oneOf(...INTENT_NAMES) },
    level: oneOf('easy', 'normal', 'hard'),
    action: oneOf('answer', 'images', 'show', 'ask'),
    count: { type: 'integer' },
    skills: yes,
    tasks: list,
    files: list,
    steps: list,
    question: text,
    buttons: list,
  },
  ['why', 'web', 'exact', 'items', 'unclear', 'intents', 'level', 'action', 'count', 'skills'],
);

/** R240: the facts of an answer, each with the words of a page that say it. */
export const FACTS_SCHEMA = object({ facts: { type: 'array', items: object({ fact: text, quote: text, says: yes }) } });

/** The supervisor. */
export const SUPERVISOR_SCHEMA = object({ why: text, missing: list, done: yes, next: text, askUser: text });

/** One picture looked at: what is seen and what is wrong first, then the verdict. */
export const PICTURE_VERDICT_SCHEMA = object({ seen: text, problems: list, nsfw: yes, same: { type: ['boolean', 'null'] }, ok: yes });
