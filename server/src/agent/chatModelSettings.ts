// Settings → Chat: which model the chat agent picks per difficulty level, for locked and unlocked chats.
// Stored one JSON row per owner (chat_model_settings), merged over sane defaults on read so a new field never
// breaks an old row. The chat agent reads this to choose a model by level; the Settings page writes it.
import type { ChatLevel, ChatModelSettings } from '@hivemind/shared';
import { db } from '../db/index.js';

const LEVELS: ChatLevel[] = ['easy', 'normal', 'hard'];

/**
 * Sane defaults: a well-formed object with every level/set present. The model ids are empty ("fall back to a
 * sensible model") so a fresh install is valid before the owner has pointed each level at a model; the chat
 * agent's provider layer resolves an empty id to an available model.
 */
export const DEFAULT_CHAT_MODEL_SETTINGS: ChatModelSettings = {
  locked: { easy: '', normal: '', hard: '' },
  unlocked: { easy: '', normal: '', hard: '' },
  pictureReader: { locked: '', unlocked: '' },
};

const str = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 300) : '');

/** Any partial shape merged over the defaults into a complete, valid ChatModelSettings. */
export function normalizeChatModelSettings(raw: unknown, base: ChatModelSettings = DEFAULT_CHAT_MODEL_SETTINGS): ChatModelSettings {
  const o = (raw ?? {}) as Partial<ChatModelSettings>;
  const set = (from: Record<ChatLevel, string> | undefined, fallback: Record<ChatLevel, string>): Record<ChatLevel, string> =>
    Object.fromEntries(LEVELS.map((l) => [l, str(from?.[l]) || fallback[l]])) as Record<ChatLevel, string>;
  return {
    locked: set(o.locked, base.locked),
    unlocked: set(o.unlocked, base.unlocked),
    pictureReader: {
      locked: str(o.pictureReader?.locked) || base.pictureReader.locked,
      unlocked: str(o.pictureReader?.unlocked) || base.pictureReader.unlocked,
    },
  };
}

export function getChatModelSettings(ownerId: string): ChatModelSettings {
  const row = db.prepare('SELECT settings FROM chat_model_settings WHERE owner_id = ?').get(ownerId) as { settings: string } | undefined;
  if (!row) return structuredClone(DEFAULT_CHAT_MODEL_SETTINGS);
  try {
    return normalizeChatModelSettings(JSON.parse(row.settings));
  } catch {
    return structuredClone(DEFAULT_CHAT_MODEL_SETTINGS);
  }
}

/** Merges the given partial over the owner's current settings, stores it, and returns the stored result. */
export function setChatModelSettings(ownerId: string, partial: unknown): ChatModelSettings {
  const merged = normalizeChatModelSettings(partial, getChatModelSettings(ownerId));
  db.prepare(
    `INSERT INTO chat_model_settings (owner_id, settings, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(owner_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`,
  ).run(ownerId, JSON.stringify(merged));
  return merged;
}

/** The model id this chat should use at a level: the per-lock set from the owner's settings (may be ""). */
export function modelForLevel(settings: ChatModelSettings, lock: 'locked' | 'unlocked', level: ChatLevel): string {
  return settings[lock][level];
}
