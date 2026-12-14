import { Select } from '../components/Select';
import type { AccessOverview } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

type Role = 'admin' | 'user' | 'viewer';
interface InviteRow {
  id: string;
  note: string | null;
  profileId: string | null;
  createdAt: string;
  expiresAt: number;
  usedAt: string | null;
  usedBy: string | null;
  open: boolean;
}
interface UserRow {
  id: string;
  username: string;
  role: Role;
  createdAt: string;
  profileId: string;
}

const ROLE_INFO: Record<Role, string> = {
  admin: 'Everything, including users and shared settings',
  user: 'Builds and runs their own workflows, adds their own AI keys',
  viewer: 'Only uses shared canvases (Use mode, voice, API tokens)',
};

/** Settings → Users (admins): add people, change roles, reset passwords, remove. */
export function Users({ meId, active }: { meId: string; active: boolean }) {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [profiles, setProfiles] = useState<AccessOverview['profiles']>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [inviteNote, setInviteNote] = useState('');
  const [inviteProfile, setInviteProfile] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const load = () => {
    api<InviteRow[]>('/api/invites', { quiet: true }).then(setInvites).catch(() => {});
    api<UserRow[]>('/api/users', { quiet: true }).then(setUsers).catch((err) => toast(`Could not load users: ${(err as Error).message}`));
    api<AccessOverview>('/api/access', { quiet: true }).then((a) => setProfiles(a.profiles)).catch(() => {});
  };
  useEffect(() => {
    if (active) load();
  }, [active]);

  const add = async () => {
    await api('/api/users', { body: { username: name.trim(), password, role } });
    toast(`Added ${name.trim()} as ${role}`, 'ok');
    setName('');
    setPassword('');
    load();
  };

  // Rollout R1: one link per person; they choose their own username and password.
  const invite = async () => {
    const r = await api<{ token: string }>('/api/invites', { body: { note: inviteNote.trim() || undefined, profileId: inviteProfile || undefined, days: 7 } });
    const link = `${location.origin}/invite/${r.token}`;
    setInviteLink(link);
    setInviteNote('');
    navigator.clipboard?.writeText(link).then(() => toast('Invite link copied: send it to them (works once, 7 days)', 'ok')).catch(() => {});
    load();
  };

  return (
    <div className="card max-w-2xl space-y-3">
      <h2 className="font-semibold">Users</h2>
      <div className="space-y-2 rounded border border-[#30363d] p-2">
        <p className="text-sm font-medium">Invite someone</p>
        <p className="text-xs text-slate-400">They get a link, choose their own username and password, and start on Use. The link works once and for 7 days.</p>
        <div className="flex flex-wrap gap-2">
          <input className="input w-44 py-1" placeholder="Who is it for? (note)" value={inviteNote} onChange={(e) => setInviteNote(e.target.value)} />
          <Select className="input w-auto py-1 text-xs" value={inviteProfile} onChange={(e) => setInviteProfile(e.target.value)} title="What they may use">
            <option value="">New users' profile</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <button className="btn" onClick={() => invite().catch(() => {})}>
            Make invite link
          </button>
        </div>
        {inviteLink && <input className="input w-full py-1 font-mono text-xs" readOnly value={inviteLink} onFocus={(e) => e.target.select()} />}
        {invites.filter((i) => i.open || i.usedBy).slice(0, 10).map((i) => (
          <div key={i.id} className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="text-slate-300">{i.note || 'invite'}</span>
            {i.open ? <span>open until {new Date(i.expiresAt).toLocaleDateString()}</span> : <span>used by {i.usedBy}</span>}
            {i.open && (
              <button
                className="btn-ghost ml-auto text-xs text-red-400"
                onClick={async () => {
                  await api(`/api/invites/${i.id}`, { method: 'DELETE' });
                  load();
                }}
              >
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>
      <ul className="space-y-0.5 text-xs text-slate-400">
        {(Object.keys(ROLE_INFO) as Role[]).map((r) => (
          <li key={r}>
            <span className="font-semibold text-slate-300 capitalize">{r}</span> — {ROLE_INFO[r]}
          </li>
        ))}
      </ul>
      {users.map((u) => (
        <div key={u.id} className="flex flex-wrap items-center gap-2 border-t border-[#30363d] pt-2 text-sm">
          <span className="font-medium">{u.username}</span>
          {u.id === meId && <span className="text-xs text-slate-500">(you)</span>}
          <Select
            className="input ml-auto w-auto py-1 text-xs"
            value={u.profileId}
            disabled={u.role === 'admin'}
            title={u.role === 'admin' ? 'Admins always have Everything' : 'Access profile (Settings → Access): which models and LoRAs they may use'}
            onChange={async (e) => {
              await api(`/api/users/${u.id}`, { method: 'PATCH', body: { profileId: e.target.value } });
              toast(`${u.username} now has ${profiles.find((p) => p.id === e.target.value)?.name ?? e.target.value}`, 'ok');
              load();
            }}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            className="input w-auto py-1 text-xs"
            value={u.role}
            disabled={u.id === meId}
            title={u.id === meId ? "You can't change your own role" : 'Role'}
            onChange={async (e) => {
              await api(`/api/users/${u.id}`, { method: 'PATCH', body: { role: e.target.value } });
              toast(`${u.username} is now ${e.target.value}`, 'ok');
              load();
            }}
          >
            {(Object.keys(ROLE_INFO) as Role[]).map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </Select>
          <button
            className="btn-ghost text-xs"
            onClick={async () => {
              const pw = prompt(`New password for ${u.username} (at least 8 characters):`);
              if (!pw) return;
              await api(`/api/users/${u.id}`, { method: 'PATCH', body: { password: pw } });
              toast(`New password set for ${u.username}${u.id === meId ? '' : ' — they are logged out everywhere'}`, 'ok');
            }}
          >
            Password
          </button>
          {u.id !== meId && (
            <button
              className="btn-ghost text-xs text-red-400"
              onClick={async () => {
                if (!confirm(`Remove ${u.username}? Their workflows, runs and tokens are deleted too.`)) return;
                await api(`/api/users/${u.id}`, { method: 'DELETE' });
                load();
              }}
            >
              Remove
            </button>
          )}
        </div>
      ))}
      <form
        className="flex flex-wrap gap-2 border-t border-[#30363d] pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          add().catch(() => {});
        }}
      >
        <input className="input w-40 py-1" placeholder="Username" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
        <input className="input w-44 py-1" type="password" placeholder="Password (8+)" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        <Select className="input w-auto py-1" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {(Object.keys(ROLE_INFO) as Role[]).map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </Select>
        <button className="btn" disabled={!name.trim() || password.length < 8}>
          Add user
        </button>
      </form>
    </div>
  );
}
