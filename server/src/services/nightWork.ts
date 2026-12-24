// H13 — Night work on Tower: when the GPU is quiet (00:00–06:00), sort the memory, write Jarvis's fix list, and train,
// each as a background priority-100 job, then leave a morning report. "Run the night work now" starts it at once.
import { db, getSetting, setSetting } from '../db/index.js';
import { activeRuns, busyRunCount, runEnded, startRun } from '../events/runs.js';
import { logError } from '../errors.js';
import { appendLog } from '../logfile.js';
import * as memFiles from './memoryFiles.js';
import { memoryFor } from './memory.js';
import type { User } from '../api/auth.js';

export interface NightWorkSettings {
  enabled: boolean;
  /** The canvas (id or name) that sorts/merges the memory, and the one that does training reflection. Optional. */
  memorySortCanvas?: string;
  trainingCanvas?: string;
  /** The window it may run in (local hours); default 00:00–06:00. */
  fromHour: number;
  toHour: number;
  /** Set when enabled: whose memory/providers the jobs run as (an admin). */
  ownerId?: string;
}

const KEY = 'night-work';
export const DEFAULT_NIGHT: NightWorkSettings = { enabled: false, fromHour: 0, toHour: 6 };

export function nightSettings(): NightWorkSettings {
  try {
    return { ...DEFAULT_NIGHT, ...(JSON.parse(getSetting(KEY) ?? '{}') as Partial<NightWorkSettings>) };
  } catch {
    return { ...DEFAULT_NIGHT };
  }
}
export function saveNightSettings(patch: Partial<NightWorkSettings>, ownerId?: string): NightWorkSettings {
  const next = { ...nightSettings(), ...patch };
  next.fromHour = Math.max(0, Math.min(23, Math.round(next.fromHour)));
  next.toHour = Math.max(1, Math.min(24, Math.round(next.toHour)));
  if (next.enabled && ownerId) next.ownerId = ownerId;
  setSetting(KEY, JSON.stringify(next));
  return next;
}

/** The admin the night work runs as: the configured owner, else the first admin. */
function owner(s: NightWorkSettings): User | undefined {
  const id = s.ownerId;
  const row = (id ? db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) : db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get()) as User | undefined;
  return row;
}

/**
 * True while the GPU is likely busy (a run is going). Night work then waits for the next hour. An agent job the owner
 * paused, or one waiting for his answer or for the GPU, doesn't count (H37.10): else the night work never runs.
 */
const gpuBusy = () => busyRunCount() > 0;

/**
 * H37.10: the workflows the characters made today (hivebot-ws-*) are written into their memory and deleted, so they can
 * be pulled back later: characters/<c>/workflows/<id>.md (what it was for, its graph, its last runs) and a line in
 * characters/<c>/workflows/index.md. Never hidden workflows; never one that is running right now.
 */
