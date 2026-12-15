// R74: the LoRA cards in the app DB (table lora_cards): read once from Civitai, then used for every picture with that
// LoRA. A LoRA with no Civitai page is stored as a "none" card for a week, so it is not looked up on every picture.
import { db, getSetting, setSetting } from '../db/index.js';
import { lockedLoraVisible } from './loraDownload.js';
import { buildLoraCard, loraManagerInfo, searchLoraByName, splitTags, type LoraCard } from './loraCard.js';

const NONE_FOR_MS = 7 * 24 * 3600_000;

interface Row {
  name: string;
  card: string;
  at: number;
}

type Stored = LoraCard | { name: string; none: true; why: string; at: string };

export function storedCard(ownerId: string, name: string): Stored | undefined {
  const row = db.prepare('SELECT name, card, at FROM lora_cards WHERE owner_id = ? AND name = ?').get(ownerId, name) as Row | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.card) as Stored;
  } catch {
    return undefined;
  }
}

/**
 * R101: stored hidden when read for a hidden chat (or unlocked screen) the first time, or when the LoRA is not one
 * HiveMind put in loras/HiveMind/ for normal chats. Once hidden it stays hidden.
 */
export function saveCard(ownerId: string, card: Stored, hidden = false): void {
  const set = lockOverride(ownerId, card.name);
  const h = set !== undefined ? Number(set) : hidden || !lockedLoraVisible(card.name) ? 1 : 0;
  db.prepare(
    'INSERT INTO lora_cards (owner_id, name, card, at, hidden) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_id, name) DO UPDATE SET card = excluded.card, at = excluded.at, hidden = CASE WHEN ? THEN excluded.hidden ELSE MAX(lora_cards.hidden, excluded.hidden) END',
  ).run(ownerId, card.name, JSON.stringify(card), Date.now(), h, set !== undefined ? 1 : 0);
}

