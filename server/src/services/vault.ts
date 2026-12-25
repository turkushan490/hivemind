// R179: the vault — passwords, SSH keys and other secrets per user, so the chat agent can log in on a site or run a
// command over SSH without the secret ever reaching the model, the chat messages, logs or exports.
//
// Storage: one row per item in vault_items. Names, sites, hosts, the user name, the public key and fingerprints are
// plain columns (shown on the page, given to the model by vault_list). The secret parts are one JSON blob encrypted with
// AES-256-GCM (crypto.ts, the data folder's secret.key) with additional data `vault:<owner>:<id>:<kind>`, and the ids are
// stored inside the blob too and checked: a blob copied to another row or user does not open.
//
// What it does NOT protect against: whoever has the whole data folder has secret.key too, and so the vault.
import { createHmac } from 'node:crypto';
import { decrypt, encrypt, newId } from '../crypto.js';
import { db } from '../db/index.js';
import { KeyError, cutKeyBlocks, generateEd25519, hasKeyBlock, normalizeKey, parsePrivateKey, publicKeyFingerprint } from './vaultKeys.js';

export type VaultKind = 'login' | 'ssh' | 'note';
export const VAULT_KINDS: VaultKind[] = ['login', 'ssh', 'note'];

/** What anyone allowed to see the list sees: never a secret. */
export interface VaultItem {
  id: string;
  kind: VaultKind;
  name: string;
  /** login: the sites it is for; ssh: the hosts; note: empty. */
  sites: string[];
  /** login: the user name; ssh: the remote user. */
  username?: string;
  port?: number;
  publicKey?: string;
  fingerprint?: string;
  /** ssh: the pinned host key per host (`ssh-ed25519 AAAA…`) and its fingerprint. */
  hostKeys?: Record<string, { key: string; fingerprint: string }>;
  hasTotp?: boolean;
  hasPassphrase?: boolean;
  /** Where it came from: typed on the page, generated, taken out of a chat message, … */
  origin?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  lastUsedChat?: string;
  /** Which provider holds it (the local vault now; Bitwarden/Vaultwarden later). */
  provider: string;
}

export interface VaultSecret {
  password?: string;
  totp?: string;
  privateKey?: string;
  passphrase?: string;
  value?: string;
}

export interface VaultInput {
  kind?: unknown;
  name?: unknown;
  sites?: unknown;
  username?: unknown;
  port?: unknown;
  password?: unknown;
  totp?: unknown;
  privateKey?: unknown;
  passphrase?: unknown;
  value?: unknown;
  origin?: unknown;
}

/**
 * A place secrets come from. Only the local vault exists now; a Bitwarden / Vaultwarden collection can be added later
 * as a second provider (read-only to start with) without changing the chat tools, the browser login or ssh_run.
 */
export interface VaultProvider {
  readonly id: string;
  readonly name: string;
  readonly readOnly: boolean;
  list(userId: string): VaultItem[];
  get(userId: string, id: string): VaultItem | undefined;
  secret(userId: string, id: string): VaultSecret;
  markUsed?(userId: string, id: string, chatId?: string): void;
}

const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });

// ---- rows ----------------------------------------------------------------------------------------------------------
interface Row {
  id: string;
  owner_id: string;
  kind: string;
  name: string;
  sites: string;
  username: string | null;
  port: number | null;
  public_key: string | null;
  fingerprint: string | null;
  host_keys: string | null;
  flags: string | null;
  origin: string | null;
  secret_enc: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  last_used_chat: string | null;
}

const aadOf = (owner: string, id: string, kind: string) => `vault:${owner}:${id}:${kind}`;

function sealSecret(owner: string, id: string, kind: VaultKind, s: VaultSecret): string {
  const clean = Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'string' && v !== '')) as VaultSecret;
  return encrypt(JSON.stringify({ v: 1, owner, id, kind, ...clean }), aadOf(owner, id, kind));
}

function openSecret(r: Row): VaultSecret {
  let o: { owner?: string; id?: string; kind?: string } & VaultSecret;
  try {
    o = JSON.parse(decrypt(r.secret_enc, aadOf(r.owner_id, r.id, r.kind)));
  } catch {
    throw fail(500, `The secret of "${r.name}" cannot be opened (it does not belong to this item, or secret.key changed)`);
  }
  if (o.owner !== r.owner_id || o.id !== r.id || o.kind !== r.kind) throw fail(500, `The secret of "${r.name}" does not belong to this item`);
  const { password, totp, privateKey, passphrase, value } = o;
  return { ...(password && { password }), ...(totp && { totp }), ...(privateKey && { privateKey }), ...(passphrase && { passphrase }), ...(value && { value }) };
}

