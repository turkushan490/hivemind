// R334: what was used per chat, program and workflow, and what it would have cost with a paid model.
import type { UsageItem, UsageReport } from '@hivemind/shared';
import { useState } from 'react';
import { CountUp } from '../components/Motion';
import { useStored } from '../stored';
import { ComfyUsage } from './ComfyUsage';
import { DayChart, num, short, Tile } from './Stats';

type Price = UsageReport['compare'][number];
type Tokens = { input: number; output: number };
/** USD this many tokens cost with a paid model, without its discounts for repeated text. */
export const wouldCost = (t: Tokens, p: Pick<Price, 'input' | 'output'>) => (t.input * p.input + t.output * p.output) / 1e6;
export const euro = (v: number) => `${v < 0 ? '-' : ''}€${Math.abs(v) < 100 ? Math.abs(v).toFixed(2) : Math.round(Math.abs(v)).toLocaleString('en')}`;
const add = (list: (Tokens & { calls: number; cost?: number })[]) => list.reduce<{ input: number; output: number; calls: number; cost: number }>((a, b) => ({ input: a.input + b.input, output: a.output + b.output, calls: a.calls + b.calls, cost: a.cost + (b.cost ?? 0) }), { input: 0, output: 0, calls: 0, cost: 0 });
const ICON = { chat: '💬', hivebot: '🤖', api: '🔌', workflow: '🧩', own: '🌙' };

/** The programs behind the filter buttons: one button per name, whatever keys a program used. */
export const sources = (groups: UsageReport['groups']) => [...new Map(groups.filter((g) => g.kind !== 'own').map((g) => [`${g.kind}:${g.label}`, { id: `${g.kind}:${g.label}`, kind: g.kind, label: g.label }])).values()];