export function archiveWorkspaces(user: User): string {
  const rows = db
    .prepare("SELECT id, name, graph, updated_at, created_at FROM canvases WHERE owner_id = ? AND id LIKE 'hivebot-ws-%' AND hidden = 0 ORDER BY id")
    .all(user.id) as { id: string; name: string; graph: string; updated_at: string; created_at: string }[];
  const busy = new Set(activeRuns(user).map((r) => r.canvasId).filter(Boolean));
  let n = 0;
  let kept = 0;
  const day = new Date().toISOString().slice(0, 10);
  for (const r of rows) {
    if (busy.has(r.id)) {
      kept++;
      continue;
    }
    const character = /^hivebot-ws-([a-z0-9]+)-/.exec(r.id)?.[1];
    if (!character) continue;
    const runs = db
      .prepare('SELECT id, started_at, status, question, final, events FROM runs WHERE canvas_id = ? ORDER BY started_at DESC LIMIT 5')
      .all(r.id) as { id: string; started_at: string; status: string; question: string | null; final: string | null; events: string | null }[];
    const runLines = runs.flatMap((x) => {
      let errors: string[] = [];
      try {
        errors = (JSON.parse(x.events ?? '[]') as { type: string; nodeId?: string; error?: string }[])
          .filter((e) => e.type === 'error' && e.error && e.error !== 'All inputs failed')
          .slice(0, 5)
          .map((e) => `  - error${e.nodeId ? ` in ${e.nodeId}` : ''}: ${e.error}`);
      } catch {}
      return [
        `- ${x.started_at} · ${x.status} · question: ${(x.question ?? '').replace(/\s+/g, ' ').slice(0, 200)}`,
        ...errors,
        ...(x.final ? [`  - answer: ${x.final.replace(/\s+/g, ' ').slice(0, 600)}`] : []),
      ];
    });
    const last = runs[0];
    const md = [
      `# ${r.name}`,
      '',
      `Workflow \`${r.id}\` made by ${character} (made ${r.created_at}, last changed ${r.updated_at}). Archived by the night work on ${day}; to use it again, build it from the graph below.`,
      '',
      '## Last runs',
      ...(runLines.length ? runLines : ['- never ran']),
      '',
      '## The graph',
      '```json',
      r.graph,
      '```',
    ].join('\n');
    try {
      memFiles.write(user.id, `characters/${character}/workflows/${r.id}.md`, md, { by: 'night' });
      memFiles.write(user.id, `characters/${character}/workflows/index.md`, `- [${r.name}](${r.id}.md) · ${day} · ${last ? `last run ${last.status}` : 'never ran'}\n`, { by: 'night', mode: 'append' });
      db.prepare('DELETE FROM canvases WHERE id = ? AND owner_id = ?').run(r.id, user.id);
      appendLog('server', `Night work: archived ${r.id} ("${r.name}") to characters/${character}/workflows/`);
      n++;
    } catch (err) {
      logError({ source: 'server', message: `Night work: could not archive ${r.id}: ${(err as Error).message}` });
    }
  }
  return `Workflows: ${n} archived into memory${kept ? `, ${kept} kept (running)` : ''}`;
}

/** Jarvis's fix list from the last 24 h: Problems, failed runs, and the robot's log digest → characters/jarvis/fix-next-update.md. */
function writeFixList(ownerId: string): string {
  const problems = db.prepare("SELECT at, source, message FROM error_log WHERE at > datetime('now','-1 day') ORDER BY id DESC LIMIT 100").all() as { at: string; source: string; message: string }[];
  const failed = db.prepare("SELECT started_at, question, final FROM runs WHERE status = 'error' AND started_at > datetime('now','-1 day') ORDER BY started_at DESC LIMIT 50").all() as { started_at: string; question: string }[];
  // The robot's daily log digest (it writes it to the memory key "hivebot-log-digest").
  let digest = '';
  try {
    digest = memoryFor(ownerId).recall('hivebot-log-digest', 3).map((m) => `- ${m.text}`).join('\n');
  } catch {}
  const lines = [
    `# Fix next update`,
    `Written by the night work on ${new Date().toISOString().slice(0, 16).replace('T', ' ')}. The last 24 hours.`,
    '',
    `## Problems (${problems.length})`,
    ...problems.slice(0, 50).map((p) => `- [${p.source}] ${p.message} (${p.at})`),
    '',
    `## Failed runs (${failed.length})`,
    ...failed.map((r) => `- ${r.question?.slice(0, 120) ?? '(no question)'} (${r.started_at})`),
    ...(digest ? ['', '## From the robot log digest', digest.trim()] : []),
  ];
  const text = lines.join('\n');
  memFiles.write(ownerId, 'characters/jarvis/fix-next-update.md', text, { by: 'night' });
  return `Fix list: ${problems.length} problems, ${failed.length} failed runs`;
}

/** Starts a configured canvas (id or name) as a priority-100 background job and waits for it (up to 55 min). */
async function runCanvasJob(user: User, canvas: string, question: string): Promise<string> {
  const runs = await import('../api/runs.js');
  const providers = await import('../api/providers.js');
  const row = runs.canvasFor(user, canvas) ?? runs.canvasesFor(user).find((r) => r.name === canvas);
  if (!row) return `skipped: no canvas "${canvas}"`;
  // H14.8: never a second run of the same canvas on top of one that is still going.
  const busy = activeRuns(user).find((r) => r.canvasId === row.id);
  if (busy) return `skipped: "${row.name}" is still running (run ${busy.runId})`;
  const runId = startRun({
    ownerId: user.id,
    user,
    canvasId: row.id,
    graph: JSON.parse(row.graph),
    question,
    resolve: providers.resolverFor(user),
    freeGpu: providers.gpuFreerFor(user),
    training: providers.trainingFor(user),
    source: 'Night',
    priority: 100,
    timeLimitMin: 55,
  });
  const done = await runEnded(runId, 55 * 60_000);
  return done ? `ran "${row.name}" (run ${runId})` : `"${row.name}" still running (run ${runId})`;
}

