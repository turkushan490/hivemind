// R96: Settings → Timers — everything HiveMind does by itself at set times, in one list: the training window,
// the Model test's times, Night work, "Learn about me every night", scheduled workflows, Uncensor jobs with hours,
// and the always-on background checks. Read-only; each row says where it is changed.
import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { agentEvalNightly } from '../agent/agentEval.js';
import { benchWindow } from '../agent/benchWindow.js';
import { nightlyBenchOn } from '../agent/modelBench.js';
import { listHereticJobs } from '../lab/heretic.js';
import { trainingWindow } from '../lab/window.js';
import { comfyIdleFreeMin } from '../services/comfyLeash.js';
import { inNightWindow, nightSettings } from '../services/nightWork.js';
import { nightlySettings } from '../services/nightlyMemory.js';
import { listPlans, sayMoment, sayRepeat } from '../services/chatPlans.js';
import { isUnlocked } from '../services/unlock.js';
import { requireUser, type User } from './auth.js';

export interface TimerRow {
  id: string;
  name: string;
  /** What it does. */
  what: string;
  /** When, in words: "03:00–08:00 every night", "every day at 02:00", "every minute". */
  when: string;
  on: boolean;
  /** Inside its window right now (for windows). */
  open?: boolean;
  /** The Settings section where it is changed (or "workflow:<id>" / "uncensor"; empty: not settable). */
  where: string;
  whereLabel: string;
  kind: 'window' | 'daily' | 'chat' | 'job' | 'background';
}

const pad = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;
const DAYS: Record<string, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

