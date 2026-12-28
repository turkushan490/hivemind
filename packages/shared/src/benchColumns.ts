// R303: the columns of the Model test's list a user can switch on, and what the server remembers of that choice.

export const BENCH_COLUMNS = ['score', 'code', 'tools', 'memory', 'chat', 'planning', 'decisions', 'instructions', 'prompts', 'vision', 'build3d', 'check3d', 'agent', 'privacy', 'size', 'speed', 'read', 'load', 'place', 'at'] as const;
export type BenchColumn = (typeof BENCH_COLUMNS)[number];
export type BenchColumnLevel = 'all' | 'easy' | 'normal' | 'hard';

/** What one kind of device shows: the columns in their order, and the level of the score columns. */
export interface BenchView {
  cols: BenchColumn[];
  level: BenchColumnLevel;
}
export interface BenchSet {
  name: string;
  cols: BenchColumn[];
}
/** Per user. The PC and the phone each have their own view; the own sets are for both. */
export interface BenchColumnPrefs {
  pc?: BenchView;
  phone?: BenchView;
  sets: BenchSet[];
}

export const MAX_BENCH_SETS = 20;
const LEVELS = ['all', 'easy', 'normal', 'hard'];
const colsOf = (x: unknown): BenchColumn[] => (Array.isArray(x) ? [...new Set(x.filter((c): c is BenchColumn => (BENCH_COLUMNS as readonly unknown[]).includes(c)))] : []);
const viewOf = (x: unknown): BenchView | undefined => {
  if (!x || typeof x !== 'object' || !Array.isArray((x as BenchView).cols)) return undefined;
  const v = x as BenchView;
  return { cols: colsOf(v.cols), level: LEVELS.includes(v.level) ? v.level : 'all' };
};

/** `change` over `now`: only what is sent changes, and only known columns, levels and usable names stay. */
export function mergeBenchPrefs(now: unknown, change: unknown): BenchColumnPrefs {
  const a = (now && typeof now === 'object' ? now : {}) as Partial<BenchColumnPrefs>;
  const b = (change && typeof change === 'object' ? change : {}) as Partial<BenchColumnPrefs>;
  const pc = viewOf(b.pc) ?? viewOf(a.pc);
  const phone = viewOf(b.phone) ?? viewOf(a.phone);
  const byName = new Map<string, BenchSet>();
  for (const s of (Array.isArray(b.sets) ? b.sets : Array.isArray(a.sets) ? a.sets : []) as unknown[]) {
    const name = String((s as BenchSet | null)?.name ?? '').trim().slice(0, 40);
    const cols = colsOf((s as BenchSet | null)?.cols);
    if (name && cols.length) byName.set(name, { name, cols });
  }
  return { ...(pc && { pc }), ...(phone && { phone }), sets: [...byName.values()].slice(0, MAX_BENCH_SETS) };
}
