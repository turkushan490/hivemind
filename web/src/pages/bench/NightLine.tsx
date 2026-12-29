// R176: the nights in one glance, at the top of the Model test page: what last night did, what is left, tonight's times.
import type { Night } from './types';

const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;

/** The lines, as plain text (counts only). */
export function nightText(r: Night): string[] {
  const out: string[] = [];
  const t = r.tonight;
  const agent = r.agent ? (r.agent.error ? 'agent test stopped by an error' : `agent test ${r.agent.passed} of ${r.agent.total}${r.agent.finished ? '' : ` (${r.agent.done} done, goes on next night)`}`) : '';
  if (r.bench || r.agent) out.push(`${t.open ? 'Tonight so far' : 'Last night'}: ${[r.bench?.nothing ? 'nothing new to test, so no model was tested' : r.bench ? `${n(r.bench.tested, 'model')} tested` : 'no models tested', agent || (t.open ? '' : 'no agent test')].filter(Boolean).join(', ')}.`);
  else if (r.known && !t.open) out.push('Last night: no tests ran.');
  if (r.left) out.push(`${n(r.left, 'model')} with something never tested${t.benchOn && r.nightsLeft ? `: about ${n(r.nightsLeft, 'night')} left` : ''}.`);
  else if (t.benchOn) out.push('Every model is tested: the night test has nothing to do.');
  const parts = [t.benchOn ? `${t.agentOn && t.agentMin > 0 ? `models until ${t.testsEndText}` : 'models'} (the fastest first, at most ${t.modelMin} minutes each)` : '', t.agentOn && (t.agentMin > 0 || !t.open) ? (t.benchOn ? 'then the agent test' : 'agent test') : ''].filter(Boolean);
  out.push(t.benchOn || t.agentOn ? `Every night ${t.from}–${t.to}${parts.length ? `: ${parts.join(', ')}` : ''}.` : 'The nightly tests are off.');
  return out;
}

export function NightLine({ n: r }: { n?: Night | null }) {
  if (!r) return null;
  return <p className="mt-1 text-sm text-slate-300">🌙 {nightText(r).join(' ')}</p>;
}
