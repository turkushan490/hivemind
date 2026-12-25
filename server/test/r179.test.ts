// R179: the vault — encryption at rest, swapped rows, who may use it, private keys taken out of every way in,
// redaction, site matching, ssh with a fake ssh binary, cards, and secrets never in chat events.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let vault: typeof import('../src/services/vault.js');
let keys: typeof import('../src/services/vaultKeys.js');
let store: typeof import('../src/services/chatStore.js');

const screen = { cookies: { hm_session: 'screen-u1' } };
const FAKE_SSH = join(__dirname, 'fake-ssh.mjs');

beforeAll(async () => {
  ({ app, db } = await testApp('r179', [
    ['u1', 'admin'],
    ['u2', 'user'],
    ['v1', 'viewer'],
  ]));
  vault = await import('../src/services/vault.js');
  keys = await import('../src/services/vaultKeys.js');
  store = await import('../src/services/chatStore.js');
  const { sha256, hashPassword } = await import('../src/crypto.js');
  db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPassword('right-pw'), 'u1');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256('screen-u1'), 'u1', Date.now() + 3_600_000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256('screen-v1'), 'v1', Date.now() + 3_600_000);
});
afterAll(() => app.close());

const PW = 'Tr0ub4dor&3-horse';
const rsaPem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;

describe('storage', () => {
  it('keeps secrets encrypted at rest: no column holds the password, the key or the 2FA secret', () => {
    const ed = keys.generateEd25519('t');
    const login = vault.addItem('u1', { kind: 'login', name: 'Shop', sites: ['shop.example.com'], username: 'anna', password: PW, totp: 'JBSWY3DPEHPK3PXP' });
    const ssh = vault.addItem('u1', { kind: 'ssh', name: 'NAS', sites: ['nas.local'], username: 'root', privateKey: ed.privateKey });
    const raw = JSON.stringify(db.prepare('SELECT * FROM vault_items WHERE owner_id = ?').all('u1'));
    expect(raw).not.toContain(PW);
    expect(raw).not.toContain('JBSWY3DPEHPK3PXP');
    expect(raw).not.toContain('PRIVATE KEY');
    expect(raw).toContain('shop.example.com'); // names and sites are visible
    expect(vault.revealSecret('u1', login.id)).toMatchObject({ password: PW, totp: 'JBSWY3DPEHPK3PXP' });
    expect(ssh.fingerprint).toBe(ed.fingerprint);
    expect(ssh.publicKey).toMatch(/^ssh-ed25519 /);
    expect(JSON.stringify(vault.listItems('u1'))).not.toContain(PW);
  });

  it('a secret copied to another row or another user does not open', () => {
    const a = vault.addItem('u1', { kind: 'note', name: 'A', value: 'secret-of-a-123' });
    const b = vault.addItem('u1', { kind: 'note', name: 'B', value: 'secret-of-b-456' });
    const c = vault.addItem('u2', { kind: 'note', name: 'C', value: 'secret-of-c-789' });
    const encA = (db.prepare('SELECT secret_enc FROM vault_items WHERE id = ?').get(a.id) as { secret_enc: string }).secret_enc;
    db.prepare('UPDATE vault_items SET secret_enc = ? WHERE id = ?').run(encA, b.id);
    db.prepare('UPDATE vault_items SET secret_enc = ? WHERE id = ?').run(encA, c.id);
    expect(() => vault.revealSecret('u1', b.id)).toThrow(/does not belong|cannot be opened/);
    expect(() => vault.revealSecret('u2', c.id)).toThrow(/does not belong|cannot be opened/);
    // Moving the whole row to another owner does not help either.
    db.prepare('UPDATE vault_items SET owner_id = ? WHERE id = ?').run('u2', a.id);
    expect(() => vault.revealSecret('u2', a.id)).toThrow();
    expect(() => vault.revealSecret('u1', a.id)).toThrow(/Not in your vault/);
  });

  it('checks keys: OpenSSH, PEM (RSA, ECDSA), encrypted PEM needs its passphrase', () => {
    expect(keys.parsePrivateKey(rsaPem())).toMatchObject({ type: 'ssh-rsa', format: 'pem', bits: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' }) as string;
    expect(keys.parsePrivateKey(ec).type).toBe('ecdsa-sha2-nistp256');
    const enc = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pp' }) as string;
    expect(() => keys.parsePrivateKey(enc)).toThrow(/passphrase/);
    expect(keys.parsePrivateKey(enc, 'pp').type).toBe('ssh-ed25519');
    expect(keys.keyForSsh(enc, 'pp')).toMatch(/BEGIN OPENSSH PRIVATE KEY/);
    expect(() => keys.parsePrivateKey('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----')).toThrow();
  });
});

describe('sites', () => {
  it('matches only the site, its subdomains, https and the right port', () => {
    const f = vault.originFits;
    expect(f('example.com', 'https://example.com')).toBe(true);
    expect(f('example.com', 'https://login.example.com')).toBe(true);
    expect(f('example.com', 'https://example.com.evil.org')).toBe(false);
    expect(f('example.com', 'https://badexample.com')).toBe(false);
    expect(f('example.com', 'http://example.com')).toBe(false);
    expect(f('example.com', 'https://example.com:8443')).toBe(false);
    expect(f('https://example.com:8443', 'https://example.com:8443')).toBe(true);
    expect(f('https://example.com:8443', 'https://example.com')).toBe(false);
    expect(f('login.example.com', 'https://example.com')).toBe(false);
    expect(f('http://192.168.1.1', 'http://192.168.1.1')).toBe(true);
    expect(f('http://192.168.1.1', 'http://10.192.168.1.1')).toBe(false);
    expect(f('example.com', 'https://user:pw@example.com')).toBe(false);
  });
});

describe('redaction', () => {
  it('hides vault values as typed, base64, URL-encoded and JSON-escaped, and any private key', () => {
    const pw = 'p@ss word/+=Ünï';
    vault.addItem('u1', { kind: 'login', name: 'Bank-ish', sites: ['bank.example.org'], password: pw });
    const out = vault.redactSecrets(`a ${pw} b ${Buffer.from(pw).toString('base64')} c ${encodeURIComponent(pw)} d ${JSON.stringify(pw)} e`, 'u1');
    expect(out).not.toContain(pw);
    expect(out).not.toContain(Buffer.from(pw).toString('base64'));
    expect(out).not.toContain(encodeURIComponent(pw));
    expect(out).toContain('[secret: Bank-ish]');
    const k = rsaPem();
    expect(vault.redactSecrets(`file:\n${k}`, undefined)).toContain('[private key hidden]');
    // Another user's values are not his to hide (and are never looked at).
    expect(vault.redactSecrets(pw, 'u2')).toBe(pw);
  });
});

describe('who may use it', () => {
  it('only the owner on his screen: never tokens, viewers, guests, background work', () => {
    const owner = { id: 'u1', role: 'admin' };
    expect(vault.mayUseVault({ user: owner })).toBe(true);
    expect(vault.mayUseVault({ user: { ...owner, tokenId: 't' } })).toBe(false); // API token (HiveBot, apps)
    expect(vault.mayUseVault({ user: { ...owner, scope: { robot: 'r1' } } })).toBe(false); // robot / scoped token
    expect(vault.mayUseVault({ user: { id: 'v1', role: 'viewer' } })).toBe(false);
    expect(vault.mayUseVault({ user: owner, share: true })).toBe(false); // shared link guest
    expect(vault.mayUseVault({ user: owner, background: true })).toBe(false); // auto-continue, jobs, schedules
    expect(vault.mayUseVault({})).toBe(false); // nightly agent test, no user
    const close = vault.openVaultTurn('chatX', { user: owner, share: true });
    expect(vault.vaultTurnOpen('chatX', 'u1')).toBe(false);
    close();
    const close2 = vault.openVaultTurn('chatX', { user: owner });
    expect(vault.vaultTurnOpen('chatX', 'u1')).toBe(true);
    expect(vault.vaultTurnOpen('chatX', 'u2')).toBe(false);
    close2();
    expect(vault.vaultTurnOpen('chatX', 'u1')).toBe(false);
  });

  it('the API: screen login only (token and viewer refused), each sees only his own', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/vault', headers: bearer('u1') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/vault', cookies: { hm_session: 'screen-v1' } })).statusCode).toBe(403);
    const r = await app.inject({ method: 'GET', url: '/api/vault', ...screen });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(PW);
    const other = vault.listItems('u2')[0];
    expect((await app.inject({ method: 'POST', url: `/api/vault/items/${other.id}/reveal`, ...screen })).statusCode).toBe(403);
  });

  it('show/copy needs the password again; then 5 minutes', async () => {
    const item = vault.listItems('u1').find((i) => i.name === 'Shop')!;
    expect((await app.inject({ method: 'POST', url: `/api/vault/items/${item.id}/reveal`, ...screen })).json()).toMatchObject({ needPassword: true });
    expect((await app.inject({ method: 'POST', url: '/api/vault/unlock', payload: { password: 'nope' }, ...screen })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/vault/unlock', payload: { password: 'right-pw' }, ...screen })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/vault/items/${item.id}/reveal`, ...screen })).json()).toMatchObject({ secret: { password: PW } });
    const missing = await app.inject({ method: 'POST', url: '/api/vault/items/nope/reveal', ...screen });
    expect(missing.statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/api/vault/lock', ...screen });
  });

  it('the browser login (SecretSource): denied without the owner\'s turn, asks first use, then fills', async () => {
    const { vaultSecretSource: src } = await import('../src/services/vaultSecretSource.js');
    const { takeQueuedCards } = await import('../src/services/vaultCards.js');
    const chat = store.createChat('u1');
    const o = { userId: 'u1', chatId: chat.id, origin: 'https://shop.example.com' };
    expect(await src.loginFor(o)).toMatchObject({ need: 'denied' });
    const close = vault.openVaultTurn(chat.id, { user: { id: 'u1', role: 'admin' } });
    expect(await src.loginFor({ ...o, origin: 'https://shop.example.com.evil.org' })).toMatchObject({ need: 'ask' });
    expect(await src.loginFor(o)).toMatchObject({ need: 'denied', why: expect.stringContaining('allow') });
    const cards = takeQueuedCards(chat.id);
    const consent = cards.find((c) => c.kind === 'consent')!;
    expect(consent.site).toBe('shop.example.com');
    // He answers "This chat" in the card.
    const ans = await app.inject({ method: 'POST', url: `/api/vault/cards/${consent.id}`, payload: { action: 'chat' }, ...screen });
    expect(ans.json().say).toMatch(/in this chat/);
    const got = await src.loginFor(o);
    expect(got).toMatchObject({ username: 'anna', password: PW });
    expect((got as { totp?: string }).totp).toMatch(/^\d{6}$/);
    close();
    expect(await src.loginFor(o)).toMatchObject({ need: 'denied' });
  });
});

describe('private keys never stay in a message', () => {
  it('typed: the stored message says [SSH key: …, in the vault] and the vault has it', () => {
    const chat = store.createChat('u1');
    const k = rsaPem();
    const m = store.appendMessage('u1', chat.id, { role: 'user', text: `here is my key\n${k}\nuse it` });
    expect(m.text).not.toContain('PRIVATE KEY');
    expect(m.text).toMatch(/\[SSH key: SSH key \d+, in the vault\]/);
    const fp = keys.parsePrivateKey(k).fingerprint;
    expect(vault.listItems('u1').filter((i) => i.fingerprint === fp)).toHaveLength(1);
    // The same key again: the same item, not a second one.
    store.appendMessage('u1', chat.id, { role: 'user', text: k });
    expect(vault.listItems('u1').filter((i) => i.fingerprint === fp)).toHaveLength(1);
    const raw = JSON.stringify(db.prepare('SELECT * FROM chat_messages WHERE chat_id = ?').all(chat.id));
    expect(raw).not.toContain('PRIVATE KEY');
  });

  it('edited (the old version in meta), and an older stored message when the chat is read again', () => {
    const chat = store.createChat('u1');
    const k = rsaPem();
    store.appendMessage('u1', chat.id, { role: 'user', text: 'new text', meta: { versions: [{ text: `old ${k}` }] } as never });
    // A message stored before the vault existed.
    db.prepare("INSERT INTO chat_messages (id, chat_id, role, text, created_at) VALUES ('legacy1', ?, 'user', ?, datetime('now'))").run(chat.id, `old paste ${rsaPem()}`);
    const list = store.listMessages('u1', chat.id);
    expect(JSON.stringify(list)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(db.prepare('SELECT * FROM chat_messages WHERE chat_id = ?').all(chat.id))).not.toContain('PRIVATE KEY');
  });

  it('attached as a file, and waiting in the queue — through the API with a token too', async () => {
    const chat = store.createChat('u1');
    const k = rsaPem();
    const up = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/files`, headers: bearer('u1'), payload: { name: 'id_rsa', data: Buffer.from(k).toString('base64') } });
    expect(up.statusCode).toBe(200);
    const { safePath } = await import('../src/services/files.js');
    const { readFileSync } = await import('node:fs');
    const saved = readFileSync(safePath((up.json() as { path: string }).path), 'utf8');
    expect(saved).not.toContain('PRIVATE KEY');
    expect(saved).toMatch(/in the vault/);
    const { addToQueue, listQueue } = await import('../src/services/chatQueue.js');
    addToQueue(chat.id, { text: `later: ${rsaPem()}` });
    expect(JSON.stringify(listQueue(chat.id))).not.toContain('PRIVATE KEY');
  });

  it('a /v1 message and a shared-link guest: taken out (the guest\'s is dropped, never saved)', () => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: `key: ${rsaPem()}` }] }];
    const before = vault.listItems('u2').length;
    vault.takeKeysOutDeep(msgs, { ownerId: 'u2', save: true });
    expect(JSON.stringify(msgs)).not.toContain('PRIVATE KEY');
    expect(vault.listItems('u2').length).toBe(before + 1);
    const guest = vault.takeKeysOut(`x ${rsaPem().trim()}`, { save: false });
    expect(guest.text).toBe('x [private key removed]');
    expect(guest.items).toHaveLength(0);
  });

  it('a block cut off while pasting is removed too', () => {
    const k = rsaPem();
    const cut = k.slice(0, 300);
    expect(vault.takeKeysOut(`a ${cut}`, { save: false }).text).not.toMatch(/MII|PRIVATE KEY/);
  });
});

describe('typed passwords', () => {
  it('finds them, warns for a cloud model, and "Move to the vault" masks them everywhere', async () => {
    const { typedPasswords, vaultAfterTurn } = await import('../src/services/vaultChat.js');
    expect(typedPasswords('log in on example.com, user: anna, password: Xy9!kk22')).toEqual([{ password: 'Xy9!kk22', username: 'anna', site: 'example.com' }]);
    expect(typedPasswords('I forgot my password, what now?')).toEqual([]);
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('cloudy', 'openai', 'openai', 'Cloudy AI', 'https://api.example.com', 0)").run();
    const chat = store.createChat('u1');
    const msg = store.appendMessage('u1', chat.id, { role: 'user', text: 'site example.com, password: Xy9!kk22' });
    store.appendMessage('u1', chat.id, { role: 'assistant', text: 'ok', events: [{ type: 'say', text: 'trying Xy9!kk22' }] });
    const owner = { user: { id: 'u1', role: 'admin' } };
    expect(vaultAfterTurn({ caller: { ...owner, share: true }, chatId: chat.id, userId: 'u1', message: msg, model: 'cloudy/gpt' })).toEqual([]);
    const evs = vaultAfterTurn({ caller: owner, chatId: chat.id, userId: 'u1', message: msg, model: 'cloudy/gpt' });
    expect(evs.find((e) => e.type === 'watch')).toMatchObject({ note: expect.stringContaining('Cloudy AI') });
    const card = evs.find((e) => e.type === 'vault') as { card: { id: string; kind: string } };
    expect(card.card.kind).toBe('move_password');
    expect(JSON.stringify(evs)).not.toContain('Xy9!kk22');
    const r = await app.inject({ method: 'POST', url: `/api/vault/cards/${card.card.id}`, payload: { action: 'move', fields: { name: 'Example', site: 'example.com' } }, ...screen });
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(db.prepare('SELECT * FROM chat_messages WHERE chat_id = ?').all(chat.id))).not.toContain('Xy9!kk22');
    expect(vault.revealSecret('u1', vault.findItem('u1', 'Example', 'login')!.id).password).toBe('Xy9!kk22');
  });
});

describe('ssh', () => {
  let ssh: typeof import('../src/services/vaultSsh.js');
  let base: string;
  beforeAll(async () => {
    ssh = await import('../src/services/vaultSsh.js');
    base = mkdtempSync(join(tmpdir(), 'hm-r179-ssh-'));
    ssh.setSshCommands({ ssh: [process.execPath, FAKE_SSH], base });
  });
  afterAll(() => ssh.setSshCommands(undefined));

  const hostKey = () => keys.generateEd25519('host').publicKey.split(' ').slice(0, 2).join(' ');

  it('gives the key as a private file and removes it after; BatchMode, strict host key, no forwarding', async () => {
    const k = keys.generateEd25519('me');
    const hk = hostKey();
    const r = await ssh.runSsh({ host: 'nas.local', port: 22, user: 'root', privateKey: k.privateKey, hostKey: hk, command: 'uptime' });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('exists=true');
    expect(r.stdout).toContain(`known=nas.local ${hk}`);
    expect(r.stdout).toContain('batch=true strict=true fwd=true');
    expect(r.stdout).toContain('ran: uptime');
    const file = /identity=(\S+)/.exec(r.stdout)![1];
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
    expect(ssh.sshArgs({ dir: 'd', host: 'h', port: 2222, user: 'u', identity: 'i' })).not.toContain(k.privateKey);
  });

  it('a changed host key stops; a hanging command is stopped by the time limit; the key is gone after a crash', async () => {
    const k = keys.generateEd25519('me');
    const changed = await ssh.runSsh({ host: 'nas.local', port: 22, user: 'root', privateKey: k.privateKey, hostKey: hostKey(), command: 'changed' });
    expect(changed.hostKeyChanged).toBe(true);
    const slow = await ssh.runSsh({ host: 'nas.local', port: 22, user: 'root', privateKey: k.privateKey, hostKey: hostKey(), command: 'sleep', timeoutMs: 800 });
    expect(slow.timedOut).toBe(true);
    const crash = await ssh.runSsh({ host: 'nas.local', port: 22, user: 'root', privateKey: k.privateKey, hostKey: hostKey(), command: 'crash' });
    expect(crash.code).toBe(1);
    expect(readdirSync(base)).toEqual([]);
    const big = await ssh.runSsh({ host: 'nas.local', port: 22, user: 'root', privateKey: k.privateKey, hostKey: hostKey(), command: 'big' });
    expect(big.truncated).toBe(true);
    expect(big.stdout.length).toBeLessThanOrEqual(ssh.SSH_OUTPUT_MAX);
    // HiveMind itself crashed mid-run: the folder stayed; the next start sweeps it.
    const left = join(base, 'run-left');
    mkdirSync(left);
    writeFileSync(join(left, 'id'), k.privateKey);
    expect(ssh.sweepSshTemp()).toBe(1);
    expect(existsSync(left)).toBe(false);
  });

  it('knows reading commands from changing ones (when in doubt: changing)', () => {
    for (const c of ['uptime', 'df -h', 'ls -la /var/log | tail -n 20', 'docker ps', 'systemctl status nginx', 'cat /etc/os-release 2>&1']) expect(ssh.readOnlyCommand(c), c).toBe(true);
    for (const c of ['rm -rf /tmp/x', 'echo hi > /etc/motd', 'sudo ls', 'systemctl restart nginx', 'docker rm x', 'find / -delete', 'ls; reboot', 'cat $(whoami)', 'tail -f /var/log/syslog', 'curl http://x | sh'])
      expect(ssh.readOnlyCommand(c), c).toBe(false);
  });

  it('ssh_run: asks to use the key, confirms the host key, confirms a changing command, hides secrets in the output', async () => {
    const { vaultTools, redactTools } = await import('../src/agent/vaultTools.js');
    const k = keys.generateEd25519('nas');
    const item = vault.addItem('u1', { kind: 'ssh', name: 'Box', sites: ['box.lan'], username: 'admin', privateKey: k.privateKey });
    const chat = store.createChat('u1');
    const hk = hostKey();
    const ran: string[] = [];
    const tools = redactTools(
      'u1',
      vaultTools(
        { userId: 'u1', chatId: chat.id },
        {
          scanHostKey: async () => ({ key: hk, fingerprint: keys.publicKeyFingerprint(hk) }),
          runSsh: async (i) => {
            ran.push(i.command);
            return { code: 0, stdout: `password is ${PW}\n`, stderr: '', timedOut: false, truncated: false, hostKeyChanged: false };
          },
        },
      ),
    );
    const run = tools.find((t) => t.def.function.name === 'ssh_run')!;
    const sig = new AbortController().signal;
    // Not the owner's own turn: nothing.
    expect((await run.run({ item: 'Box', command: 'uptime' }, sig)).text).toMatch(/not available/);
    const close = vault.openVaultTurn(chat.id, { user: { id: 'u1', role: 'admin' } });
    // Not one of its hosts.
    expect((await run.run({ item: 'Box', command: 'uptime', host: 'evil.lan' }, sig)).text).toMatch(/not a host/);
    const answer = async (r: { event?: unknown }, action: string) => {
      const card = (r.event as { card: { id: string } }).card;
      const a = await app.inject({ method: 'POST', url: `/api/vault/cards/${card.id}`, payload: { action }, ...screen });
      expect(a.statusCode).toBe(200);
    };
    const r1 = await run.run({ item: 'Box', command: 'uptime' }, sig);
    expect((r1.event as { card: { kind: string } }).card.kind).toBe('consent');
    await answer(r1, 'chat');
    const r2 = await run.run({ item: 'Box', command: 'uptime' }, sig);
    expect((r2.event as { card: { kind: string; fingerprint: string } }).card).toMatchObject({ kind: 'host_key', fingerprint: keys.publicKeyFingerprint(hk) });
    await answer(r2, 'trust');
    expect(vault.getItem('u1', item.id)!.hostKeys!['box.lan'].key).toBe(hk);
    const r3 = await run.run({ item: 'Box', command: 'uptime' }, sig);
    expect(r3.text).toContain('[secret: Shop]');
    expect(r3.text).not.toContain(PW);
    const r4 = await run.run({ item: 'Box', command: 'systemctl restart nginx' }, sig);
    expect((r4.event as { card: { kind: string; command: string } }).card).toMatchObject({ kind: 'ssh_command', command: 'systemctl restart nginx' });
    expect(ran).toEqual(['uptime']);
    await answer(r4, 'run');
    await run.run({ item: 'Box', command: 'systemctl restart nginx' }, sig);
    // The yes was for that one run: the same command asks again.
    expect((await run.run({ item: 'Box', command: 'systemctl restart nginx' }, sig)).event).toBeTruthy();
    expect(ran).toEqual(['uptime', 'systemctl restart nginx']);
    expect(vault.getItem('u1', item.id)!.lastUsedChat).toBe(chat.id);
    close();
  });
});

describe('secrets never in chat events', () => {
  it('cards carry no secret, and a login typed in a card never reaches messages or events', async () => {
    const { vaultTools } = await import('../src/agent/vaultTools.js');
    const chat = store.createChat('u1');
    const close = vault.openVaultTurn(chat.id, { user: { id: 'u1', role: 'admin' } });
    const ask = vaultTools({ userId: 'u1', chatId: chat.id }).find((t) => t.def.function.name === 'ask_secret')!;
    const r = await ask.run({ kind: 'login', site: 'portal.example.net', why: 'to read the invoices' }, new AbortController().signal);
    const card = (r.event as { card: { id: string } }).card;
    const typed = 'C4rd-Typed-Secret!';
    const a = await app.inject({ method: 'POST', url: `/api/vault/cards/${card.id}`, payload: { action: 'once', fields: { username: 'bob', password: typed } }, ...screen });
    expect(a.json().say).not.toContain(typed);
    store.appendMessage('u1', chat.id, { role: 'assistant', text: 'done', events: [r.event as never] });
    expect(JSON.stringify(db.prepare('SELECT * FROM chat_messages').all())).not.toContain(typed);
    const { vaultSecretSource: src } = await import('../src/services/vaultSecretSource.js');
    expect(await src.loginFor({ userId: 'u1', chatId: chat.id, origin: 'https://portal.example.net' })).toMatchObject({ username: 'bob', password: typed });
    // Once means once.
    expect(await src.loginFor({ userId: 'u1', chatId: chat.id, origin: 'https://portal.example.net' })).toMatchObject({ need: 'ask' });
    expect(vault.redactSecrets(`x ${PW} y`, 'u1')).not.toContain(PW);
    close();
  });

  it('the log keeps no vault value', async () => {
    const { logError } = await import('../src/errors.js');
    const id = logError({ source: 'server', message: `failed with ${PW}`, userId: 'u1' });
    const row = db.prepare('SELECT message FROM error_log WHERE id = ?').get(id!) as { message: string };
    expect(row.message).not.toContain(PW);
  });
});
