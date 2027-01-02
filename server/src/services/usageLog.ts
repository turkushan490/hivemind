// R334: what every model call was for, in one table: a chat, HiveBot, a program with an API key, a workflow, or HiveMind's own work.
// The caller goes along the async flow (like modelUse.ts), so the one place all calls pass (adapterFor) can note it.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { UsageItem, UsageReport } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { now } from '../clock.js';
import { db } from '../db/index.js';
import type { ProviderAdapter } from '../providers/types.js';
import { comfyReport } from './comfyMeter.js';
import { currentUse } from './modelUse.js';
import { COMPARE, EUR_PER_USD } from './pricing.js';
import { isTestUser } from './testUserId.js';
import { isUnlocked } from './unlock.js';

export type UsageKind = 'chat' | 'hivebot' | 'api' | 'workflow' | 'own';
export interface UsageFor {
  kind: UsageKind;
  ownerId: string;
  /** The chat, external chat or workflow. */
  ref?: string;
  /** The program of an API call ("Claude Code"). */
  name?: string;
  tokenId?: string;
}
const als = new AsyncLocalStorage<UsageFor>();

/** From here on in this request every model call is for this. */
export const usageFromHere = (u: UsageFor) => als.enterWith(u);
/** Every model call inside `fn` is for this; a workflow a chat or program started stays with that chat or program. */
export const usageAs = <T>(u: UsageFor, fn: () => T): T => (als.getStore() ? fn() : als.run(u, fn));
/** Like usageAs, but whatever started it: a queue that goes on by itself works for somebody else than who woke it. */
export const usageOnly = <T>(u: UsageFor, fn: () => T): T => als.run(u, fn);
/** R356: the client name of a ComfyUI job, with for whom it is: comfyMeter.ts reads that back. */
export const comfyClient = (by: string): string => {
  const u = als.getStore();
  return u && u.kind !== 'own' && !isTestUser(u.ownerId) ? [by, u.kind, u.ownerId, u.name ?? ''].join('|') : by;
};
/** The external chat of this API call, known once it is stored. */
export const usageRef = (ref: string) => {
  const u = als.getStore();
  if (u) u.ref = ref;
};

/** Counts every call of this adapter. R337: one stopped halfway reports no tokens, so its text is counted (4 characters a token). */
export function counted(adapter: ProviderAdapter, providerId: string, costOf: (model: string, input: number, output: number) => number | undefined): ProviderAdapter {
  const stream = adapter.stream.bind(adapter);
  adapter.stream = (req, signal) => {
    const u = als.getStore();
    const use = currentUse();
    return (async function* () {
      let wrote = 0;
      let ended = false;
      try {
        for await (const c of stream(req, signal)) {
          if (c.type === 'token' || c.type === 'thinking') wrote += c.text.length;
          else if (c.type === 'tool_call') wrote += c.arguments?.length ?? 0;
          else if (c.type === 'done') {
            ended = true;
            if (c.inputTokens || c.outputTokens) note(u, use, providerId, req.model, c, costOf(req.model, c.inputTokens ?? 0, c.outputTokens ?? 0));
          }
          yield c;
        }
      } finally {
        if (!ended && wrote) {
          const c = { inputTokens: Math.ceil(req.messages.reduce((n, m) => n + m.content.length, 0) / 4), outputTokens: Math.ceil(wrote / 4) };
          note(u, use, providerId, req.model, c, costOf(req.model, c.inputTokens, c.outputTokens));
        }
      }
    })();
  };
  return adapter;
}

function note(u: UsageFor | undefined, use: string | undefined, providerId: string, model: string, c: { inputTokens?: number; outputTokens?: number; genMs?: number }, cost: number | undefined) {
  const own = !u || isTestUser(u.ownerId);
  try {
    db.prepare('INSERT INTO usage_log (at, owner_id, kind, ref, name, token_id, provider_id, model, input, output, gen_ms, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      now().getTime(),
      own ? null : u.ownerId,
      own ? 'own' : u.kind,
      own ? null : (u.ref ?? null),
      own ? (u ? 'AI test' : (use ?? null)) : (u.name ?? null),
      own ? null : (u.tokenId ?? null),
      providerId,
      model,
      c.inputTokens ?? 0,
      c.outputTokens ?? 0,
      c.genMs ?? null,
      cost ?? null,
    );
  } catch {
    /* counting never breaks an answer */
  }
}

interface Row {
  owner: string | null;
  kind: UsageKind;
  ref: string | null;
  name: string | null;
  token: string | null;
  model: string;
  calls: number;
  input: number;
  output: number;
  cost: number;
  last: number;
}
const TITLE = {
  chat: "SELECT title, lock = 'unlocked' AS hidden FROM chats WHERE id = ?",
  hivebot: "SELECT title, lock = 'unlocked' AS hidden FROM hivebot_chats WHERE id = ?",
  api: 'SELECT title, 0 AS hidden FROM extern_chats WHERE id = ?',
  workflow: 'SELECT name AS title, hidden FROM canvases WHERE id = ?',
};
const KIND = { chat: 'Chats', hivebot: 'HiveBot', api: 'Other programs', workflow: 'Workflows', own: "HiveMind's own work" };
const ITEMS = 100;
const keyOf = (r: Pick<Row, 'kind' | 'name' | 'token'>) => (r.kind === 'api' ? `api:${r.name ?? ''}:${r.token ?? ''}` : r.kind);

