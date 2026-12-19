// R126 — a datasheet per model from the user's own ratings ("How did this go?" under an answer): what went well, what
// failed and why, per kind of work. Auto reads it: a model the user rated bad for this question is not tried again on
// it, and one that keeps failing (4 times or more) gives way to a model that did well. Only the model, the kind of
// work, the vote and a reason from the fixed list are kept — never a word of the chat (it may be an unlocked one).
import type { AnswerRating, ChatEvent, RatingWhy } from '@hivemind/shared';
import { db } from '../db/index.js';

export type WorkKind = 'chat' | 'code';
/** From this many bad ratings (and at least twice the good ones) Auto avoids the model for that kind of work. */
export const AVOID_AFTER = 4;
/** Only the newest ratings count, so a model can win back its place (a new version, other questions). */
const NEWEST = 20;

export const WHY_TEXT: Record<RatingWhy, string> = {
  refused: 'refused to answer',
  wrong: 'wrong answer',
  ignored: 'did not do what was asked',
  short: 'too short or lazy',
  broken: 'the code or file did not work',
  slow: 'too slow',
  other: 'other',
};
export const isWhy = (x: unknown): x is RatingWhy => typeof x === 'string' && Object.hasOwn(WHY_TEXT, x);

export interface Tally {
  good: number;
  bad: number;
}
export const avoided = (t?: Tally) => !!t && t.bad >= AVOID_AFTER && t.bad >= t.good * 2;
export const proven = (t?: Tally) => !!t && t.good > t.bad;

/** Which model an answer is judged on: the one that did the work, not the small helper that only runs the steps. */
export function ratedModel(events: ChatEvent[], fallback?: string): { model: string; kind: WorkKind } | undefined {
  const evs = events.filter((e): e is Extract<ChatEvent, { type: 'model' }> => e.type === 'model');
  const main = evs.filter((e) => !e.reason.startsWith('fast model for the steps'));
  const model = main.at(-1)?.model ?? fallback;
  return model ? { model, kind: evs.find((e) => e.kind)?.kind ?? 'chat' } : undefined;
}

/** One rating per answer; rating it again replaces it, 'none' takes it back. */
export function rateModel(r: { ownerId: string; messageId: string; questionId: string; model: string; kind: WorkKind; vote: AnswerRating | 'none'; why?: RatingWhy }): void {
  db.prepare('DELETE FROM model_ratings WHERE owner_id = ? AND message_id = ?').run(r.ownerId, r.messageId);
  if (r.vote === 'none') return;
  db.prepare('INSERT INTO model_ratings (owner_id, message_id, question_id, model, kind, vote, why, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    r.ownerId, r.messageId, r.questionId, r.model, r.kind, r.vote, r.vote === 'bad' ? (r.why ?? null) : null, Date.now(),
  );
}

interface Row {
  model: string;
  kind: WorkKind;
  vote: AnswerRating;
  why: RatingWhy | null;
  at: number;
}
const rowsOf = (ownerId: string) =>
  db.prepare('SELECT model, kind, vote, why, at FROM model_ratings WHERE owner_id = ? ORDER BY at DESC, rowid DESC').all(ownerId) as unknown as Row[];

/** Good/bad per model for one kind of work, over each model's newest ratings. */
export function tallies(ownerId: string, kind: WorkKind): Map<string, Tally> {
  const out = new Map<string, Tally>();
  for (const r of rowsOf(ownerId)) {
    if (r.kind !== kind) continue;
    const t = out.get(r.model) ?? { good: 0, bad: 0 };
    if (t.good + t.bad >= NEWEST) continue;
    t[r.vote]++;
    out.set(r.model, t);
  }
  return out;
}

/** The models already rated bad on this very question. */
export const failedOn = (ownerId: string, questionId: string): Set<string> =>
  new Set(
    (db.prepare("SELECT DISTINCT model FROM model_ratings WHERE owner_id = ? AND question_id = ? AND vote = 'bad'").all(ownerId, questionId) as { model: string }[]).map((r) => r.model),
  );

const short = (id: string) => id.split('/').slice(1).join('/') || id;

/**
 * Auto's final choice. `base` = what it would take without ratings; `pool` = the other unrestricted models that run well
 * here, best first. The base stays unless it failed on this question or keeps failing; then a model with more good than
 * bad ratings goes first, then the pool's order. Everything failed: one not tried on this question, else the base.
 */
export function chooseRated(o: { base: string; pool: string[]; tally: Map<string, Tally>; failed: Set<string> }): { model: string; why?: string } {
  if (!o.failed.has(o.base) && !avoided(o.tally.get(o.base))) return { model: o.base };
  const fresh = [...new Set(o.pool)].filter((m) => m !== o.base && !o.failed.has(m));
  const net = (m: string) => (proven(o.tally.get(m)) ? o.tally.get(m)!.good - o.tally.get(m)!.bad : 0);
  const next = fresh.filter((m) => !avoided(o.tally.get(m))).sort((a, b) => net(b) - net(a))[0] ?? (o.failed.has(o.base) ? fresh[0] : undefined);
  if (!next) return { model: o.base };
  const t = o.tally.get(o.base);
  const why = o.failed.has(o.base) ? `you rated ${short(o.base)} bad on this question` : `${short(o.base)} went wrong ${t!.bad} of ${t!.good + t!.bad} times`;
  const n = o.tally.get(next);
  return { model: next, why: `${why}${proven(n) ? `, ${short(next)} went well ${n!.good} of ${n!.good + n!.bad} times` : ''}` };
}

export interface ModelRecord {
  kinds: { kind: WorkKind; good: number; bad: number; avoided: boolean }[];
  /** Why it failed, most often first. */
  failures: { why: RatingWhy; text: string; n: number }[];
  last: number;
}
/** Everything the ratings say, per model. */
export function records(ownerId: string): Map<string, ModelRecord> {
  const out = new Map<string, ModelRecord>();
  for (const kind of ['chat', 'code'] as const)
    for (const [model, t] of tallies(ownerId, kind)) {
      const r = out.get(model) ?? { kinds: [], failures: [], last: 0 };
      r.kinds.push({ kind, ...t, avoided: avoided(t) });
      out.set(model, r);
    }
  for (const x of rowsOf(ownerId)) {
    const r = out.get(x.model);
    if (!r) continue;
    r.last = Math.max(r.last, x.at);
    if (x.vote !== 'bad') continue;
    const why = isWhy(x.why) ? x.why : 'other';
    const f = r.failures.find((y) => y.why === why);
    if (f) f.n++;
    else r.failures.push({ why, text: WHY_TEXT[why], n: 1 });
  }
  for (const r of out.values()) r.failures.sort((a, b) => b.n - a.n);
  return out;
}

/** The record in one line, for the agent (model_details). */
export const recordLine = (r: ModelRecord): string =>
  `${r.kinds.map((k) => `${k.kind}: ${k.good} good, ${k.bad} bad${k.avoided ? ' (avoid it for this)' : ''}`).join(' · ')}${r.failures.length ? ` · failed on: ${r.failures.map((f) => `${f.text} (${f.n}×)`).join(', ')}` : ''}`;

/** The user's "Forget": this model starts fresh. */
export const forgetModel = (ownerId: string, model: string): number =>
  Number(db.prepare('DELETE FROM model_ratings WHERE owner_id = ? AND model = ?').run(ownerId, model).changes);
