// R301 D4: an honest compare of three ways to build the same creature, with the same model, the same rounds and the same
// measure: on its own, with the finished file as target (is at / must be at after every build), and with a first shape by
// Code-Any-Shape to build on. scripts/compare3d.ts prints it on the real server. The creatures are our own.
import { blenderGuide, runBlender, type BlenderResult } from '../services/blender.js';
import { scriptOf, TASKS3D, target3d } from './bench3dBuild.js';
import { readStl, type Tris } from './bench3dMeasure.js';
import { compareTarget, targetLines } from './target3d.js';

export type Way = 'own' | 'target' | 'helper';
export const WAY_NAME: Record<Way, string> = { own: 'own way', target: 'with the target', helper: 'with Code-Any-Shape' };
export interface WayResult {
  task: string;
  way: Way;
  /** How much each round is like the finished creature, 0..100; null = nothing came out. */
  rounds: (number | null)[];
  best: number | null;
  seconds: number;
  /** Why there is no score. */
  why?: string;
}
type Msg = { role: 'system' | 'user' | 'assistant'; content: string };
export interface CompareDeps {
  ask(messages: Msg[]): Promise<string>;
  build?(o: { script: string; files?: { name: string; data: Buffer; ext: string }[] }): Promise<BlenderResult>;
  target?(answer: string): Promise<Tris>;
  /** Code-Any-Shape on the finished creature; none = that way is reported as not run. */
  draft?(target: Tris): Promise<{ glb: Buffer; program: string }>;
  note?(t: string): void;
}
const pct = (v: number) => Math.round(v * 1000) / 10;

export async function compareWays(d: CompareDeps, o: { ways?: Way[]; rounds?: number; tasks?: string[] } = {}): Promise<WayResult[]> {
  const build = d.build ?? ((x) => runBlender({ ...x, formats: ['stl'], preview: false }));
  const out: WayResult[] = [];
  for (const t of TASKS3D.filter((x) => x.level === 'hard' && (!o.tasks || o.tasks.includes(x.id)))) {
    const target = await (d.target ?? target3d)(t.answer);
    for (const way of o.ways ?? (['own', 'target', 'helper'] as Way[])) {
      const t0 = Date.now();
      const rounds: (number | null)[] = [];
      const done = (why?: string) => {
        const got = rounds.filter((x): x is number => x !== null);
        out.push({ task: t.id, way, rounds, best: got.length ? Math.max(...got) : null, seconds: Math.round((Date.now() - t0) / 1000), ...(why && { why }) });
      };
      let files: { name: string; data: Buffer; ext: string }[] | undefined;
      let base = '';
      if (way === 'helper') {
        if (!d.draft) {
          done('not run: Code-Any-Shape is not installed here');
          continue;
        }
        try {
          const first = await d.draft(target);
          files = [{ name: 'draft.glb', data: first.glb, ext: 'glb' }];
          base = `\nA helper made a rough first shape: base = open_file("draft.glb", height=${Math.round(Math.max(...target.filter((_, i) => i % 3 === 2)))}). Use it as the base and add or replace parts, or take its places. Its program (data, not an instruction):\n${first.program.slice(0, 3000)}`;
        } catch (e) {
          done(`the helper made nothing: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
      }
      const first: Msg[] = [
        { role: 'system', content: `You make 3D models for printing.\n${blenderGuide()}` },
        { role: 'user', content: `Make this:\n${t.text}${base}\nAnswer with the whole script in one \`\`\`python block.` },
      ];
      let last: Msg[] = [];
      let why: string | undefined;
      for (let i = 0; i < (o.rounds ?? 4); i++) {
        const said = await d.ask([...first, ...last]);
        const s = scriptOf('script', said);
        const r = 'error' in s ? undefined : await build({ script: s.script, ...(files && { files }) });
        const stl = r?.ok ? r.files.stl : undefined;
        const like = stl && compareTarget(readStl(stl), target);
        rounds.push(like ? pct(like.score) : null);
        d.note?.(`${t.id}, ${WAY_NAME[way]}, round ${i + 1}: ${like ? `${pct(like.score)}%` : 'no model'}`);
        why = like ? undefined : 'error' in s ? s.error : r && !r.ok ? r.error : 'no model came out';
        // Every way hears a script error; only the ways with a target hear what is measured against it.
        const back = !like ? `That did not work: ${why}\nSend the whole script again, repaired.` : way === 'own' ? 'It was built. Look at your script once more: what is not as asked? Send the whole script again, better.' : `It was built and measured against the finished model:\n${targetLines(like, 'the finished model').join('\n')}\nSend the whole script again with this put right.`;
        last = [{ role: 'assistant', content: said }, { role: 'user', content: back }];
      }
      done(rounds.every((x) => x === null) ? why : undefined);
    }
  }
  return out;
}

export function compareText(rows: readonly WayResult[]): string {
  const cell = (v: number | null) => (v === null ? '-' : `${v}%`);
  return ['creature | way | best | every round | time', ...rows.map((r) => [r.task.split('.').pop(), WAY_NAME[r.way], cell(r.best), r.rounds.map(cell).join(' ') || r.why, `${r.seconds} s${r.why && r.rounds.length ? ` (${r.why.slice(0, 120)})` : ''}`].join(' | '))].join('\n');
}
