import type { VaultCard as Card } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';

/**
 * R179: a vault question in the chat. What is typed here goes straight to the server (POST /api/vault/cards/:id),
 * never into a chat message or to the AI; the message sent afterwards (`say`) only tells the AI to go on.
 */
export function VaultCard({ card, onSay }: { card: Card; onSay?: (text: string) => void }) {
  const [status, setStatus] = useState<'open' | 'done' | 'no' | 'expired' | 'loading'>('loading');
  const [f, setF] = useState<Record<string, string>>({ site: card.site ?? '', host: card.host ?? '', username: card.username ?? '', port: '22' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ status: 'open' | 'done' | 'no' | 'expired' }>(`/api/vault/cards/${card.id}`, { quiet: true }).then(
      (r) => setStatus(r.status),
      () => setStatus('expired'),
    );
  }, [card.id]);

  const answer = async (action: string, fields?: Record<string, string>) => {
    setBusy(true);
    try {
      const r = await api<{ say?: string }>(`/api/vault/cards/${card.id}`, { body: { action, ...(fields && { fields }) } });
      setStatus(action === 'no' ? 'no' : 'done');
      setF({});
      if (r.say) onSay?.(r.say);
    } catch {
      /* the toast says why */
    } finally {
      setBusy(false);
    }
  };

  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const input = 'w-full rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-sm';
  const btn = (label: string, action: string, fields?: Record<string, string>, primary?: boolean) => (
    <button key={action} className={`${primary ? 'btn' : 'btn-ghost'} px-2 py-1 text-xs`} disabled={busy} onClick={() => void answer(action, fields)}>
      {label}
    </button>
  );

  if (status === 'loading') return null;
  const closed = status !== 'open';
  return (
    <div className="space-y-2 rounded-md border border-amber-700/60 bg-amber-950/20 p-2 text-sm" data-testid="vault-card">
      <div className="text-slate-200">🔐 {card.text}</div>
      {card.why && <div className="text-xs text-slate-400">Why: {card.why}</div>}
      {card.kind === 'host_key' && card.fingerprint && <div className="break-all font-mono text-xs text-slate-300">{card.fingerprint}</div>}
      {card.kind === 'ssh_command' && card.command && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[#0d1117] p-1 font-mono text-xs text-slate-200">{card.command}</pre>}
      {closed ? (
        <div className="text-xs text-slate-500">{status === 'done' ? '✓ Answered' : status === 'no' ? '✕ Said no' : 'This card is too old: ask again in the chat.'}</div>
      ) : card.kind === 'consent' ? (
        <div className="flex flex-wrap gap-1">
          {btn('Once', 'once', undefined, true)}
          {btn('This chat', 'chat')}
          {btn(`Always for ${card.site ?? card.host}`, 'always')}
          {btn('No', 'no')}
        </div>
      ) : card.kind === 'host_key' ? (
        <div className="space-y-1">
          <div className="text-xs text-slate-400">Compare it with the server's own fingerprint (on the server: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). If it ever changes, HiveMind stops.</div>
          <div className="flex flex-wrap gap-1">
            {btn('Trust it', 'trust', undefined, true)}
            {btn('No', 'no')}
          </div>
        </div>
      ) : card.kind === 'ssh_command' ? (
        <div className="flex flex-wrap gap-1">
          {btn(`Run it on ${card.host}`, 'run', undefined, true)}
          {btn("Don't", 'no')}
        </div>
      ) : card.kind === 'move_password' ? (
        <div className="space-y-1">
          <div className="flex flex-wrap gap-2">
            <input className={`${input} min-w-32 flex-1`} placeholder="Site (example.com)" value={f.site ?? ''} onChange={set('site')} aria-label="Site" />
            <input className={`${input} min-w-32 flex-1`} placeholder="User name" value={f.username ?? ''} onChange={set('username')} aria-label="User name" />
          </div>
          <div className="flex flex-wrap gap-1">
            {btn('Move to the vault', 'move', { site: f.site ?? '', username: f.username ?? '', name: f.site ?? '' }, true)}
            {btn('Leave it', 'no')}
          </div>
        </div>
      ) : (
        <form className="space-y-1" onSubmit={(e) => e.preventDefault()} autoComplete="off">
          {card.secretKind === 'login' && (
            <>
              <input className={input} placeholder="Site (example.com)" value={f.site ?? ''} onChange={set('site')} aria-label="Site" />
              <input className={input} placeholder="User name or e-mail" value={f.username ?? ''} onChange={set('username')} aria-label="User name" autoComplete="off" />
              <input className={input} type="password" placeholder="Password" value={f.password ?? ''} onChange={set('password')} aria-label="Password" autoComplete="new-password" />
            </>
          )}
          {card.secretKind === 'ssh' && (
            <>
              <div className="flex flex-wrap gap-2">
                <input className={`${input} min-w-32 flex-1`} placeholder="Host" value={f.host ?? ''} onChange={set('host')} aria-label="Host" />
                <input className={`${input} w-28`} placeholder="User" value={f.username ?? ''} onChange={set('username')} aria-label="User" />
                <input className={`${input} w-20`} placeholder="Port" value={f.port ?? ''} onChange={set('port')} aria-label="Port" inputMode="numeric" />
              </div>
              <textarea className={`${input} h-24 font-mono text-xs`} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" value={f.privateKey ?? ''} onChange={set('privateKey')} aria-label="Private key" spellCheck={false} />
              <input className={input} type="password" placeholder="Passphrase (if the key has one)" value={f.passphrase ?? ''} onChange={set('passphrase')} aria-label="Passphrase" autoComplete="new-password" />
            </>
          )}
          {card.secretKind === 'note' && (
            <>
              <input className={input} placeholder="Name" value={f.name ?? ''} onChange={set('name')} aria-label="Name" />
              <textarea className={`${input} h-16 font-mono text-xs`} placeholder="The secret" value={f.value ?? ''} onChange={set('value')} aria-label="Secret" spellCheck={false} />
            </>
          )}
          <div className="text-xs text-slate-500">This goes to HiveMind only, never to the AI or into the chat.</div>
          <div className="flex flex-wrap gap-1">
            {card.secretKind === 'login' && btn('Use once', 'once', f, true)}
            {btn('Save in the vault', 'save', f, card.secretKind !== 'login')}
            {btn('No', 'no')}
          </div>
        </form>
      )}
    </div>
  );
}