export function timersFor(user: { id: string; role: string }, at = new Date()): TimerRow[] {
  const admin = user.role === 'admin';
  const rows: TimerRow[] = [];
  const w = trainingWindow(at);
  rows.push({
    id: 'training-window',
    name: 'Training window',
    what: 'Training jobs and scheduled training wait for it and pause (with a checkpoint) when it closes.',
    when: `${w.start}–${w.end} every night`,
    on: true,
    open: w.open,
    where: 'training',
    whereLabel: 'Settings → Training',
    kind: 'window',
  });
  const tw = benchWindow(at);
  rows.push({
    id: 'model-test',
    name: 'Model test and agent test',
    what: 'Tests new, changed and old-score models, then the chat agent in the last part of these times. Waits for chats and training jobs.',
    when: `${tw.from}–${tw.to} every night`,
    on: nightlyBenchOn() || agentEvalNightly(),
    open: tw.open,
    where: 'tab:modelbench',
    whereLabel: 'Models → Model test',
    kind: 'window',
  });
  if (admin) {
    const n = nightSettings();
    rows.push({
      id: 'night-work',
      name: 'Night work',
      what: 'Sorts the memory, writes the fix list and trains, then leaves a morning report — when the GPU is quiet.',
      when: `${pad(n.fromHour)}–${pad(n.toHour)} every night`,
      on: n.enabled,
      open: n.enabled && inNightWindow(at, n),
      where: 'nightwork',
      whereLabel: 'Settings → Night work',
      kind: 'window',
    });
  }
  const m = nightlySettings(user.id);
  rows.push({
    id: 'nightly-memory',
    name: 'Learn about me every night',
    what: 'Reads the day’s chats and adds what it learned to the chat memory; stops as soon as a chat starts.',
    when: `every day at ${m.time}`,
    on: m.enabled,
    where: 'chat',
    whereLabel: 'Settings → Chat',
    kind: 'daily',
  });
  const scheds = db
    .prepare(
      `SELECT s.canvas_id, s.time, s.days, s.enabled, c.name AS canvas, u.username AS owner FROM workflow_schedules s
       LEFT JOIN canvases c ON c.id = s.canvas_id LEFT JOIN users u ON u.id = s.owner_id ${admin ? '' : 'WHERE s.owner_id = ?'} ORDER BY s.time`,
    )
    .all(...(admin ? [] : [user.id])) as { canvas_id: string; time: string; days: string; enabled: number; canvas: string | null; owner: string | null }[];
  for (const s of scheds) {
    const days = s.days.split(',').filter(Boolean);
    rows.push({
      id: `workflow:${s.canvas_id}`,
      name: `Workflow “${s.canvas ?? s.canvas_id}”`,
      what: `Runs this workflow by itself${admin && s.owner ? ` (as ${s.owner})` : ''}.`,
      when: `${days.length === 7 ? 'every day' : days.map((d) => DAYS[d] ?? d).join(', ')} at ${s.time}`,
      on: !!s.enabled,
      where: `workflow:${s.canvas_id}`,
      whereLabel: 'the workflow’s ⏰ Schedule button',
      kind: 'daily',
    });
  }
  // R294: what the user's own chats planned (an unlocked chat's only while unlock mode is on).
  for (const p of [...listPlans(user.id, false, at), ...(isUnlocked(user as User) ? listPlans(user.id, true, at) : [])].filter((x) => x.nextAt))
    rows.push({
      id: `plan:${p.id}`,
      name: p.text.length > 90 ? `${p.text.slice(0, 89)}…` : p.text,
      what: p.kind === 'remind' ? 'A reminder from a chat.' : p.kind === 'task' ? 'A task a chat does by itself.' : p.kind === 'wait' ? 'A chat waits for this, then goes on.' : 'A chat goes on by itself.',
      when: p.kind === 'wait' ? 'looks every few minutes' : p.time || p.everyMin ? sayRepeat(p) : sayMoment(p.nextAt!),
      on: p.enabled,
      where: `chat:${p.chatId}`,
      whereLabel: 'its chat',
      kind: 'chat',
    });
  if (admin) {
    for (const j of listHereticJobs(user.id).filter((x) => ['waiting', 'running', 'paused'].includes(x.state))) {
      rows.push({
        id: `uncensor:${j.id}`,
        name: `Uncensor ${j.source ?? j.model} → ${j.name}`,
        what: `Heretic, ${j.trial ?? 0} of ${j.trials} trials. Pauses for chats, workflows, ComfyUI and other GPU jobs, and goes on by itself.${j.pausedWhy ? ` Paused now: ${j.pausedWhy}.` : ''}`,
        when: j.hours ? `${j.hours.start}–${j.hours.end}` : 'any time the GPU is free',
        on: true,
        where: 'uncensor',
        whereLabel: 'Settings → Models → Uncensoring models',
        kind: 'job',
      });
    }
    const leash = comfyIdleFreeMin();
    rows.push(
      {
        id: 'comfy-leash',
        name: 'ComfyUI lets go of the GPU',
        what: 'A ComfyUI with nothing in its queue this long is told to unload its models, so the GPU is free for chats.',
        when: leash ? `after ${leash} min idle (checked every minute)` : 'off',
        on: leash > 0,
        where: 'access',
        whereLabel: 'Settings → Access',
        kind: 'background',
      },
      {
        id: 'gpu-watcher',
        name: 'GPU watcher',
        what: 'Moves a model that partly runs on the CPU onto the GPU when room frees up (stands back when the GPU router does this).',
        when: 'every 15 seconds',
        on: true,
        where: 'models',
        whereLabel: 'Settings → Models (always on)',
        kind: 'background',
      },
      {
        id: 'keep-warm',
        name: 'Keep desk models warm',
        what: 'Loads again the models a workflow keeps for 24 hours or more (a desk model), if Ollama dropped them.',
        when: 'every minute',
        on: true,
        where: 'tab:canvas',
        whereLabel: 'Workflows (a block’s “keep loaded”)',
        kind: 'background',
      },
    );
  }
  return rows;
}

export function timersRoutes(app: FastifyInstance) {
  app.get('/api/timers', { preHandler: requireUser }, async (req) => ({ now: new Date().toISOString(), timers: timersFor(req.user!) }));
}
