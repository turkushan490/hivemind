// R356: what ComfyUI made and what that saved. ComfyUI remembers its finished jobs until it restarts, also the ones a
// program sent straight to it; once a minute the new ones are noted: when, how long, which model, how many. Never a prompt.
import type { ComfyUsage } from '@hivemind/shared';
import { db } from '../db/index.js';
import { comfyDone, type ComfyFile } from './comfyKind.js';
import { writeUnique } from './files.js';
import { COMFY_PRICE, EUR_PER_KWH, EUR_PER_USD, GPU_WATTS } from './pricing.js';

const TICK_MS = 60_000;
const ROOM = 9 * 1024 ** 3;
type Source = ComfyUsage['rows'][number]['source'];

export const comfyOf = (userId: string): { id: string; base: string } | undefined => {
  const r = db.prepare("SELECT id, base_url FROM providers WHERE kind = 'comfyui' AND enabled = 1 AND (owner_id IS NULL OR owner_id = ?) ORDER BY local DESC").get(userId) as { id: string; base_url: string } | undefined;
  return r && { id: r.id, base: r.base_url.replace(/\/+$/, '') };
};
/** Its owner switched it on (Settings → API tokens). */
export const mayComfy = (tokenId: string | undefined): boolean =>
  !!tokenId && !!(db.prepare('SELECT may FROM api_tokens WHERE id = ?').get(tokenId) as { may: string } | undefined)?.may.split(',').includes('comfyui');

export const mineOf = (userId: string, tokenId: string): { id: string; files: ComfyFile[] }[] =>
  (db.prepare('SELECT id, files FROM comfy_log WHERE owner_id = ? AND token_id = ?').all(userId, tokenId) as { id: string; files: string }[]).map((r) => ({ id: r.id, files: JSON.parse(r.files) }));

export function noteSent(id: string, o: { ownerId: string; tokenId: string; name: string }): void {
  db.prepare("INSERT OR IGNORE INTO comfy_log (id, at, source, name, owner_id, token_id) VALUES (?, ?, 'through', ?, ?, ?)").run(id, Date.now(), o.name, o.ownerId, o.tokenId);
}

/** HiveMind's own jobs carry for whom they are in their client name (comfyClient in usageLog.ts). */
function senderOf(client: string): { source: Source; owner: string | null; name: string } {
  const [by, source, owner, ...name] = client.split('|');
  if (!by.startsWith('hivemind')) return { source: 'direct', owner: null, name: '' };
  return { source: (source as Source) || 'chat', owner: owner || null, name: name.join('|') };
}

/** Notes a finished job once. Jobs that came through HiveMind also get their files in Files. */
export function noteDone(id: string, entry: unknown): void {
  const d = comfyDone(entry);
  if (!d) return;
  const s = senderOf(d.client);
  db.prepare('INSERT OR IGNORE INTO comfy_log (id, at, source, name, owner_id) VALUES (?, ?, ?, ?, ?)').run(id, d.at, s.source, s.name, s.owner);
  const row = db.prepare('SELECT source, name, owner_id AS owner FROM comfy_log WHERE id = ?').get(id) as { source: Source; name: string; owner: string | null };
  const through = row.source === 'through';
  const first = db.prepare('UPDATE comfy_log SET at = ?, ms = ?, ok = ?, kind = ?, model = ?, made = ?, files = ? WHERE id = ? AND ms IS NULL').run(d.at, d.ms, Number(d.ok), d.kind, d.model, d.made, JSON.stringify(through ? d.files : []), id).changes;
  if (first && through && d.ok && row.owner) void keep(row.owner, row.name, d.at, d.files.filter((f) => f.type === 'output')).catch((e) => console.warn(`ComfyUI files not kept: ${(e as Error).message}`));
}

async function keep(ownerId: string, name: string, at: number, files: ComfyFile[]) {
  const c = comfyOf(ownerId);
  if (!c) return;
  const { cleanName } = await import('./files.js');
  for (const f of files) {
    const res = await fetch(`${c.base}/view?${new URLSearchParams({ ...f })}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    writeUnique(`comfyui/${new Date(at).toISOString().slice(0, 10)}/${cleanName(name)}/${cleanName(f.filename)}`, Buffer.from(await res.arrayBuffer()), ownerId);
  }
}

let roomAt = 0;
/** Idle chat models leave the card for this job, as for HiveMind's own; a model that is answering is waited for, shorter than a program's patience. */
export async function roomFor(userId: string, comfyId: string): Promise<void> {
  if (Date.now() - roomAt < 20_000) return;
  roomAt = Date.now();
  const { makeRoomForComfy } = await import('./comfyRoom.js');
  await makeRoomForComfy(userId, ROOM, 'background', { comfyProviderId: comfyId, job: 'a program that uses ComfyUI', signal: AbortSignal.timeout(80_000) }).catch(() => {});
}

const seen = new Set<string>();
/** One look at every ComfyUI: all it remembers the first time, then the newest. */
export async function comfyMeterTick(): Promise<void> {
  const rows = db.prepare("SELECT DISTINCT base_url FROM providers WHERE kind = 'comfyui' AND enabled = 1").all() as { base_url: string }[];
  for (const { base_url } of rows) {
    const res = await fetch(`${base_url.replace(/\/+$/, '')}/history?max_items=${seen.has(base_url) ? 200 : 10_000}`, { signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    if (!res?.ok) continue;
    for (const [id, entry] of Object.entries((await res.json()) as Record<string, unknown>)) noteDone(id, entry);
    seen.add(base_url);
  }
}
export function startComfyMeter(): void {
  let busy = false;
  const look = () => {
    if (busy) return;
    busy = true;
    void comfyMeterTick()
      .catch(() => {})
      .finally(() => (busy = false));
  };
  look();
  setInterval(look, TICK_MS).unref();
}

/** Jobs sent straight to ComfyUI belong to nobody: only an admin sees them. */
export function comfyReport(user: { id: string; role: string }, from: number, everyone: boolean): ComfyUsage {
  const admin = user.role === 'admin';
  const who = admin && everyone ? '1' : `(owner_id = ?${admin ? ' OR owner_id IS NULL' : ''})`;
  const args = admin && everyone ? [] : [user.id];
  const rows = db
    .prepare(`SELECT source, name, kind, model, COUNT(*) AS jobs, SUM(made) AS made, SUM(1 - ok) AS failed, SUM(ms) AS ms FROM comfy_log WHERE ms IS NOT NULL AND at >= ? AND ${who} GROUP BY source, name, kind, model`)
    .all(from, ...args) as unknown as Omit<ComfyUsage['rows'][number], 'worth'>[];
  const { since } = db.prepare(`SELECT MIN(at) AS since FROM comfy_log WHERE ms IS NOT NULL AND ${who}`).get(...args) as { since: number | null };
  return {
    ...(since && { since }),
    price: COMFY_PRICE,
    watts: GPU_WATTS,
    kwh: EUR_PER_KWH,
    eurPerUsd: EUR_PER_USD,
    rows: rows.map((r) => ({ ...r, worth: r.made * ((COMFY_PRICE as Record<string, number>)[r.kind] ?? 0) })),
  };
}
