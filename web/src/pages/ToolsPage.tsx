import { useEffect, useState } from 'react';
import { api } from '../api';
import { Loading } from '../components/Motion';

/** One tool (GET /api/chat-tools). */
export interface ToolRow {
  name: string;
  about: string;
  group: string;
  needs?: string;
  on: boolean;
  fixed?: boolean;
}

/** The rows that fit the search and the filter, by group in the server's order. */
export function groupTools(rows: ToolRow[], find: string, only: 'all' | 'off' | 'needs'): [string, ToolRow[]][] {
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const out = new Map<string, ToolRow[]>();
  for (const r of rows) {
    const text = `${r.name.replace(/_/g, ' ')} ${r.name} ${r.about} ${r.group} ${r.needs ?? ''}`.toLowerCase();
    if (!words.every((w) => text.includes(w)) || (only === 'off' && r.on) || (only === 'needs' && !r.needs)) continue;
    out.set(r.group, [...(out.get(r.group) ?? []), r]);
  }
  return [...out];
}

/** R294: the Tools tab: everything the chat can do, each with an on/off switch. */
export function ToolsPage({ active }: { active: boolean }) {
  const [rows, setRows] = useState<ToolRow[]>();
  const [err, setErr] = useState<string>();
  const [find, setFind] = useState('');
  const [only, setOnly] = useState<'all' | 'off' | 'needs'>('all');
  useEffect(() => {
    if (active) api<{ tools: ToolRow[] }>('/api/chat-tools', { quiet: true }).then((r) => (setRows(r.tools), setErr(undefined)), (e: Error) => setErr(e.message));
  }, [active]);
  const send = (path: string, method: string, body?: unknown) => api<{ tools: ToolRow[] }>(path, { method, body }).then((r) => setRows(r.tools)).catch(() => {}); // api() said what went wrong
  const on = rows?.filter((r) => r.on).length ?? 0;
  const groups = groupTools(rows ?? [], find, only);
  return (
    <div className="space-y-3">
      <div className="card space-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="font-semibold">Tools</h2>
          {rows && (
            <span className="text-sm text-slate-300">
              {rows.length} tools, {on} on
            </span>
          )}
          {rows && on < rows.length && (
            <button className="btn-ghost ml-auto min-h-9 text-xs" onClick={() => void send('/api/chat-tools/all-on', 'POST')}>
              Turn all on
            </button>
          )}
        </div>
        <p className="text-xs text-slate-400">What the chat can do for you. It picks a tool by itself. A tool you turn off is never used, from your next message on.</p>
        <div className="flex flex-wrap gap-2">
          <input className="input min-h-10 min-w-0 flex-1 basis-48" placeholder="Search a tool" aria-label="Search a tool" value={find} onChange={(e) => setFind(e.target.value)} />
          <div className="flex gap-1" role="group" aria-label="Show">
            {(['all', 'off', 'needs'] as const).map((k) => (
              <button key={k} aria-pressed={only === k} className={`min-h-10 rounded-md px-3 text-xs ${only === k ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`} onClick={() => setOnly(k)}>
                {k === 'all' ? 'All' : k === 'off' ? 'Off' : 'Needs something'}
              </button>
            ))}
          </div>
        </div>
        {err && <p className="text-sm text-red-300">{err}</p>}
        {!rows && !err && <Loading className="text-sm text-slate-400" />}
        {rows && !groups.length && <p className="text-sm text-slate-400">Nothing found.</p>}
      </div>
      {groups.map(([group, list]) => (
        <div key={group} className="card">
          <h3 className="mb-1 text-sm font-semibold text-slate-300">
            {group} <span className="font-normal text-slate-500">{list.length}</span>
          </h3>
          <div className="grid gap-x-6 lg:grid-cols-2">
            {list.map((r) => (
              <label key={r.name} className={`flex min-h-11 items-start gap-3 border-t border-[#21262d] py-2 text-sm ${r.fixed ? '' : 'cursor-pointer'}`}>
                <input type="checkbox" role="switch" className="mt-1 h-5 w-5 shrink-0" checked={r.on} disabled={r.fixed} aria-label={`${r.name}: ${r.on ? 'on' : 'off'}`} onChange={() => void send(`/api/chat-tools/${r.name}`, 'PUT', { on: !r.on })} />
                <span className={`min-w-0 flex-1 ${r.on ? '' : 'opacity-60'}`}>
                  <span className="block break-words text-slate-200">{r.about}</span>
                  <span className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                    <span className="font-mono break-all">{r.name}</span>
                    {r.needs && <span className="rounded bg-amber-500/15 px-1.5 text-amber-300">Needs {r.needs}</span>}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
