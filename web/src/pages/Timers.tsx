import { useEffect, useState } from 'react';
import { api } from '../api';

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
  kind: 'window' | 'daily' | 'job' | 'background';
}

const GROUPS: [TimerRow['kind'], string][] = [
  ['window', 'Time windows'],
  ['daily', 'Every day at a set time'],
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

  const open = (where: string) => {
    if (where === 'uncensor') {
      onOpen('models');
      setTimeout(() => window.dispatchEvent(new Event('hm:open-uncensor')), 0);
    } else if (where && !where.startsWith('workflow:')) onOpen(where);
  };

  return (
    <div className="space-y-4">
      <div className="card space-y-1">
        <h3 className="font-semibold">⏰ Timers</h3>
        <p className="text-xs text-slate-400">Everything HiveMind does by itself at set times, in one place (server time). Click “Change” to go to where each is set.</p>
        {err && <p className="text-sm text-red-300">{err}</p>}
        {!rows && !err && <p className="text-sm text-slate-400">Loading…</p>}
      </div>
      {rows &&
        GROUPS.map(([kind, title]) => {
          const list = rows.filter((r) => r.kind === kind);
          if (!list.length) return null;
          return (
            <div key={kind} className="card space-y-2">
              <h4 className="text-sm font-semibold text-slate-300">{title}</h4>
              {list.map((r) => (
                <div key={r.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 border-t border-[#30363d] pt-2 text-sm first:border-t-0 first:pt-0">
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
                    {r.where && !r.where.startsWith('workflow:') ? (
                      <button className="text-xs text-indigo-300 hover:underline" onClick={() => open(r.where)} title={r.whereLabel}>
                        Change → {r.whereLabel}
                      </button>
                    ) : (
                      <div className="text-xs text-slate-500">{r.where ? `Change: ${r.whereLabel}` : r.whereLabel}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          );
        })}
    </div>
  );
}