const parseJson = <T>(s: string | null, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};

function toItem(r: Row): VaultItem {
  const flags = parseJson<{ totp?: boolean; passphrase?: boolean }>(r.flags, {});
  const hostKeys = parseJson<Record<string, string>>(r.host_keys, {});
  const hk = Object.fromEntries(
    Object.entries(hostKeys).map(([h, k]) => {
      let fp = '';
      try {
        fp = publicKeyFingerprint(k);
      } catch {
        /* a damaged pin shows without fingerprint */
      }
      return [h, { key: k, fingerprint: fp }];
    }),
  );
  return {
    id: r.id,
    kind: r.kind as VaultKind,
    name: r.name,
    sites: parseJson<string[]>(r.sites, []),
    ...(r.username && { username: r.username }),
    ...(r.port && { port: r.port }),
    ...(r.public_key && { publicKey: r.public_key }),
    ...(r.fingerprint && { fingerprint: r.fingerprint }),
    ...(Object.keys(hk).length && { hostKeys: hk }),
    ...(flags.totp && { hasTotp: true }),
    ...(flags.passphrase && { hasPassphrase: true }),
    ...(r.origin && { origin: r.origin }),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_used_at && { lastUsedAt: r.last_used_at }),
    ...(r.last_used_chat && { lastUsedChat: r.last_used_chat }),
    provider: 'local',
  };
}

const rowOf = (userId: string, id: string) => db.prepare('SELECT * FROM vault_items WHERE id = ? AND owner_id = ?').get(id, userId) as Row | undefined;

// ---- checks ---------------------------------------------------------------------------------------------------------
const text = (v: unknown, what: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw fail(400, `Give ${what}`);
    return undefined;
  }
  if (typeof v !== 'string') throw fail(400, `${what} must be text`);
  const s = v.trim();
  if (!s && required) throw fail(400, `Give ${what}`);
  if (s.length > max) throw fail(400, `${what} can be at most ${max} characters`);
  return s || undefined;
};

/** A secret is kept exactly as typed (spaces too), only checked for size. */
const secretText = (v: unknown, what: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw fail(400, `Give ${what}`);
    return undefined;
  }
  if (typeof v !== 'string') throw fail(400, `${what} must be text`);
  if (v.length > max) throw fail(400, `${what} can be at most ${max} characters`);
  return v;
};

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6 = /^\[?[0-9A-Fa-f:.]+\]?$/;

/** A host name or IP address ssh may connect to (never something that looks like an option). */
export function cleanHost(h: string): string {
  const s = h.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (!s || s.startsWith('-') || s.length > 253 || !(HOST.test(s) || (s.includes(':') && IPV6.test(s)))) throw fail(400, `"${h}" is not a host name or IP address`);
  return s;
}

/** A site as stored: `example.com`, `https://example.com:8443`, `*.example.com` or `http://192.168.1.1`. */
export function cleanSite(raw: string): string {
  const s = raw.trim();
  if (!s) throw fail(400, 'A site cannot be empty');
  const wild = s.startsWith('*.');
  const withScheme = /^[a-z]+:\/\//i.test(s) ? s : `https://${wild ? s.slice(2) : s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw fail(400, `"${raw}" is not a web address`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw fail(400, `"${raw}": only http and https sites`);
  if (u.username || u.password) throw fail(400, `"${raw}": no user name or password in the address`);
  const host = u.hostname.toLowerCase();
  const explicit = /^[a-z]+:\/\//i.test(s);
  const port = u.port ? `:${u.port}` : '';
  if (!explicit && !port) return wild ? `*.${host}` : host;
  return `${u.protocol}//${host}${port}`;
}

const list = (v: unknown, clean: (s: string) => string, max = 20): string[] => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : [];
  const out = [...new Set(arr.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(clean))];
  if (out.length > max) throw fail(400, `At most ${max}`);
  return out;
};

const B32 = /^[A-Z2-7]+=*$/;
const cleanTotp = (v: unknown) => {
  const s = secretText(v, 'the 2FA secret', 200);
  if (!s) return undefined;
  const t = s.replace(/[\s-]/g, '').toUpperCase().replace(/^OTPAUTH:.*SECRET=([A-Z2-7=]+).*$/i, '$1');
  if (!B32.test(t) || t.length < 16) throw fail(400, 'The 2FA secret must be the base32 code (letters A-Z and digits 2-7) from the site');
  return t;
};

