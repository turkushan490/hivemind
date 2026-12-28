import { useEffect, useState } from 'react';
import { api } from '../api';
import { Loading } from '../components/Motion';

/** One timer (GET /api/timers). */
interface TimerRow {
  id: string;
  name: string;
  what: string;
  when: string;
  on: boolean;
  open?: boolean;
  where: string;
  whereLabel: string;
  kind: 'window' | 'daily' | 'chat' | 'job' | 'background';
}

const GROUPS: [TimerRow['kind'], string][] = [
  ['window', 'Time windows'],
  ['daily', 'Every day at a set time'],
  ['chat', 'Planned by your chats'],
  ['job', 'Jobs with hours'],
  ['background', 'Always running in the background'],
];

/**
 * R96: Settings → Timers. Everything HiveMind does by itself at set times, in one list, with where to change each.
 * `onOpen` jumps to the Settings section a timer is set in.
 */
export function TimersPanel({ active, onOpen }: { active: boolean; onOpen: (section: string) => void }) {
  const [rows, setRows] = useState<TimerRow[]>();
  const [err, setErr] = useState<string>();
  useEffect(() => {
    if (!active) return;
    const load = () => api<{ timers: TimerRow[] }>('/api/timers', { quiet: true }).then((r) => setRows(r.timers), (e: Error) => setErr(e.message));
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [active]);

  // R294: what a chat planned is switched off or deleted right here.
  const change = (r: TimerRow, init: { method: string; body?: unknown }) =>
    api(`/api/chat-plans/${r.id.slice('plan:'.length)}`, init)
      .then(() => api<{ timers: TimerRow[] }>('/api/timers', { quiet: true }))
      .then((x) => setRows(x.timers))
      .catch(() => {}); // api() already said what went wrong

  // R103: every row is clickable and goes to where the timer is set (a Settings section, a workflow, a tab).
  const open = (where: string) => {
    if (where === 'uncensor') {
      onOpen('models');
      setTimeout(() => window.dispatchEvent(new Event('hm:open-uncensor')), 0);
    } else if (where.startsWith('workflow:')) {
      window.dispatchEvent(new CustomEvent('hm:open-tab', { detail: 'canvas' }));
      setTimeout(() => window.dispatchEvent(new CustomEvent('hm:open-workflow', { detail: where.slice('workflow:'.length) })), 0);
    } else if (where.startsWith('chat:')) {
      const id = where.slice('chat:'.length);
      try {
        localStorage.setItem('hm.chatv2.current', JSON.stringify(id));
      } catch {}
      window.dispatchEvent(new CustomEvent('hm:open-chat', { detail: { id } }));
    } else if (where.startsWith('tab:')) window.dispatchEvent(new CustomEvent('hm:open-tab', { detail: where.slice(4) }));
    else if (where) onOpen(where);
  };

  return (
    <div className="space-y-4">
      <div className="card space-y-1">
        <h3 className="font-semibold">⏰ Timers</h3>
        <p className="text-xs text-slate-400">Everything HiveMind does by itself at set times, in one place (server time). Click a timer to go to where it is set.</p>
        {err && <p className="text-sm text-red-300">{err}</p>}
        {!rows && !err && <Loading className="text-sm text-slate-400" />}
      </div>
      {rows &&
        GROUPS.map(([kind, title]) => {
          const list = rows.filter((r) => r.kind === kind);
          if (!list.length) return null;
          return (
            <div key={kind} className="card space-y-2">
              <h4 className="text-sm font-semibold text-slate-300">{title}</h4>
              {list.map((r) => (
                <div key={r.id} className="flex flex-wrap items-start sm:flex-nowrap">
                <button
                  type="button"
                  disabled={!r.where}
                  onClick={() => open(r.where)}
                  title={r.where ? `Go to ${r.whereLabel}` : r.whereLabel}
                  className="flex w-full flex-wrap items-start gap-x-3 gap-y-1 rounded-md border border-transparent px-2 py-2 text-left text-sm hover:border-indigo-500/60 hover:bg-indigo-500/10 disabled:cursor-default disabled:hover:border-transparent disabled:hover:bg-transparent"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{r.name}</span>
                      <span className={`rounded px-1.5 text-xs ${r.on ? 'bg-emerald-900/50 text-emerald-300' : 'bg-[#21262d] text-slate-400'}`}>{r.on ? 'on' : 'off'}</span>
                      {r.on && r.open !== undefined && <span className={`text-xs ${r.open ? 'text-amber-300' : 'text-slate-500'}`}>{r.open ? '● open now' : 'closed now'}</span>}
                    </div>
                    <div className="text-xs text-slate-400">{r.what}</div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="font-mono text-sm">{r.when}</div>
                    <div className={`text-xs ${r.where ? 'text-indigo-300' : 'text-slate-500'}`}>{r.where ? `Change → ${r.whereLabel}` : r.whereLabel}</div>
                  </div>
                </button>
                {r.id.startsWith('plan:') && (
                  <div className="flex shrink-0 gap-1 self-center">
                    <button type="button" className="btn-ghost min-h-9 text-xs" onClick={() => void change(r, { method: 'PATCH', body: { enabled: !r.on } })}>
                      {r.on ? 'Turn off' : 'Turn on'}
                    </button>
                    <button type="button" className="btn-ghost min-h-9 text-xs" onClick={() => confirm(`Delete “${r.name}”?`) && void change(r, { method: 'DELETE' })}>
                      Delete
                    </button>
                  </div>
                )}
                </div>
              ))}
            </div>
          );
        })}
    </div>
  );
}