export function Usage({ u: whole }: { u: UsageReport }) {
  const [picked, setPicked] = useStored<string>('stats.source', '');
  const from = sources(whole.groups);
  // A program that was not used in this period has no button: then everything shows.
  const only = from.some((s) => s.id === picked) ? picked : '';
  const shown = only ? whole.groups.filter((g) => `${g.kind}:${g.label}` === only) : whole.groups;
  const u: UsageReport = only ? { ...whole, groups: shown, byDay: whole.byDay.map((d) => ({ day: d.day, ...add(shown.flatMap((g) => g.byDay).filter((x) => x.day === d.day)) })) } : whole;
  const [id, setId] = useStored('stats.compare', u.compare[0].id);
  const [open, setOpen] = useState('');
  const price = u.compare.find((c) => c.id === id) ?? u.compare[0];
  const eur = (usd: number) => usd * u.eurPerUsd;
  const groups = u.groups.map((g) => ({ ...g, sum: add(g.items) })).sort((a, b) => Number(a.kind === 'own') - Number(b.kind === 'own') || wouldCost(b.sum, price) - wouldCost(a.sum, price));
  const yours = groups.filter((g) => g.kind !== 'own');
  const all = add(yours.map((g) => g.sum));
  const worth = eur(wouldCost(all, price));
  const paid = eur(all.cost);
  const when = u.days === 1 ? 'today' : `in the last ${u.days === 365 ? 'year' : `${u.days} days`}`;
  const max = Math.max(...groups.map((g) => g.sum.input + g.sum.output), 1);
  return (
    <>
      {from.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show only">
          {[{ id: '', kind: undefined, label: 'Everything' }, ...from].map((s) => (
            <button key={s.id} className={`min-h-9 rounded-md border px-3 text-sm ${only === s.id ? 'border-indigo-400 bg-indigo-500/20 text-white' : 'border-[#30363d] text-slate-400 hover:text-white'}`} aria-pressed={only === s.id} onClick={() => setPicked(s.id)}>
              {s.kind && `${ICON[s.kind]} `}
              {s.label}
            </button>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label={`Saved ${when}`} value={<span className="text-emerald-300"><CountUp value={worth - paid} format={euro} /></span>} note={`compared with ${price.label}`} />
        <Tile label="Really paid" value={<CountUp value={paid} format={euro} />} note="for paid models, without electricity" />
        <Tile label="Tokens in / out" value={`${num(all.input)} / ${num(all.output)}`} note="read / written by the AI" />
        <Tile label="AI calls" value={num(all.calls)} />
      </div>
      <ComfyUsage r={whole.comfy} when={when} />
      <label className="flex flex-wrap items-center gap-2 text-sm text-slate-400">
        Compare the tokens with
        <select className="input w-auto max-w-full" value={price.id} onChange={(e) => setId(e.target.value)}>
          {u.compare.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label} (${c.input} in / ${c.output} out per 1M tokens)
            </option>
          ))}
        </select>
        <span className="text-xs text-slate-500">An estimate at list price: with the discount for repeated text it would be less.</span>
      </label>

      <section className="card space-y-2">
        <h3 className="font-semibold">The same work with another model</h3>
        <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {u.compare.map((c) => (
            <div key={c.id} className="flex justify-between gap-2">
              <span className="truncate text-slate-400" title={c.label}>{c.label}</span>
              <span className="tabular-nums text-slate-200">{euro(eur(wouldCost(all, c)))}</span>
            </div>
          ))}
        </div>
        <p className="text-xs text-slate-500">Only tokens count here: pictures and 3D are counted above, voice is not.</p>
      </section>

      <section className="card space-y-2">
        <h3 className="font-semibold">Who used the most</h3>
        {groups.length === 0 && <p className="text-sm text-slate-500">Nothing used {when} yet.</p>}
        {groups.map((g) => (
          <div key={g.key} className="border-t border-[#30363d] first-of-type:border-0">
            <button className="w-full py-2 text-left" aria-expanded={open === g.key} onClick={() => setOpen(open === g.key ? '' : g.key)}>
              <Line
                label={`${ICON[g.kind]} ${g.label}`}
                sub={[g.apiKey && `API key "${g.apiKey}"`, `${num(g.sum.calls)} call${g.sum.calls === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
                t={g.sum}
                money={g.kind === 'own' ? 'not counted' : euro(eur(wouldCost(g.sum, price)))}
                arrow={open === g.key ? '▾' : '▸'}
              />
              <div className="hm-bar-in mt-1 h-1.5 rounded-full bg-indigo-400" style={{ width: `${Math.max(1, ((g.sum.input + g.sum.output) / max) * 100)}%` }} />
            </button>
            {open === g.key && (
              <div className="mb-2 ml-3 border-l border-[#30363d] pl-3">
                {g.items.map((i) => (
                  <Item key={i.key} i={i} money={(t) => euro(eur(wouldCost(t, price)))} />
                ))}
              </div>
            )}
          </div>
        ))}
      </section>

      {u.days > 1 && (
        <section className="card space-y-2">
          <h3 className="font-semibold">Saved per day</h3>
          <DayChart days={u.byDay.map((d) => ({ day: d.day, cost: Math.max(0, eur(wouldCost(d, price) - d.cost)), tokens: d.input + d.output, count: d.calls }))} label="Saved per day" money={euro} unit="call" empty="Nothing used in this period yet." />
        </section>
      )}
    </>
  );
}

/** One chat, program chat or workflow; opens to its models. */
function Item({ i, money }: { i: UsageItem; money: (t: Tokens) => string }) {
  return (
    <details className="border-t border-[#30363d] py-1.5 first:border-0">
      <summary className="cursor-pointer list-none">
        <Line label={i.label} sub={`${i.last ? new Date(i.last).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''} · ${num(i.calls)} call${i.calls === 1 ? '' : 's'}`} t={i} money={money(i)} />
      </summary>
      <div className="mt-1 space-y-1 pl-3 text-xs text-slate-400">
        {i.models.map((m) => (
          <div key={m.model} className="flex justify-between gap-3">
            <span className="truncate" title={m.model}>
              {short(m.model)} · {num(m.calls)}×
            </span>
            <span className="shrink-0 tabular-nums">
              {num(m.input)} in / {num(m.output)} out · {money(m)}
            </span>
          </div>
        ))}
        {i.link && (
          <a className="text-indigo-300 hover:underline" href={i.link}>
            Open this chat
          </a>
        )}
      </div>
    </details>
  );
}

const Line = ({ label, sub, t, money, arrow }: { label: string; sub: string; t: Tokens; money: string; arrow?: string }) => (
  <div className="flex items-start justify-between gap-3 text-sm">
    <div className="min-w-0">
      <div className="truncate text-slate-200" title={label}>
        {arrow && <span className="mr-1 text-slate-500">{arrow}</span>}
        {label}
      </div>
      <div className="text-xs text-slate-500">{sub}</div>
    </div>
    <div className="shrink-0 text-right tabular-nums">
      <div className="text-slate-200">{money}</div>
      <div className="text-xs text-slate-500">{num(t.input + t.output)} tokens</div>
    </div>
  </div>
);