// ---- changes --------------------------------------------------------------------------------------------------------
let version = 0;
const bump = () => {
  version++;
  redactCache.clear();
};
/** Something outside the vault changed what must be hidden: build the redaction list again. */
export const bumpRedaction = () => bump();

interface Prepared {
  kind: VaultKind;
  name: string;
  sites: string[];
  username?: string;
  port?: number;
  publicKey?: string;
  fingerprint?: string;
  flags: { totp?: boolean; passphrase?: boolean };
  secret: VaultSecret;
  origin?: string;
}

function prepare(input: VaultInput, before?: { item: VaultItem; secret: VaultSecret }): Prepared {
  const kind = (before?.item.kind ?? input.kind) as VaultKind;
  if (!VAULT_KINDS.includes(kind)) throw fail(400, 'kind must be login, ssh or note');
  const name = text(input.name, 'a name', 80, !before) ?? before!.item.name;
  const origin = text(input.origin, 'where it came from', 120) ?? before?.item.origin;
  if (kind === 'login') {
    const sites = input.sites === undefined && before ? before.item.sites : list(input.sites, cleanSite);
    if (!sites.length) throw fail(400, 'Give the site(s) this login is for (example.com)');
    const password = secretText(input.password, 'the password', 1000, !before) ?? before?.secret.password;
    if (!password) throw fail(400, 'Give the password');
    const totp = input.totp === '' || input.totp === null ? undefined : (cleanTotp(input.totp) ?? before?.secret.totp);
    const username = input.username === undefined ? before?.item.username : text(input.username, 'the user name', 200);
    return { kind, name, sites, ...(username && { username }), flags: { ...(totp && { totp: true }) }, secret: { password, ...(totp && { totp }) }, ...(origin && { origin }) };
  }
  if (kind === 'ssh') {
    const sites = input.sites === undefined && before ? before.item.sites : list(input.sites, cleanHost);
    if (!sites.length) throw fail(400, 'Give the host(s) this key is for (a name or IP address)');
    const username = input.username === undefined ? before?.item.username : text(input.username, 'the user', 64);
    if (!username || !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(username)) throw fail(400, 'Give the remote user (letters, digits, . _ -)');
    const port = input.port === undefined || input.port === '' || input.port === null ? (before?.item.port ?? 22) : Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(400, 'The port must be 1-65535');
    const keyIn = secretText(input.privateKey, 'the private key', 20_000);
    const privateKey = keyIn ? normalizeKey(keyIn) : before?.secret.privateKey;
    if (!privateKey) throw fail(400, 'Give the private key (paste it, upload it, or generate one)');
    const passphrase = input.passphrase === '' || input.passphrase === null ? (keyIn ? undefined : before?.secret.passphrase) : (secretText(input.passphrase, 'the passphrase', 1000) ?? (keyIn ? undefined : before?.secret.passphrase));
    let parsed;
    try {
      parsed = parsePrivateKey(privateKey, passphrase);
    } catch (e) {
      if (e instanceof KeyError) throw fail(400, e.message);
      throw e;
    }
    if (parsed.encrypted && !passphrase) throw fail(400, 'This key is protected with a passphrase: give the passphrase too');
    return {
      kind,
      name,
      sites,
      username,
      port,
      publicKey: parsed.publicKey,
      fingerprint: parsed.fingerprint,
      flags: { ...(passphrase && { passphrase: true }) },
      secret: { privateKey, ...(passphrase && { passphrase }) },
      ...(origin && { origin }),
    };
  }
  const value = secretText(input.value, 'the secret', 20_000, !before) ?? before?.secret.value;
  if (!value) throw fail(400, 'Give the secret');
  const sites = input.sites === undefined && before ? before.item.sites : list(input.sites, (s) => s.trim().slice(0, 200));
  return { kind, name, sites, flags: {}, secret: { value }, ...(origin && { origin }) };
}

