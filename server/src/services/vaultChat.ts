// R179: the vault in a chat turn. When a turn starts the chat is opened for the vault only if the owner himself started
// it on his screen (openVaultTurn). When it ends: the cards queued during the turn (the browser asked for a login), and
// for a password typed in a normal message a warning when a cloud model got it plus a "Move to the vault" card, which
// also masks it in the stored chat (text, events, meta, summaries) and in the chat memory.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatEvent } from '@hivemind/shared';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { makeCard, takeQueuedCards } from './vaultCards.js';
import { bumpRedaction, mayUseVault, type VaultCaller } from './vault.js';

const LABEL_PW = /(?:^|[^\p{L}])(?:password|passwort|passphrase|wachtwoord|pass|pwd|pw|ww)\s*(?:is|=|:|→|->)?\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s,]+))/giu;
const WORDS = /^(is|in|the|my|for|and|of|to|op|van|de|het|mijn|en|staat|field|manager|reset|word|forgotten|vergeten|wijzigen|change|please|aub|\?)$/i;
const LABEL_USER = /(?:^|[^\p{L}])(?:user ?name|user|login|e-?mail(?: address)?|account|gebruikersnaam|gebruiker|inlognaam)\s*(?:is|=|:|→|->)\s*([^\s,]+)/iu;
const EMAIL = /[^\s"'<>(),;:]+@[^\s"'<>(),;:]+\.[a-z]{2,}/i;
const SITE = /\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?\b/i;

export interface TypedPassword {
  password: string;
  username?: string;
  site?: string;
}

/** Passwords the owner typed with a label ("password: x", "wachtwoord is x"): only what is clearly there. */
export function typedPasswords(text: string): TypedPassword[] {
  const out: TypedPassword[] = [];
  for (const m of text.matchAll(LABEL_PW)) {
    const quoted = m[1] ?? m[2] ?? m[3];
    const pw = (quoted ?? m[4] ?? '').trim();
    if (!pw || pw.length < 4 || pw.length > 200) continue;
    if (!quoted && (WORDS.test(pw) || /^[?.,!:;]+$/.test(pw) || pw.startsWith('[secret'))) continue;
    if (out.some((x) => x.password === pw)) continue;
    const user = EMAIL.exec(text)?.[0] ?? LABEL_USER.exec(text)?.[1];
    const site = text.replace(EMAIL, ' ').match(SITE)?.[1]?.toLowerCase();
    out.push({ password: pw, ...(user && user !== pw && { username: user }), ...(site && { site }) });
  }
  return out;
}

/** The provider of a model id (`<provider>/<model>`) when it is not a local one: then a typed password went there. */
export function cloudProvider(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined;
  const pid = modelId.split('/')[0];
  const r = db.prepare('SELECT name, local FROM providers WHERE id = ?').get(pid) as { name: string; local: number } | undefined;
  return r && !r.local ? r.name : undefined;
}

/**
 * The vault's events at the end of a turn: queued cards; for a typed password a cloud warning and a "Move to the vault"
 * card. Nothing for callers that may not use the vault.
 */
export function vaultAfterTurn(o: { caller: VaultCaller; chatId: string; userId: string; message: { id: string; text: string }; model?: string }): ChatEvent[] {
  const queued = takeQueuedCards(o.chatId);
  if (!mayUseVault(o.caller)) return [];
  const events: ChatEvent[] = queued.map((card) => ({ type: 'vault', card }));
  const typed = typedPasswords(o.message.text ?? '');
  if (typed.length) {
    const cloud = cloudProvider(o.model);
    if (cloud) events.push({ type: 'watch', level: 'warn', note: `Your message had a password in it, and it went to ${cloud} (a cloud model). Move it to the vault below; change the password if that worries you.` });
    typed.slice(0, 3).forEach((t, i) => {
      const card = makeCard(
        o.userId,
        o.chatId,
        { kind: 'move_password', text: `Move the password you typed${t.site ? ` for ${t.site}` : ''} into the vault? It is then masked in this chat and its memory.`, ...(t.site && { site: t.site }), ...(t.username && { username: t.username }) },
        { messageId: o.message.id, index: i },
      );
      events.push({ type: 'vault', card });
    });
  }
  return events;
}

const jsonForm = (v: string) => JSON.stringify(v).slice(1, -1);
const swap = (s: string, value: string, label: string) => {
  let out = s.split(value).join(label);
  const j = jsonForm(value);
  if (j !== value) out = out.split(j).join(jsonForm(label));
  return out;
};

/**
 * Masks a value everywhere a chat kept it: every message of the chat (text, meta, events, summaries), the owner's chat
 * memory files (both spaces) and his memory rows. Returns how many places changed.
 */
export function maskEverywhere(userId: string, chatId: string, value: string, label: string): number {
  if (value.length < 4) return 0;
  let n = 0;
  const rows = db.prepare('SELECT seq, text, meta, events FROM chat_messages WHERE chat_id = ? AND chat_id IN (SELECT id FROM chats WHERE owner_id = ?)').all(chatId, userId) as { seq: number; text: string; meta: string | null; events: string | null }[];
  const upd = db.prepare('UPDATE chat_messages SET text = ?, meta = ?, events = ? WHERE seq = ?');
  for (const r of rows) {
    const has = [r.text, r.meta ?? '', r.events ?? ''].some((s) => s.includes(value) || s.includes(jsonForm(value)));
    if (!has) continue;
    upd.run(swap(r.text, value, label), r.meta && swap(r.meta, value, label), r.events && swap(r.events, value, label), r.seq);
    n++;
  }
  n += Number(db.prepare('UPDATE memory SET text = REPLACE(text, ?, ?) WHERE owner_id = ? AND INSTR(text, ?) > 0').run(value, label, userId, value).changes);
  for (const dir of [join(config.dataDir, 'chat-memory', userId), join(config.dataDir, 'chat-memory-unlocked', userId)]) {
    if (!/^[\w-]+$/.test(userId) || !existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      try {
        if (!statSync(p).isFile() || !f.endsWith('.md')) continue;
        const t = readFileSync(p, 'utf8');
        if (!t.includes(value)) continue;
        writeFileSync(p, t.split(value).join(label));
        n++;
      } catch {
        /* a file that cannot be read stays */
      }
    }
  }
  bumpRedaction();
  return n;
}