// R103: the user moves a LoRA to the locked or the normal side by hand; that choice beats the folder rule.
const lockKey = (ownerId: string) => `lora.locks.${ownerId}`;
const normName = (n: string) => n.replace(/\\/g, '/');
export function loraLocks(ownerId: string): Record<string, boolean> {
  try {
    return JSON.parse(getSetting(lockKey(ownerId)) || '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}
const lockOverride = (ownerId: string, name: string): boolean | undefined => loraLocks(ownerId)[normName(name)];
/** Locked = only shown and used while unlocked (hidden chats, the screen after the PIN). */
export function loraLocked(ownerId: string, name: string): boolean {
  return lockOverride(ownerId, name) ?? !lockedLoraVisible(name);
}
export function setLoraLocked(ownerId: string, name: string, locked: boolean): void {
  const all = loraLocks(ownerId);
  all[normName(name)] = locked;
  setSetting(lockKey(ownerId), JSON.stringify(all));
  db.prepare('UPDATE lora_cards SET hidden = ? WHERE owner_id = ? AND (name = ? OR name = ?)').run(locked ? 1 : 0, ownerId, name, normName(name));
}

/** R101: whether a stored card may be shown or used while locked. */
export function cardHidden(ownerId: string, name: string): boolean {
  const r = db.prepare('SELECT hidden FROM lora_cards WHERE owner_id = ? AND name = ?').get(ownerId, name) as { hidden: number } | undefined;
  return r ? !!r.hidden : !lockedLoraVisible(name);
}

/** Every card of the owner (real ones only), newest first; hidden ones only when unlocked. */
export function listCards(ownerId: string, unlocked = true): LoraCard[] {
  const rows = db.prepare(`SELECT name, card, at FROM lora_cards WHERE owner_id = ? ${unlocked ? '' : 'AND hidden = 0'} ORDER BY at DESC`).all(ownerId) as unknown as Row[];
  return rows.flatMap((r) => {
    try {
      const c = JSON.parse(r.card) as Stored;
      return 'none' in c ? [] : [c];
    } catch {
      return [];
    }
  });
}

/** The user's own trigger words (Settings): one group per line, tags split by commas. Kept when the card is read again. */
export function setCardTriggers(ownerId: string, name: string, text: string): LoraCard | undefined {
  const c = storedCard(ownerId, name);
  const hidden = cardHidden(ownerId, name);
  if (!c || 'none' in c) return undefined;
  const groups = text
    .split('\n')
    .map(splitTags)
    .filter((g) => g.length)
    .slice(0, 20);
  const card: LoraCard = { ...c, groups, triggers: [...new Set(groups.flat())], edited: true };
  saveCard(ownerId, card, hidden);
  return card;
}

export function deleteCard(ownerId: string, name: string): void {
  db.prepare('DELETE FROM lora_cards WHERE owner_id = ? AND name = ?').run(ownerId, name);
}

/**
 * The card of a LoRA: from the DB, else read from Civitai (by the version id a download gave, else what LoRA Manager in
 * ComfyUI knows of the file: its Civitai ids or its SHA-256 → by-hash) and stored. `refresh` reads it again (the user's
 * edited trigger words are kept). Undefined: no Civitai page (or it cannot be reached now).
 */
export async function loraCardFor(
  ownerId: string,
  name: string,
  o: { comfyUrl?: string; key?: string; sfw: boolean; hidden?: boolean; versionId?: number; modelId?: number; refresh?: boolean; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<LoraCard | undefined> {
  const had = storedCard(ownerId, name);
  if (had && !o.refresh) {
    if (!('none' in had)) return had;
    if (Date.now() - Date.parse(had.at) < NONE_FOR_MS && !o.versionId && !o.modelId) return undefined;
  }
  let ids: { versionId?: number; modelId?: number; sha256?: string } | undefined = o.versionId || o.modelId ? { versionId: o.versionId, modelId: o.modelId } : undefined;
  if (!ids && had && !('none' in had)) ids = { versionId: had.versionId, modelId: had.modelId };
  if (!ids && o.comfyUrl) ids = await loraManagerInfo(o.comfyUrl, name, { ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) });
  const net = { key: o.key, ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) };
  // R78: no ids, or a 404 for them on both sites (a local LoRA): its Civitai page is looked for by NAME on both sites.
  const byName = async () => {
    const found = await searchLoraByName(name, { ...net, sfw: o.sfw }).catch((e: Error) => {
      if (o.signal?.aborted) throw e;
      return undefined;
    });
    return found ? buildLoraCard({ name, ...found, sfw: o.sfw, ...net }).catch(() => undefined) : undefined;
  };
  let card: LoraCard | undefined;
  if (!ids?.versionId && !ids?.modelId && !ids?.sha256) {
    card = await byName();
    if (!card) {
      // Only a sure "LoRA Manager knows this file and it has no Civitai info" is remembered; an unreachable one is not.
      if (o.comfyUrl && ids !== undefined) saveCard(ownerId, { name, none: true, why: 'no Civitai info in LoRA Manager, not found by name', at: new Date().toISOString() });
      return undefined;
    }
  } else {
    try {
      card = await buildLoraCard({ name, ...ids, sfw: o.sfw, ...net });
    } catch (e) {
      // A 404 on both sites: not on Civitai by its hash/ids — then by name; not found: remembered for a week, with the
      // reason said short. Anything else (network): tried again next time.
      if (!/HTTP 404.*HTTP 404/.test((e as Error).message)) throw e;
      card = await byName();
      if (!card) {
        saveCard(ownerId, { name, none: true, why: 'not on Civitai', at: new Date().toISOString() });
        throw new Error('not on Civitai (not found by its file hash on civitai.com or civitai.red, nor by its name)');
      }
    }
  }
  if (!card) return undefined;
  if (had && !('none' in had) && had.edited) card = { ...card, groups: had.groups, triggers: had.triggers, edited: true };
  saveCard(ownerId, card, !!o.hidden);
  return card;
}