let running = false;

/** Runs the night work now: fix list, memory sort, training — then a morning report. Returns a summary. */
export async function runNightWork(reason: string): Promise<{ ran: string[]; skipped: string[] }> {
  const s = nightSettings();
  const user = owner(s);
  if (!user) return { ran: [], skipped: ['no admin user to run as'] };
  if (running) return { ran: [], skipped: ['already running'] };
  running = true;
  // H14.8: a run asked for by hand counts as tonight's, so the scheduled one doesn't run on top of it.
  lastRunDay = nightOf(new Date());
  const ran: string[] = [];
  const skipped: string[] = [];
  appendLog('server', `Night work started (${reason})`);
  try {
    try {
      ran.push(writeFixList(user.id));
    } catch (err) {
      skipped.push(`fix list: ${(err as Error).message}`);
    }
    // Before the memory sort, so the sort sees the archived workflows too.
    try {
      ran.push(archiveWorkspaces(user));
    } catch (err) {
      skipped.push(`workflows archive: ${(err as Error).message}`);
    }
    if (s.memorySortCanvas) ran.push(`memory sort — ${await runCanvasJob(user, s.memorySortCanvas, 'Sort and merge the memory: merge duplicate topics, move files into logical folders, rewrite index.md. Never delete facts.').catch((e) => `failed: ${(e as Error).message}`)}`);
    else skipped.push('memory sort: no canvas set');
    if (s.trainingCanvas) ran.push(`training — ${await runCanvasJob(user, s.trainingCanvas, 'Nightly training: each character reflects on the day and fine-tunes when there are new examples.').catch((e) => `failed: ${(e as Error).message}`)}`);
    else skipped.push('training: no canvas set');
  } finally {
    running = false;
  }
  // Morning report (proof of what ran / was skipped and why).
  const report = [`# Night work — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, `Started: ${reason}`, '', '## Ran', ...ran.map((r) => `- ${r}`), '', '## Skipped', ...skipped.map((r) => `- ${r}`)].join('\n');
  try {
    memFiles.write(user.id, 'characters/jarvis/night-report.md', report, { by: 'night' });
  } catch {}
  appendLog('server', `Night work done: ran ${ran.length}, skipped ${skipped.length}`);
  return { ran, skipped };
}

/** Is this moment inside the night window (fromHour–toHour, local time)? */
export function inNightWindow(d = new Date(), s = nightSettings()): boolean {
  const h = d.getHours();
  return s.fromHour <= s.toHour ? h >= s.fromHour && h < s.toHour : h >= s.fromHour || h < s.toHour;
}

/** H22: a block marked "at night" waits here until the night window opens (checked every minute). */
export async function waitForNight(signal?: AbortSignal, onWait?: (note: string) => void): Promise<void> {
  const s = nightSettings();
  if (inNightWindow(new Date(), s)) return;
  onWait?.(`Waiting for the night (${String(s.fromHour).padStart(2, '0')}:00–${String(s.toHour).padStart(2, '0')}:00) so the GPU stays free in the day`);
  while (!inNightWindow()) {
    if (signal?.aborted) throw new Error('Cancelled');
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

let lastRunDay = '';
/** The night a moment belongs to: before noon counts as the night that began the evening before (local time). */
export const nightOf = (d: Date) => {
  const n = new Date(d.getTime() - 12 * 3600_000);
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
};

/** Called every ~15 min: inside the window, GPU quiet, once per night. */
export async function nightTick(): Promise<void> {
  const s = nightSettings();
  if (!s.enabled) return;
  const now = new Date();
  const hour = now.getHours();
  const inWindow = s.fromHour <= s.toHour ? hour >= s.fromHour && hour < s.toHour : hour >= s.fromHour || hour < s.toHour;
  if (!inWindow) return;
  if (lastRunDay === nightOf(now)) return; // already done tonight (also when it was asked for by hand)
  if (gpuBusy()) return; // try again next tick
  try {
    await runNightWork('scheduled');
  } catch (err) {
    logError({ source: 'server', message: `Night work failed: ${(err as Error).message}` });
  }
}
