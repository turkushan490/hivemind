// R356: what ComfyUI made on the own graphics card, for whom, and what that saved.
import type { ComfyUsage as Report } from '@hivemind/shared';
import { useState } from 'react';
import { num, Tile } from './Stats';
import { euro } from './Usage';

export function ComfyUsage({ r, when }: { r: Report; when: string }) {
  const [source, setSource] = useState<string>('');

  if (!r.rows.length) return null;

  const sources = Array.from(new Set(r.rows.map((x) => x.source)));
  const showAll = !sources.some((s) => s === source);
  const rows = showAll ? r.rows : r.rows.filter((x) => x.source === source);

  const totalWorthEur = rows.reduce((s, x) => s + x.worth, 0) * r.eurPerUsd;
  const hours = rows.reduce((s, x) => s + x.ms, 0) / 3_600_000;
  const kwhCost = hours * (r.watts / 1000) * r.kwh;
  const profit = totalWorthEur - kwhCost;

  const made = (kind: string) => rows.reduce((s, x) => s + (x.kind === kind ? x.made : 0), 0);

  const kindLabels: Record<string, string> = {
    picture: 'Pictures',
    cutout: 'Cutouts',
    model3d: '3D models',
    video: 'Videos',
    music: 'Music',
    other: 'Other',
  };

  const sourceLabels: Record<string, string> = {
    chat: '💬 HiveMind chats',
    hivebot: '🤖 HiveBot',
    api: '🔌 API jobs',
    workflow: '🧩 Workflows',
    through: '🎨 ComfyUI through HiveMind',
    direct: '↗️ Straight to ComfyUI',
  };

  const others = [['model3d', '3D model', '3D models'], ['cutout', 'cutout', 'cutouts'], ['video', 'video', 'videos'], ['music', 'song', 'songs']]
    .filter(([k]) => made(k))
    .map(([k, one, more]) => `${num(made(k))} ${made(k) === 1 ? one : more}`)
    .join(' · ');

  return (
    <section className="space-y-3">
      <h3 className="font-semibold">Pictures, 3D and music on your own card</h3>

      {sources.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show only">
          <button
            className={`min-h-9 rounded-md border px-3 text-sm ${showAll ? 'border-indigo-400 bg-indigo-500/20 text-white' : 'border-[#30363d] text-slate-400 hover:text-white'}`}
            aria-pressed={showAll}
            onClick={() => setSource('')}
          >
            Everything
          </button>
          {sources.map((s) => (
            <button
              key={s}
              className={`min-h-9 rounded-md border px-3 text-sm ${source === s ? 'border-indigo-400 bg-indigo-500/20 text-white' : 'border-[#30363d] text-slate-400 hover:text-white'}`}
              aria-pressed={source === s}
              onClick={() => setSource(s)}
            >
              {sourceLabels[s] || s}
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label={`Profit ${when}`} value={<span className="text-emerald-300">{euro(profit)}</span>} note="online price minus electricity" />
        <Tile label="Online it would cost" value={euro(totalWorthEur)} note="at list price" />
        <Tile label="Electricity" value={euro(kwhCost)} note={`${hours.toFixed(1)} hours at ${r.watts} W, ${euro(r.kwh)} per kWh`} />
        <Tile label="Pictures made" value={num(made('picture'))} note={others} />
      </div>

      <section className="card space-y-2">
        <h4 className="text-sm font-semibold">What made it</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="py-1 pr-3 font-medium">What</th>
                <th className="py-1 pr-3 font-medium">Model</th>
                <th className="py-1 pr-3 font-medium">From</th>
                <th className="py-1 pr-3 text-right font-medium">Made</th>
                <th className="py-1 pr-3 text-right font-medium">Time each</th>
                <th className="py-1 pr-3 font-medium text-right">Online</th>
              </tr>
            </thead>
            <tbody>
              {[...rows]
                .sort((a, b) => b.worth - a.worth || b.ms - a.ms)
                .map((row, i) => {
                  const avgMs = row.jobs > 0 ? row.ms / row.jobs : 0;
                  const timeStr = avgMs < 60_000
                    ? `${Math.round(avgMs / 1000)} s`
                    : `${(avgMs / 60_000).toFixed(1)} min`;
                  return (
                    <tr key={i} className="border-t border-[#30363d]">
                      <td className="py-1.5 pr-3">{kindLabels[row.kind] || row.kind}</td>
                      <td className="max-w-48 truncate py-1.5 pr-3" title={row.model || undefined}>{row.model || '–'}</td>
                      <td className="py-1.5 pr-3">{sourceLabels[row.source].replace(/^\S+ /, '')}{row.name ? ` · ${row.name}` : ''}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">
                        {num(row.made)}
                        {row.failed > 0 && <span className="ml-1 text-amber-300">({row.failed} failed)</span>}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{timeStr}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{row.worth > 0 ? euro(row.worth * r.eurPerUsd) : '–'}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-xs text-slate-500">
        An estimate: ${r.price.picture} a picture, ${r.price.cutout} a cutout and ${r.price.model3d} a 3D model online. Music and video have no price here yet.
        {r.since && (
          <>
            {' '}Counted since {new Date(r.since).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.
          </>
        )}
      </p>
    </section>
  );
}
