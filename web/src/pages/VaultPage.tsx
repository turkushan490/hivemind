import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

type Kind = 'login' | 'ssh' | 'note';
interface Item {
  id: string;
  kind: Kind;
  name: string;
  sites: string[];
  username?: string;
  port?: number;
  publicKey?: string;
  fingerprint?: string;
  hostKeys?: Record<string, { key: string; fingerprint: string }>;
  hasTotp?: boolean;
  hasPassphrase?: boolean;
  origin?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  lastUsedChat?: string;
  lastUsedChatTitle?: string;
}
interface Grant {
  id: string;
  itemId: string;
  scope: 'chat' | 'site';
  chatId?: string;
  site?: string;
  createdAt: string;
}
interface Secret {
  password?: string;
  totp?: string;
  privateKey?: string;
  passphrase?: string;
  value?: string;
}
interface Form {
  id?: string;
  kind: Kind;
  name: string;
  sites: string;
  username: string;
  port: string;
  password: string;
  totp: string;
  privateKey: string;
  passphrase: string;
  value: string;
}

const KIND_LABEL: Record<Kind, string> = { login: 'Login', ssh: 'SSH key', note: 'Other secret' };
const KIND_ICON: Record<Kind, string> = { login: '🔑', ssh: '🖧', note: '📝' };
const empty = (kind: Kind = 'login'): Form => ({ kind, name: '', sites: '', username: '', port: '22', password: '', totp: '', privateKey: '', passphrase: '', value: '' });
const when = (s?: string) => (s ? new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`).toLocaleString() : 'never');

const copyText = (t: string, what: string) =>
  void navigator.clipboard?.writeText(t).then(
    () => toast(`${what} copied`),
    () => window.prompt(`Copy the ${what.toLowerCase()}`, t),
  );

/** R179: the vault — passwords, SSH keys and other secrets the chat can use without the AI ever seeing them. */
export function VaultPage({ active }: { active: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [sessions, setSessions] = useState<{ origin: string; updatedAt: string }[]>([]);
  const [revealUntil, setRevealUntil] = useState<number | undefined>();
  const [q, setQ] = useState('');
  const [form, setForm] = useState<Form | undefined>();
  const [check, setCheck] = useState('');
  const [shown, setShown] = useState<Record<string, Secret | undefined>>({});
  const [askPw, setAskPw] = useState<{ then: () => void } | undefined>();
  const [pw, setPw] = useState('');
  const [newPublic, setNewPublic] = useState<string | undefined>();

  const load = () =>
    api<{ items: Item[]; grants: Grant[]; sessions: { origin: string; updatedAt: string }[]; revealUntil?: number }>('/api/vault').then((r) => {
      setItems(r.items);
      setGrants(r.grants);
      setSessions(r.sessions);
      setRevealUntil(r.revealUntil);
    }, () => {});
  useEffect(() => {
    if (active) void load();
    else setShown({});
  }, [active]);

  const list = useMemo(() => {
    const n = q.trim().toLowerCase();
    return n ? items.filter((i) => [i.name, i.username ?? '', ...i.sites, i.fingerprint ?? ''].some((s) => s.toLowerCase().includes(n))) : items;
  }, [items, q]);

  const open = () => !!revealUntil && revealUntil > Date.now();
  const withPassword = (then: () => void) => (open() ? then() : setAskPw({ then }));

  const reveal = (i: Item, copyWhat?: keyof Secret) => {
    const fetchIt = async () => {
      try {
        const r = await api<{ secret: Secret }>(`/api/vault/items/${i.id}/reveal`, { method: 'POST', quiet: true });
        if (copyWhat) {
          const v = r.secret[copyWhat];
          if (v) copyText(v, copyWhat === 'privateKey' ? 'Private key' : copyWhat === 'value' ? 'Secret' : 'Password');
        } else setShown((s) => ({ ...s, [i.id]: r.secret }));
      } catch (e) {
        if ((e as { status?: number }).status === 403) {
          setRevealUntil(undefined);
          setAskPw({ then: () => void fetchIt() });
        } else toast((e as Error).message);
      }
    };
    withPassword(() => void fetchIt());
  };

  const save = async () => {
    if (!form) return;
    const body: Record<string, unknown> = { kind: form.kind, name: form.name, sites: form.sites, username: form.username };
    if (form.kind === 'login') Object.assign(body, form.password && { password: form.password }, form.totp && { totp: form.totp });
    if (form.kind === 'ssh') Object.assign(body, { port: form.port }, form.privateKey && { privateKey: form.privateKey }, form.passphrase && { passphrase: form.passphrase });
    if (form.kind === 'note') Object.assign(body, form.value && { value: form.value });
    try {
      if (form.id) await api(`/api/vault/items/${form.id}`, { method: 'PATCH', body });
      else await api('/api/vault/items', { body });
      setForm(undefined);
      setCheck('');
      toast('Saved in the vault');
      void load();
    } catch {
      /* the toast says why */
    }
  };

  const generate = async () => {
    if (!form) return;
    try {
      const r = await api<{ item: Item }>('/api/vault/generate', { body: { name: form.name, sites: form.sites, username: form.username, port: form.port } });
      setNewPublic(r.item.publicKey);
      setForm(undefined);
      void load();
    } catch {
      /* the toast says why */
    }
  };

  const checkKey = async (key = form?.privateKey) => {
    if (!key?.trim()) return setCheck('');
    try {
      const r = await api<{ type: string; fingerprint: string; encrypted: boolean; bits?: number }>('/api/vault/check-key', { body: { privateKey: key, passphrase: form?.passphrase || undefined }, quiet: true });
      setCheck(`✓ ${r.type}${r.bits ? ` (${r.bits} bit)` : ''}: ${r.fingerprint}${r.encrypted ? ' (protected with a passphrase)' : ''}`);
    } catch (e) {
      setCheck(`✕ ${(e as Error).message}`);
    }
  };

  const upload = (f: File | undefined) => {
    if (!f) return;
    if (f.size > 20_000) return toast('That file is too big for a key');
    void f.text().then((t) => {
      setForm((x) => x && { ...x, privateKey: t });
      void checkKey(t);
    });
  };

  const del = async (i: Item) => {
    if (!confirm(`Delete "${i.name}" from the vault? This cannot be undone.`)) return;
    await api(`/api/vault/items/${i.id}`, { method: 'DELETE' }).catch(() => {});
    void load();
  };

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => f && { ...f, [k]: e.target.value });
  const input = 'w-full rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-sm';

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Vault</h2>
        <span className="text-sm text-slate-400">Logins, SSH keys and other secrets the chat can use. The AI only sees their names, never a secret.</span>
      </div>

      <details className="rounded border border-[#30363d] bg-[#0d1117]/60 p-2 text-sm text-slate-300">
        <summary className="cursor-pointer text-slate-200">What this protects (and what not)</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-slate-400">
          <li>Secrets are stored encrypted (AES-256-GCM) with the key in the data folder's <code>secret.key</code>. Each secret only opens for its own item and owner.</li>
          <li>
            <b className="text-amber-300">Whoever has the whole data folder has both the vault and secret.key, and can open everything.</b> Keep backups of the data folder as safe as the passwords themselves.
          </li>
          <li>The AI gets names, sites and hosts. HiveMind fills in a login itself, only on a page whose address fits the saved site, and uses an SSH key itself. Neither goes to the model.</li>
          <li>Vault values are hidden in tool output, logs and Problems. A private key pasted into a chat message is moved here before the message is stored or sent.</li>
          <li>The first time a chat uses an item, it asks you. Commands over SSH that change something always ask, showing the exact command.</li>
          <li>Never for shared links, guests, API tokens, HiveBot, schedules or background jobs: only in your own chats on this screen.</li>
          <li>A password you type in a normal chat message does go to the chat's model (with a cloud model, to that provider). Use "Move to the vault" on the card afterwards.</li>
        </ul>
      </details>

      <div className="flex flex-wrap items-center gap-2">
        <input className={`${input} max-w-xs flex-1`} placeholder="Search names, sites, hosts…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the vault" />
        <button className="btn" onClick={() => (setForm(empty('login')), setCheck(''))}>
          + Login
        </button>
        <button className="btn-ghost" onClick={() => (setForm(empty('ssh')), setCheck(''))}>
          + SSH key
        </button>
        <button className="btn-ghost" onClick={() => (setForm(empty('note')), setCheck(''))}>
          + Other secret
        </button>
        {open() && (
          <button className="btn-ghost text-xs" onClick={() => void api('/api/vault/lock', { method: 'POST' }).then(() => (setRevealUntil(undefined), setShown({})))}>
            🔒 Hide secrets again
          </button>
        )}
      </div>

      {newPublic && (
        <div className="rounded border border-emerald-700 bg-emerald-950/40 p-2 text-sm">
          <div className="mb-1 text-emerald-300">New SSH key made. Put this public key in the server's ~/.ssh/authorized_keys. The private key stays in the vault.</div>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-[#0d1117] p-1 text-xs">{newPublic}</pre>
          <div className="mt-1 flex gap-2">
            <button className="btn-ghost text-xs" onClick={() => copyText(newPublic, 'Public key')}>
              Copy public key
            </button>
            <button className="btn-ghost text-xs" onClick={() => setNewPublic(undefined)}>
              Close
            </button>
          </div>
        </div>
      )}

      {form && (
        <div className="space-y-2 rounded border border-[#30363d] p-2 text-sm">
          <div className="font-medium">
            {form.id ? 'Change' : 'New'} {KIND_LABEL[form.kind].toLowerCase()}
            {form.id && <span className="ml-2 text-xs text-slate-500">Leave a secret field empty to keep the saved one.</span>}
          </div>
          <label className="block">
            Name
            <input className={input} value={form.name} onChange={set('name')} maxLength={80} />
          </label>
          {form.kind !== 'note' && (
            <label className="block">
              {form.kind === 'login' ? 'Sites (example.com; more with a comma)' : 'Hosts (name or IP address; more with a comma)'}
              <input className={input} value={form.sites} onChange={set('sites')} placeholder={form.kind === 'login' ? 'example.com' : 'nas.local'} />
            </label>
          )}
          {form.kind !== 'note' && (
            <div className="flex flex-wrap gap-2">
              <label className="min-w-40 flex-1">
                {form.kind === 'login' ? 'User name' : 'User'}
                <input className={input} value={form.username} onChange={set('username')} autoComplete="off" />
              </label>
              {form.kind === 'ssh' && (
                <label className="w-24">
                  Port
                  <input className={input} value={form.port} onChange={set('port')} inputMode="numeric" />
                </label>
              )}
            </div>
          )}
          {form.kind === 'login' && (
            <>
              <label className="block">
                Password
                <input className={input} type="password" value={form.password} onChange={set('password')} autoComplete="new-password" />
              </label>
              <label className="block">
                2FA secret (optional: the code the site shows next to its QR code)
                <input className={input} value={form.totp} onChange={set('totp')} autoComplete="off" />
              </label>
            </>
          )}
          {form.kind === 'ssh' && (
            <>
              <label className="block">
                Private key (paste OpenSSH or PEM, or upload the file)
                <textarea className={`${input} h-28 font-mono text-xs`} value={form.privateKey} onChange={set('privateKey')} onBlur={() => void checkKey()} spellCheck={false} autoComplete="off" />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input type="file" className="max-w-full text-xs" onChange={(e) => upload(e.target.files?.[0])} aria-label="Upload a key file" />
                <input className={`${input} max-w-xs`} type="password" placeholder="Passphrase (if the key has one)" value={form.passphrase} onChange={set('passphrase')} autoComplete="new-password" />
                <button className="btn-ghost text-xs" onClick={() => void checkKey()}>
                  Check key
                </button>
              </div>
              {check && <div className={`break-all text-xs ${check.startsWith('✓') ? 'text-emerald-300' : 'text-red-400'}`}>{check}</div>}
            </>
          )}
          {form.kind === 'note' && (
            <label className="block">
              Secret (an API token or anything else)
              <textarea className={`${input} h-20 font-mono text-xs`} value={form.value} onChange={set('value')} spellCheck={false} autoComplete="off" />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <button className="btn" onClick={() => void save()}>
              Save
            </button>
            {form.kind === 'ssh' && !form.id && (
              <button className="btn-ghost" onClick={() => void generate()} title="Makes a new ed25519 key; only the public key is shown">
                Generate a new key instead
              </button>
            )}
            <button className="btn-ghost" onClick={() => setForm(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {list.length === 0 ? (
        <p className="text-sm text-slate-400">{items.length ? 'Nothing matches.' : 'The vault is empty. Add a login or an SSH key, or let the chat ask you when it needs one.'}</p>
      ) : (
        <ul className="space-y-2">
          {list.map((i) => {
            const mine = grants.filter((g) => g.itemId === i.id);
            const s = shown[i.id];
            return (
              <li key={i.id} className="rounded border border-[#30363d] p-2 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span>{KIND_ICON[i.kind]}</span>
                  <span className="font-medium text-slate-100">{i.name}</span>
                  <span className="text-xs text-slate-500">{KIND_LABEL[i.kind]}</span>
                  {i.kind === 'login' && <span className="break-all text-slate-300">{i.sites.join(', ')}</span>}
                  {i.kind === 'ssh' &&
                    (i.sites.length ? (
                      <span className="break-all text-slate-300">
                        {i.username ?? '?'}@{i.sites.join(', ')}
                        {i.port && i.port !== 22 ? `:${i.port}` : ''}
                      </span>
                    ) : (
                      <span className="text-amber-300">no host yet: press Change to add one</span>
                    ))}
                  {i.kind === 'login' && i.username && <span className="text-slate-400">user {i.username}</span>}
                  {i.hasTotp && <span className="text-xs text-slate-500">2FA</span>}
                </div>
                {i.fingerprint && <div className="break-all text-xs text-slate-500">Key {i.fingerprint}</div>}
                <div className="text-xs text-slate-500">
                  Last used: {when(i.lastUsedAt)}
                  {i.lastUsedChatTitle && `, in ${i.lastUsedChatTitle}`}
                  {i.origin && ` · ${i.origin}`}
                </div>
                {i.hostKeys &&
                  Object.entries(i.hostKeys).map(([h, k]) => (
                    <div key={h} className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                      <span className="break-all">
                        Trusted host key of {h}: {k.fingerprint}
                      </span>
                      <button
                        className="btn-ghost px-1 text-xs"
                        onClick={() => {
                          if (confirm(`Forget the host key of ${h}? The next connection asks again.`)) void api(`/api/vault/items/${i.id}/host-keys/${encodeURIComponent(h)}`, { method: 'DELETE' }).then(load);
                        }}
                      >
                        Forget
                      </button>
                    </div>
                  ))}
                {mine.map((g) => (
                  <div key={g.id} className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span>{g.scope === 'site' ? `Allowed always for ${g.site}` : 'Allowed in one chat'}</span>
                    <button className="btn-ghost px-1 text-xs" onClick={() => void api(`/api/vault/grants/${g.id}`, { method: 'DELETE' }).then(load)}>
                      Take back
                    </button>
                  </div>
                ))}
                {s && (
                  <div className="mt-1 space-y-1 rounded bg-[#0d1117] p-1 text-xs">
                    {s.password && <div className="break-all">Password: {s.password}</div>}
                    {s.totp && <div className="break-all">2FA secret: {s.totp}</div>}
                    {s.value && <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all">{s.value}</pre>}
                    {s.privateKey && <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all">{s.privateKey}</pre>}
                    {s.passphrase && <div className="break-all">Passphrase: {s.passphrase}</div>}
                  </div>
                )}
                <div className="mt-1 flex flex-wrap gap-1">
                  {s ? (
                    <button className="btn-ghost px-2 text-xs" onClick={() => setShown((x) => ({ ...x, [i.id]: undefined }))}>
                      Hide
                    </button>
                  ) : (
                    <button className="btn-ghost px-2 text-xs" onClick={() => reveal(i)}>
                      Show
                    </button>
                  )}
                  <button className="btn-ghost px-2 text-xs" onClick={() => reveal(i, i.kind === 'login' ? 'password' : i.kind === 'ssh' ? 'privateKey' : 'value')}>
                    Copy {i.kind === 'login' ? 'password' : i.kind === 'ssh' ? 'private key' : 'secret'}
                  </button>
                  {i.publicKey && (
                    <button className="btn-ghost px-2 text-xs" onClick={() => copyText(i.publicKey!, 'Public key')}>
                      Copy public key
                    </button>
                  )}
                  <button
                    className="btn-ghost px-2 text-xs"
                    onClick={() => (setCheck(''), setForm({ ...empty(i.kind), id: i.id, name: i.name, sites: i.sites.join(', '), username: i.username ?? '', port: String(i.port ?? 22) }))}
                  >
                    Change
                  </button>
                  <button className="btn-ghost px-2 text-xs text-red-400" onClick={() => void del(i)}>
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {sessions.length > 0 && (
        <div className="space-y-1 text-sm">
          <div className="font-medium">Sites the chat's browser stays logged in to</div>
          {sessions.map((s) => (
            <div key={s.origin} className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
              <span className="break-all">{s.origin}</span>
              <span>{when(s.updatedAt)}</span>
              <button className="btn-ghost px-1 text-xs" onClick={() => void api(`/api/vault/sessions?origin=${encodeURIComponent(s.origin)}`, { method: 'DELETE' }).then(load)}>
                Log out
              </button>
            </div>
          ))}
        </div>
      )}

      {askPw && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
          <form
            className="w-full max-w-sm space-y-2 rounded-lg border border-[#30363d] bg-[#161b22] p-4"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const r = await api<{ revealUntil: number }>('/api/vault/unlock', { body: { password: pw } });
                setRevealUntil(r.revealUntil);
                setPw('');
                const then = askPw.then;
                setAskPw(undefined);
                then();
              } catch {
                /* the toast says why */
              }
            }}
          >
            <div className="font-medium">Your HiveMind password</div>
            <div className="text-xs text-slate-400">To show or copy secrets. Valid for 5 minutes.</div>
            <input className={input} type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" />
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => (setAskPw(undefined), setPw(''))}>
                Cancel
              </button>
              <button className="btn">OK</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