/** Everything used in the last `days` days (1 = since midnight), per chat / program / workflow. */
export function usageReport(user: User, days: number, everyone: boolean): UsageReport {
  const first = new Date(now());
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - days + 1);
  const admin = user.role === 'admin';
  const who = admin && everyone ? '1' : `(owner_id = ?${admin ? " OR kind = 'own'" : ''})`;
  const args = [first.getTime(), ...(admin && everyone ? [] : [user.id])];
  const rows = db
    .prepare(`SELECT owner_id AS owner, kind, ref, name, token_id AS token, model, COUNT(*) AS calls, SUM(input) AS input, SUM(output) AS output, COALESCE(SUM(cost), 0) AS cost, MAX(at) AS last
      FROM usage_log WHERE at >= ? AND ${who} GROUP BY owner_id, kind, ref, name, token_id, model`)
    .all(...args) as unknown as Row[];
  const byDay = new Map(
    (
      db
        .prepare(`SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS calls, SUM(input) AS input, SUM(output) AS output, COALESCE(SUM(cost), 0) AS cost
          FROM usage_log WHERE at >= ? AND kind <> 'own' AND ${who} GROUP BY day`)
        .all(...args) as unknown as UsageReport['byDay']
    ).map((d) => [d.day, d]),
  );
  const perDay = db
    .prepare(`SELECT kind, name, token_id AS token, date(at / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS calls, SUM(input) AS input, SUM(output) AS output, COALESCE(SUM(cost), 0) AS cost
      FROM usage_log WHERE at >= ? AND ${who} GROUP BY kind, name, token_id, day`)
    .all(...args) as unknown as (Pick<Row, 'kind' | 'name' | 'token'> & UsageReport['byDay'][number])[];
  const open = isUnlocked(user);
  // A program with a key sees the numbers, never the names of chats.
  const names = !user.tokenId && !user.scope;
  const title = (r: Row): { key: string; label: string; link?: string } => {
    if (r.kind === 'own') return { key: r.name ?? '', label: r.name ?? 'Background work' };
    if (r.owner !== user.id) {
      const u = db.prepare('SELECT username FROM users WHERE id = ?').get(r.owner) as { username: string } | undefined;
      return { key: `user:${r.owner}`, label: u?.username ?? 'Someone else' };
    }
    if (!names) return { key: 'all', label: KIND[r.kind] };
    const t = r.ref ? (db.prepare(TITLE[r.kind]).get(r.ref) as { title: string; hidden: number } | undefined) : undefined;
    if (!t) return { key: 'gone', label: r.kind === 'api' ? 'Not kept as a chat' : 'Removed or not saved' };
    if (t.hidden && !open) return { key: 'hidden', label: 'Hidden (turn on unlock mode to see them)' };
    const link = r.kind === 'chat' ? `/?tab=chat&chat=${r.ref}` : undefined;
    return { key: r.ref!, label: t.title || 'New chat', ...(link && { link }) };
  };
  const groups = new Map<string, Omit<UsageReport['groups'][number], 'items' | 'byDay'> & { items: Map<string, UsageItem> }>();
  for (const r of rows) {
    const key = keyOf(r);
    const token = r.kind === 'api' && r.token ? (db.prepare('SELECT name FROM api_tokens WHERE id = ?').get(r.token) as { name: string } | undefined)?.name : undefined;
    const g = groups.get(key) ?? { key, kind: r.kind, label: (r.kind === 'api' && r.name) || KIND[r.kind], ...(token && { apiKey: token }), items: new Map<string, UsageItem>() };
    groups.set(key, g);
    const t = title(r);
    const it = g.items.get(t.key) ?? { ...t, calls: 0, input: 0, output: 0, cost: 0, last: 0, models: [] };
    g.items.set(t.key, it);
    it.calls += r.calls;
    it.input += r.input;
    it.output += r.output;
    it.cost += r.cost;
    it.last = Math.max(it.last, r.last);
    const m = it.models.find((x) => x.model === r.model);
    if (m) {
      m.calls += r.calls;
      m.input += r.input;
      m.output += r.output;
    } else it.models.push({ model: r.model, calls: r.calls, input: r.input, output: r.output });
  }
  const size = (x: { input: number; output: number }) => x.input + x.output;
  const list: UsageReport['byDay'] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(first);
    d.setDate(d.getDate() + i);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    list.push(byDay.get(day) ?? { day, calls: 0, input: 0, output: 0, cost: 0 });
  }
  return {
    days,
    compare: COMPARE,
    eurPerUsd: EUR_PER_USD,
    comfy: comfyReport(user, first.getTime(), everyone),
    byDay: list,
    groups: [...groups.values()].map((g) => {
      const items = [...g.items.values()].sort((a, b) => size(b) - size(a));
      for (const i of items) i.models.sort((a, b) => size(b) - size(a));
      // What does not fit in the list still counts in the total.
      const rest = items.slice(ITEMS);
      const more: UsageItem | undefined = rest.length
        ? rest.reduce((a, b) => ({ ...a, calls: a.calls + b.calls, input: a.input + b.input, output: a.output + b.output, cost: a.cost + b.cost, last: Math.max(a.last, b.last) }), { key: 'more', label: `${rest.length} smaller ones`, calls: 0, input: 0, output: 0, cost: 0, last: 0, models: [] } as UsageItem)
        : undefined;
      const byDay = perDay.filter((d) => keyOf(d) === g.key).map(({ day, calls, input, output, cost }) => ({ day, calls, input, output, cost }));
      return { ...g, byDay, items: [...items.slice(0, ITEMS), ...(more ? [more] : [])] };
    }),
  };
}