export function addItem(userId: string, input: VaultInput): VaultItem {
  const p = prepare(input);
  const id = newId();
  if ((db.prepare('SELECT COUNT(*) AS n FROM vault_items WHERE owner_id = ?').get(userId) as { n: number }).n >= 2000) throw fail(400, 'The vault is full (2000 items)');
  db.prepare(
    `INSERT INTO vault_items (id, owner_id, kind, name, sites, username, port, public_key, fingerprint, flags, origin, secret_enc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, userId, p.kind, p.name, JSON.stringify(p.sites), p.username ?? null, p.port ?? null, p.publicKey ?? null, p.fingerprint ?? null, JSON.stringify(p.flags), p.origin ?? null, sealSecret(userId, id, p.kind, p.secret));
  bump();
  return toItem(rowOf(userId, id)!);
}

export function updateItem(userId: string, id: string, input: VaultInput): VaultItem {
  const r = rowOf(userId, id);
  if (!r) throw fail(404, 'Not in your vault');
  const item = toItem(r);
  const p = prepare(input, { item, secret: openSecret(r) });
  // A new key for an ssh item: the pinned host keys stay (they belong to the hosts, not to the key).
  db.prepare(
    `UPDATE vault_items SET name = ?, sites = ?, username = ?, port = ?, public_key = ?, fingerprint = ?, flags = ?, origin = ?, secret_enc = ?, updated_at = datetime('now')
     WHERE id = ? AND owner_id = ?`,
  ).run(p.name, JSON.stringify(p.sites), p.username ?? null, p.port ?? null, p.publicKey ?? null, p.fingerprint ?? null, JSON.stringify(p.flags), p.origin ?? null, sealSecret(userId, id, p.kind, p.secret), id, userId);
  bump();
  return toItem(rowOf(userId, id)!);
}

export function deleteItem(userId: string, id: string): boolean {
  const n = Number(db.prepare('DELETE FROM vault_items WHERE id = ? AND owner_id = ?').run(id, userId).changes);
  db.prepare('DELETE FROM vault_grants WHERE item_id = ? AND owner_id = ?').run(id, userId);
  for (const k of [...onceGrants.keys()]) if (k.includes(`:${id}:`)) onceGrants.delete(k);
  bump();
  return n > 0;
}

export function listItems(userId: string, q?: string): VaultItem[] {
  const rows = db.prepare('SELECT * FROM vault_items WHERE owner_id = ? ORDER BY kind, name COLLATE NOCASE').all(userId) as unknown as Row[];
  const items = rows.map(toItem);
  const needle = (q ?? '').trim().toLowerCase();
  if (!needle) return items;
  return items.filter((i) => [i.name, i.username ?? '', ...i.sites, i.fingerprint ?? ''].some((s) => s.toLowerCase().includes(needle)));
}

export function getItem(userId: string, id: string): VaultItem | undefined {
  const r = rowOf(userId, id);
  return r && toItem(r);
}

/** The secret parts. Only for code that uses them (login, ssh) and for "show"/"copy" after the password was asked again. */
export function revealSecret(userId: string, id: string): VaultSecret {
  const r = rowOf(userId, id);
  if (!r) throw fail(404, 'Not in your vault');
  return openSecret(r);
}

/** An item by id, or by its name (case does not matter), optionally of one kind. */
export function findItem(userId: string, ref: string, kind?: VaultKind): VaultItem | undefined {
  const s = ref.trim();
  if (!s) return undefined;
  const byId = getItem(userId, s);
  if (byId && (!kind || byId.kind === kind)) return byId;
  const all = listItems(userId).filter((i) => !kind || i.kind === kind);
  return all.find((i) => i.name.toLowerCase() === s.toLowerCase()) ?? (all.filter((i) => i.name.toLowerCase().includes(s.toLowerCase())).length === 1 ? all.find((i) => i.name.toLowerCase().includes(s.toLowerCase())) : undefined);
}

export function markUsed(userId: string, id: string, chatId?: string): void {
  db.prepare("UPDATE vault_items SET last_used_at = datetime('now'), last_used_chat = ? WHERE id = ? AND owner_id = ?").run(chatId ?? null, id, userId);
}

/** Pins the host key an ssh host showed (after the owner confirmed its fingerprint). */
export function pinHostKey(userId: string, id: string, host: string, keyLine: string): VaultItem {
  const r = rowOf(userId, id);
  if (!r || r.kind !== 'ssh') throw fail(404, 'No such SSH item in your vault');
  const h = cleanHost(host);
  const parts = keyLine.trim().split(/\s+/);
  const i = parts.findIndex((p) => /^(ssh-|ecdsa-|sk-)/.test(p));
  if (i < 0) throw fail(400, 'That is not a host key');
  const key = `${parts[i]} ${parts[i + 1]}`;
  publicKeyFingerprint(key);
  const keys = parseJson<Record<string, string>>(r.host_keys, {});
  keys[h] = key;
  db.prepare("UPDATE vault_items SET host_keys = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?").run(JSON.stringify(keys), id, userId);
  return toItem(rowOf(userId, id)!);
}

export function forgetHostKey(userId: string, id: string, host: string): VaultItem {
  const r = rowOf(userId, id);
  if (!r || r.kind !== 'ssh') throw fail(404, 'No such SSH item in your vault');
  const keys = parseJson<Record<string, string>>(r.host_keys, {});
  delete keys[host.trim().toLowerCase()];
  db.prepare("UPDATE vault_items SET host_keys = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?").run(JSON.stringify(keys), id, userId);
  return toItem(rowOf(userId, id)!);
}

/** A new ed25519 key as an ssh item. Only the public key is shown. */
export function generateSshItem(userId: string, input: VaultInput): VaultItem {
  const name = text(input.name, 'a name', 80, true)!;
  const key = generateEd25519(`hivemind ${name}`);
  return addItem(userId, { ...input, kind: 'ssh', privateKey: key.privateKey, passphrase: undefined, origin: 'generated in HiveMind' });
}

// ---- the local provider ---------------------------------------------------------------------------------------------
export const localVault: VaultProvider = {
  id: 'local',
  name: 'HiveMind vault',
  readOnly: false,
  list: (userId) => listItems(userId),
  get: (userId, id) => getItem(userId, id),
  secret: (userId, id) => revealSecret(userId, id),
  markUsed: (userId, id, chatId) => markUsed(userId, id, chatId),
};

/** The providers secrets come from. Bitwarden / Vaultwarden would be added here later (not built yet). */
export const vaultProviders: VaultProvider[] = [localVault];

// ---- who may use it -------------------------------------------------------------------------------------------------
export interface VaultCaller {
  user?: { id: string; role?: string; tokenId?: string; scope?: unknown };
  /** A guest on a shared chat link. */
  share?: boolean;
  /** A parallel job of a turn, a scheduled run, a background job, HiveBot, the nightly agent test: never. */
  background?: boolean;
}

/**
 * Only the owner himself, on the screen (a session login, not an API token, not a viewer), in his own chat. Never
 * shared links, guests, API tokens (also HiveBot and apps), scheduled runs, background jobs, or the nightly agent test.
 */
export const mayUseVault = (c: VaultCaller): boolean => !!c.user && !c.user.tokenId && !c.user.scope && c.user.role !== 'viewer' && !c.share && !c.background;

/** The chats whose running turn the owner started on the screen: only those can use the vault. */
const openTurns = new Map<string, { userId: string; n: number }>();

/** Called when a turn starts; the returned function when it ends. Refused callers get a no-op. */
export function openVaultTurn(chatId: string, caller: VaultCaller): () => void {
  if (!mayUseVault(caller)) return () => {};
  const userId = caller.user!.id;
  const t = openTurns.get(chatId);
  if (t && t.userId === userId) t.n++;
  else openTurns.set(chatId, { userId, n: 1 });
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const now = openTurns.get(chatId);
    if (!now || now.userId !== userId) return;
    if (--now.n <= 0) openTurns.delete(chatId);
  };
}

/** Is a turn of this owner running in this chat, started by him on the screen? */
export const vaultTurnOpen = (chatId: string, userId: string): boolean => openTurns.get(chatId)?.userId === userId;

// ---- consent per item ---------------------------------------------------------------------------------------------
export type GrantScope = 'once' | 'chat' | 'site';
export interface Grant {
  id: string;
  itemId: string;
  scope: 'chat' | 'site';
  chatId?: string;
  site?: string;
  createdAt: string;
}

/** "Once" answers: used by the next use of that item in that chat (and gone after 30 minutes). */
const onceGrants = new Map<string, number>();
const onceKey = (userId: string, itemId: string, chatId: string, site: string) => `${userId}:${itemId}:${chatId}:${site.toLowerCase()}`;

export function addGrant(userId: string, itemId: string, scope: GrantScope, o: { chatId: string; site: string }): void {
  if (!getItem(userId, itemId)) throw fail(404, 'Not in your vault');
  if (scope === 'once') {
    onceGrants.set(onceKey(userId, itemId, o.chatId, o.site), Date.now() + 30 * 60_000);
    return;
  }
  const exists = db
    .prepare('SELECT id FROM vault_grants WHERE owner_id = ? AND item_id = ? AND scope = ? AND IFNULL(chat_id, \'\') = ? AND IFNULL(site, \'\') = ?')
    .get(userId, itemId, scope, scope === 'chat' ? o.chatId : '', scope === 'site' ? o.site.toLowerCase() : '');
  if (exists) return;
  db.prepare('INSERT INTO vault_grants (id, owner_id, item_id, scope, chat_id, site) VALUES (?, ?, ?, ?, ?, ?)').run(newId(), userId, itemId, scope, scope === 'chat' ? o.chatId : null, scope === 'site' ? o.site.toLowerCase() : null);
}

export function listGrants(userId: string, itemId?: string): Grant[] {
  const rows = (itemId ? db.prepare('SELECT * FROM vault_grants WHERE owner_id = ? AND item_id = ? ORDER BY created_at').all(userId, itemId) : db.prepare('SELECT * FROM vault_grants WHERE owner_id = ? ORDER BY created_at').all(userId)) as unknown as {
    id: string;
    item_id: string;
    scope: 'chat' | 'site';
    chat_id: string | null;
    site: string | null;
    created_at: string;
  }[];
  return rows.map((r) => ({ id: r.id, itemId: r.item_id, scope: r.scope, ...(r.chat_id && { chatId: r.chat_id }), ...(r.site && { site: r.site }), createdAt: r.created_at }));
}

export function removeGrant(userId: string, grantId: string): boolean {
  return Number(db.prepare('DELETE FROM vault_grants WHERE id = ? AND owner_id = ?').run(grantId, userId).changes) > 0;
}

/**
 * May this item be used in this chat for this site/host now? 'once' (a once-answer, used up by this call), 'chat',
 * 'site' (always for this site), or undefined (ask first).
 */
export function grantFor(userId: string, itemId: string, chatId: string, site: string, consume = true): GrantScope | undefined {
  const k = onceKey(userId, itemId, chatId, site);
  const until = onceGrants.get(k);
  if (until && until > Date.now()) {
    if (consume) onceGrants.delete(k);
    return 'once';
  }
  if (until) onceGrants.delete(k);
  const grants = listGrants(userId, itemId);
  if (grants.some((g) => g.scope === 'site' && g.site === site.toLowerCase())) return 'site';
  if (grants.some((g) => g.scope === 'chat' && g.chatId === chatId)) return 'chat';
  return undefined;
}

// ---- secrets given in a card for one use ----------------------------------------------------------------------------
interface OnceSecret {
  kind: VaultKind;
  /** login: the site (origin or host); ssh: the host. */
  target: string;
  username?: string;
  port?: number;
  secret: VaultSecret;
  until: number;
}
const onceSecrets = new Map<string, OnceSecret[]>();
const onceSecretKey = (userId: string, chatId: string) => `${userId}:${chatId}`;

/** "Use once" in an ask_secret card: kept in memory only (15 minutes), never stored, used by the next use. */
export function giveOnceSecret(userId: string, chatId: string, s: Omit<OnceSecret, 'until'>): void {
  const k = onceSecretKey(userId, chatId);
  const list = (onceSecrets.get(k) ?? []).filter((x) => x.until > Date.now() && !(x.kind === s.kind && x.target === s.target));
  list.push({ ...s, until: Date.now() + 15 * 60_000 });
  onceSecrets.set(k, list);
  bump();
}

/** Takes the once-secret for this kind and target (the target must fit: `fits(target)`), if any. */
export function takeOnceSecret(userId: string, chatId: string, kind: VaultKind, fits: (target: string) => boolean): Omit<OnceSecret, 'until'> | undefined {
  const k = onceSecretKey(userId, chatId);
  const list = (onceSecrets.get(k) ?? []).filter((x) => x.until > Date.now());
  const i = list.findIndex((x) => x.kind === kind && fits(x.target));
  if (i < 0) {
    onceSecrets.set(k, list);
    return undefined;
  }
  const [got] = list.splice(i, 1);
  onceSecrets.set(k, list);
  return got;
}

// ---- sites --------------------------------------------------------------------------------------------------------
const defaultPort = (protocol: string) => (protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '');

/**
 * Does a page's real origin fit a login's site? The host must be the site's host or a subdomain of it
 * (`accounts.example.com` fits `example.com`; `example.com.evil.org` and `badexample.com` do not); https only, unless
 * the site was saved with `http://` itself; the port must be the site's (the default one when the site names none).
 */
export function originFits(site: string, origin: string): boolean {
  let s: URL;
  let o: URL;
  try {
    const stored = cleanSite(site);
    const wild = stored.startsWith('*.');
    s = new URL(/^[a-z]+:\/\//.test(stored) ? stored : `https://${wild ? stored.slice(2) : stored}`);
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.username || o.password) return false;
  if (o.protocol !== s.protocol) return false;
  if ((o.port || defaultPort(o.protocol)) !== (s.port || defaultPort(s.protocol))) return false;
  const host = o.hostname.toLowerCase().replace(/\.$/, '');
  const want = s.hostname.toLowerCase();
  if (host === want) return true;
  // An IP address never has subdomains.
  if (/^[\d.]+$/.test(want) || want.includes(':') || want.startsWith('[')) return false;
  return host.endsWith(`.${want}`);
}

// ---- TOTP (RFC 6238) ----------------------------------------------------------------------------------------------
function base32(s: string): Buffer {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, '')) {
    val = (val << 5) | abc.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The current 6-digit code of a TOTP secret (SHA-1, 30 seconds). */
export function totpCode(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

// ---- keeping secrets out of text --------------------------------------------------------------------------------------
const redactCache = new Map<string, { version: number; pairs: [string, string][] }>();

function variants(v: string): string[] {
  const out = new Set<string>([v]);
  const b = Buffer.from(v, 'utf8');
  out.add(b.toString('base64'));
  out.add(b.toString('base64').replace(/=+$/, ''));
  out.add(b.toString('base64url'));
  out.add(encodeURIComponent(v));
  out.add(encodeURIComponent(v).replace(/%20/g, '+'));
  try {
    out.add(encodeURI(v));
  } catch {
    /* lone surrogates */
  }
  out.add(JSON.stringify(v).slice(1, -1));
  return [...out].filter((x) => x.length >= 4);
}

function redactPairs(userId: string): [string, string][] {
  const c = redactCache.get(userId);
  if (c && c.version === version) return c.pairs;
  const pairs: [string, string][] = [];
  const rows = db.prepare('SELECT * FROM vault_items WHERE owner_id = ?').all(userId) as unknown as Row[];
  for (const r of rows) {
    let s: VaultSecret;
    try {
      s = openSecret(r);
    } catch {
      continue;
    }
    const label = `[secret: ${r.name}]`;
    const values = [s.password, s.totp, s.value, s.passphrase].filter((x): x is string => !!x && x.length >= 4);
    if (s.privateKey) {
      values.push(s.privateKey, s.privateKey.trim());
      // Each line of the key's body too (a tool that prints part of the file).
      for (const line of s.privateKey.split('\n')) if (line.length >= 16 && !line.startsWith('-----')) values.push(line.trim());
    }
    for (const v of values) for (const x of variants(v)) pairs.push([x, label]);
  }
  for (const list of onceSecrets.values())
    for (const o of list) for (const v of [o.secret.password, o.secret.value, o.secret.passphrase, o.secret.totp, o.secret.privateKey].filter((x): x is string => !!x && x.length >= 4)) for (const x of variants(v)) pairs.push([x, '[secret given once]']);
  pairs.sort((a, b) => b[0].length - a[0].length);
  redactCache.set(userId, { version, pairs });
  return pairs;
}

/**
 * Replaces every known vault value of this user in a text (as typed, base64, base64url, URL-encoded, JSON-escaped)
 * with `[secret: <name>]`, and any private key block with `[private key hidden]`. Used on tool output before the
 * model, the chat events or the logs get it.
 */
export function redactSecrets(text: string, userId: string | undefined): string {
  if (!text) return text;
  let out = hasKeyBlock(text) ? cutKeyBlocks(text, () => '[private key hidden]').text : text;
  if (!userId) return out;
  for (const [v, label] of redactPairs(userId)) if (out.includes(v)) out = out.split(v).join(label);
  return out;
}

// ---- private keys pasted into a chat ----------------------------------------------------------------------------------
/**
 * Takes every private key block out of a text before it is stored or sent to a model. With `save`, each key goes into
 * the owner's vault as a new ssh item (the same key again finds the item it already has) and the text says
 * `[SSH key: <name>, in the vault]`; without (a guest), it says `[private key removed]`.
 */
export function takeKeysOut(text: string, o: { ownerId?: string; save: boolean; from?: string }): { text: string; items: VaultItem[] } {
  if (!hasKeyBlock(text)) return { text, items: [] };
  const items: VaultItem[] = [];
  const out = cutKeyBlocks(text, (block) => {
    if (!o.save || !o.ownerId) return '[private key removed]';
    try {
      const item = storePastedKey(o.ownerId, block, o.from);
      items.push(item);
      return `[SSH key: ${item.name}, in the vault]`;
    } catch {
      // Damaged or passphrase-protected PEM that cannot be checked here: still never stored in the message.
      return '[private key removed: it could not be read; add it on the Vault page]';
    }
  });
  return { text: out.text, items };
}

/**
 * The same for every text inside a JSON value (the messages of a /v1 call): changed in place. Returns how many keys
 * were found. The same key sent again with each request finds the item it is already in.
 */
export function takeKeysOutDeep(value: unknown, o: { ownerId?: string; save: boolean; from?: string }, depth = 0): number {
  if (depth > 8 || !value || typeof value !== 'object') return 0;
  let n = 0;
  const obj = value as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string') {
      if (!hasKeyBlock(v)) continue;
      const r = takeKeysOut(v, o);
      obj[k] = r.text;
      n++;
    } else if (v && typeof v === 'object') n += takeKeysOutDeep(v, o, depth + 1);
  }
  return n;
}

/** One pasted key into the vault (or the item it is already in). Hosts and user are filled in later on the page. */
export function storePastedKey(ownerId: string, block: string, from?: string): VaultItem {
  const key = normalizeKey(block);
  const parsed = parsePrivateKey(key);
  const have = listItems(ownerId).find((i) => i.kind === 'ssh' && i.fingerprint === parsed.fingerprint);
  if (have) return have;
  const n = listItems(ownerId).filter((i) => i.kind === 'ssh' && /^SSH key \d+$/.test(i.name)).length + 1;
  const name = parsed.comment && /^[\w.@ -]{1,60}$/.test(parsed.comment) ? parsed.comment : `SSH key ${n}`;
  const id = newId();
  db.prepare(
    `INSERT INTO vault_items (id, owner_id, kind, name, sites, username, port, public_key, fingerprint, flags, origin, secret_enc)
     VALUES (?, ?, 'ssh', ?, '[]', NULL, 22, ?, ?, '{}', ?, ?)`,
  ).run(id, ownerId, name, parsed.publicKey, parsed.fingerprint, (from ?? 'taken out of a chat message').slice(0, 120), sealSecret(ownerId, id, 'ssh', { privateKey: key }));
  bump();
  return toItem(rowOf(ownerId, id)!);
}

// ---- browser sessions ("stay logged in", r175) ---------------------------------------------------------------------------
const originKey = (origin: string) => {
  const u = new URL(origin);
  return `${u.protocol}//${u.host}`.toLowerCase();
};

/** Keeps a logged-in browser session (cookies, storage) for an origin, encrypted. Only when the owner ticked "stay logged in". */
export function saveSession(userId: string, origin: string, data: string): void {
  if (data.length > 2_000_000) throw fail(400, 'That session is too big to keep');
  const o = originKey(origin);
  db.prepare(
    `INSERT INTO vault_sessions (owner_id, origin, data_enc) VALUES (?, ?, ?)
     ON CONFLICT(owner_id, origin) DO UPDATE SET data_enc = excluded.data_enc, updated_at = datetime('now')`,
  ).run(userId, o, encrypt(data, `vault-session:${userId}:${o}`));
}

export function loadSession(userId: string, origin: string): string | undefined {
  const o = originKey(origin);
  const r = db.prepare('SELECT data_enc FROM vault_sessions WHERE owner_id = ? AND origin = ?').get(userId, o) as { data_enc: string } | undefined;
  if (!r) return undefined;
  try {
    return decrypt(r.data_enc, `vault-session:${userId}:${o}`);
  } catch {
    return undefined;
  }
}

export function listSessions(userId: string): { origin: string; updatedAt: string }[] {
  return (db.prepare('SELECT origin, updated_at FROM vault_sessions WHERE owner_id = ? ORDER BY origin').all(userId) as { origin: string; updated_at: string }[]).map((r) => ({ origin: r.origin, updatedAt: r.updated_at }));
}

export function deleteSession(userId: string, origin: string): boolean {
  return Number(db.prepare('DELETE FROM vault_sessions WHERE owner_id = ? AND origin = ?').run(userId, origin.toLowerCase()).changes) > 0;
}
