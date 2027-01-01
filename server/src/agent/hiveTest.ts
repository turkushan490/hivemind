// R313: "Test HiveMind": asks the questions of hiveTestList.ts as the test user, through the same path as a message of a
// person that waited in line (chatQueue → drainQueue), one at a time, and lets code check what came out. A real chat
// stops it at once; the question is asked again later. Kept per run: a short report and the pictures of what failed.
import { randomUUID } from 'node:crypto';
import { asksUser, fmtDuration, turnEnding, turnUnfinished, type ChatEvent, type HiveTestResult, type HiveTestRun, type HiveTestState } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { hhmm, minutesOf, now as clockNow, validTime } from '../clock.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { allowedFor } from '../services/access.js';
import { blenderAvailable } from '../services/blender.js';
import { addToQueue } from '../services/chatQueue.js';
import { appendMessage, createChat, listMessages } from '../services/chatStore.js';
import { deleteFile, readOwnFile, writeUnique } from '../services/files.js';
import { glbColors } from '../services/mesh3dGlb.js';
import { nightGpuBusy, nightGpuUser } from '../services/nightGpu.js';
import { personStops, personWhy, personWorking } from '../services/personFirst.js';
import { emptyTestUser, forgetTools, makeTestUser, removeTestUser, testUser, testUserMade, toolsRan } from '../services/testUser.js';
import { TEST_USER } from '../services/testUserId.js';
import { splitModelId } from '../services/v1Models.js';
import { agentBestOn, setAgentBest } from './agentScores.js';
import { readStl } from './bench3dMeasure.js';
import { benchWindow, windowAt } from './benchWindow.js';
import { getChatModelSettings, setChatModelSettings } from './chatModelSettings.js';
import { TEST_QUESTIONS, type TestQuestion, type TestSeen } from './hiveTestList.js';
import { serverBusy } from './modelBench.js';

const KEY = 'hivetest';
const NIGHT = 'hivetest.night';
const LAST_NIGHT = 'hivetest.lastNight';
const OWNER = 'hivetest.owner';
const KEEP = 10;
const REPORT_LINES = 30;
const SELF = 'Test HiveMind';
/** Tests make these shorter. */
export const testTiming = { quietMs: 3000, lookMs: 500, afterMs: 2000, windowMs: 15_000 };

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const oneLine = (t: string, max = 200) => t.replace(/\s+/g, ' ').trim().slice(0, max);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One answered question: what the checks look at, and what the report says about it. */
export interface Answer {
  seen: TestSeen;
  models: string[];
  /** The exact error, when the turn did not end well. */
  error?: string;
  /** It stopped with a question to the user. */
  asked?: boolean;
  /** Data paths of the pictures it made (of the test user). */
  pictures: string[];
  /** Its steps and its answer. */
  trace?: string;
}
/** What a run needs from outside; the tests give fakes. */
export interface TestEnv {
  ask(q: TestQuestion, signal: AbortSignal): Promise<Answer>;
  /** A local model looks at a picture: yes or no, and why. */
  judge(question: string, picture: string, signal: AbortSignal): Promise<{ ok: boolean; why: string; model: string }>;
  blender(): boolean;
  questions: TestQuestion[];
}

// ---- the real thing -------------------------------------------------------------------------------------------------

async function bestNow(): Promise<TestSeen['best']> {
  const { bestForWork } = await import('./chatAgentDeps.js');
  const tops = async (work: 'build3d' | 'code') =>
    (await Promise.all((['easy', 'normal', 'hard'] as const).map((l) => bestForWork(TEST_USER, work, l).catch(() => undefined)))).flatMap((c) => (c?.pick?.known ? [c.pick.id] : []));
  return { build3d: await tops('build3d'), code: await tops('code') };
}

const MAX_TRACE = 8000;
/** "12 s · tool Making a 3D model of plate: → ✓ Made …", and the answer. */
export function traceOf(events: readonly ChatEvent[], text: string): string {
  const at = (e: ChatEvent) => (e as { at?: number }).at;
  const t0 = events.map(at).find(Boolean) ?? 0;
  const lines = events.flatMap((e) => {
    const x = e as { type: string; status?: string; name?: string; note?: string; detail?: string; reason?: string };
    if (!['model', 'watch', 'supervisor', 'redo', 'ask', 'tool'].includes(x.type) || (x.type === 'tool' && x.status === 'start')) return [];
    return [`${Math.round(((at(e) ?? t0) - t0) / 1000)} s · ${x.type} ${oneLine([x.name, x.note ?? x.detail ?? x.reason].filter(Boolean).join(': '), 500)}`];
  });
  return `${lines.join('\n').slice(0, MAX_TRACE - 2000)}\n\nAnswer:\n${text.trim().slice(0, 1900) || '(none)'}`;
}

async function askChat(q: TestQuestion, signal: AbortSignal): Promise<Answer> {
  const { autoTiming, drainQueue, stopRunningTurn, turnRunning } = await import('../api/chats.js');
  const { stopChatWork } = await import('./chatAgent.js');
  const { activeRuns, cancelRun } = await import('../events/runs.js');
  const me = testUser();
  const count = (table: 'projects' | 'canvases') => (db.prepare(`SELECT id FROM ${table} WHERE owner_id = ?`).all(TEST_USER) as { id: string }[]).map((r) => r.id);
  const before = { projects: new Set(count('projects')), canvases: new Set(count('canvases')) };
  const chat = createChat(TEST_USER);
  let stopped = () => {};
  const gone = new Promise<void>((r) => (stopped = r));
  const stop = () => {
    void stopRunningTurn(chat.id, 15_000, 'user')
      // A chat that waits to go on by itself does not when its last message is not an answer.
      .then(() => void appendMessage(TEST_USER, chat.id, { role: 'user', text: '(the test stopped here)' }))
      .catch(() => {})
      .then(stopped);
    stopChatWork(chat.id, 'The test stopped');
    for (const r of activeRuns(me)) cancelRun(r.runId, me, 'The test stopped');
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    addToQueue(chat.id, { text: q.ask });
    await Promise.race([drainQueue(me, chat.id), gone]);
    // The chat may go on by itself (auto-continue, the result of a workflow): only then is the answer there.
    let since = Date.now();
    let ranFlow = false;
    while (!signal.aborted) {
      const last = listMessages(TEST_USER, chat.id).at(-1);
      const flow = activeRuns(me).length > 0;
      ranFlow ||= flow;
      if (flow || turnRunning(chat.id)) since = Date.now();
      else if (Date.now() - since >= (ranFlow || (last && turnUnfinished(last) && !asksUser(last)) ? autoTiming.pauseMs + testTiming.afterMs : testTiming.afterMs / 2)) break;
      await sleep(testTiming.lookMs);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
  const said = listMessages(TEST_USER, chat.id).filter((m) => m.role === 'assistant');
  const last = said.at(-1);
  const events: ChatEvent[] = said.flatMap((m) => m.events ?? []);
  const model3d = events.flatMap((e) => (e.type === 'model3d' ? [e.model] : [])).at(-1);
  const read = (path?: string) => {
    try {
      return path ? readOwnFile(me, path) : undefined;
    } catch {
      return undefined;
    }
  };
  const fileOf = (format: string) => read(model3d?.files.find((f) => f.format === format)?.path);
  const stl = fileOf('stl');
  const glb = fileOf('glb');
  const flows = (db.prepare('SELECT id, name FROM canvases WHERE owner_id = ?').all(TEST_USER) as { id: string; name: string }[]).filter((c) => !before.canvases.has(c.id));
  const end = last && turnEnding(last);
  const logged = !last && (db.prepare('SELECT message FROM error_log WHERE user_id = ? ORDER BY rowid DESC LIMIT 1').get(TEST_USER) as { message: string } | undefined)?.message;
  return {
    seen: {
      text: last?.text ?? '',
      events,
      tools: toolsRan(chat.id),
      files: (db.prepare('SELECT path FROM files WHERE owner_id = ? AND substr(path, 1, ?) = ? ORDER BY rowid').all(TEST_USER, `chats/${chat.id}/`.length, `chats/${chat.id}/`) as { path: string }[]).map((f) => ({
        name: f.path.split('/').pop()!,
        get data() {
          return readOwnFile(me, f.path);
        },
      })),
      ...(model3d && { model3d }),
      ...(stl && { stl: readStl(stl) }),
      colors: glb ? glbColors(glb) : [],
      projects: count('projects').filter((id) => !before.projects.has(id)).length,
      workflows: flows.map((c) => ({ name: c.name, runs: (db.prepare('SELECT status FROM runs WHERE owner_id = ? AND canvas_id = ?').all(TEST_USER, c.id) as { status: string }[]).map((r) => r.status) })),
      best: await bestNow(),
    },
    models: [...new Set(events.flatMap((e) => (e.type === 'model' ? [e.model] : [])))],
    ...(!last ? { error: logged || 'no answer came' } : (end!.kind === 'error' || end!.kind === 'budget' || end!.kind === 'stopped') && { error: end!.reason }),
    ...(end?.kind === 'needs_user' && { asked: true }),
    trace: traceOf(events, last?.text ?? ''),
    pictures: [...(model3d?.preview ? [model3d.preview] : []), ...said.flatMap((m) => m.images ?? []), ...events.flatMap((e) => (e.type === 'artifact' && e.artifact.kind === 'image' && e.artifact.path ? [e.artifact.path] : []))],
  };
}

async function judgePicture(question: string, picture: string, signal: AbortSignal) {
  const { streamModel } = await import('./chatAgentDeps.js');
  const st = getChatModelSettings(TEST_USER);
  const model = st.pictureChecker?.locked || st.pictureReader.locked;
  let text = '';
  const messages = [
    { role: 'system' as const, content: 'You judge a picture strictly and honestly. The first word of your answer is YES or NO, then one short sentence that says why.' },
    { role: 'user' as const, content: question, images: [{ data: readOwnFile(testUser(), picture), ext: 'png' }] },
  ];
  for await (const c of streamModel(TEST_USER, model, { model, think: false, temperature: 0.1, maxTokens: 400, messages }, signal)) if (c.type === 'token') text += c.text;
  const m = /^\W*(yes|no)\b\W*([\s\S]*)/i.exec(text.replace(/<think>[\s\S]*?<\/think>/g, '').trim());
  if (!m) throw new Error(`${model} gave no clear yes or no about the picture`);
  return { ok: m[1].toLowerCase() === 'yes', why: oneLine(m[2]), model };
}

export const realEnv = (): TestEnv => ({ ask: askChat, judge: judgePicture, blender: blenderAvailable, questions: TEST_QUESTIONS });

/** The test user answers with the models of the owner's own (locked) chat; a cloud model there is left out. */
function useOwnersModels(ownerId: string): void {
  const access = allowedFor(testUser());
  const local = (id: string) => {
    const s = splitModelId(id);
    return s && access.model(s.providerId, s.model) ? id : '';
  };
  const st = getChatModelSettings(ownerId);
  const walk = (v: unknown): unknown => (typeof v === 'string' ? local(v) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  const models = Object.fromEntries((['locked', 'unlocked', 'pictureReader', 'pictureChecker', 'planner', 'fastStep', 'model3d'] as const).map((k) => [k, walk(st[k])]));
  setChatModelSettings(TEST_USER, { ...st, ...models } as typeof st);
  setAgentBest(TEST_USER, agentBestOn(ownerId));
}

// ---- one question -----------------------------------------------------------------------------------------------------

/** Asks, checks, judges. undefined = cut off by `signal`: nothing counts. */
export async function runQuestion(env: TestEnv, q: TestQuestion, signal: AbortSignal, seen?: (a: Answer) => void): Promise<(HiveTestResult & { made: string[] }) | undefined> {
  const t0 = Date.now();
  const base = { id: q.id, title: q.title };
  if (q.needs === 'blender' && !env.blender()) return { ...base, mark: 'open', why: 'Blender is not installed here', models: [], ms: 0, made: [] };
  const a = await env.ask(q, signal);
  seen?.(a);
  if (signal.aborted) return undefined;
  const done = (r: Pick<HiveTestResult, 'mark' | 'why' | 'judgedBy'>) => ({ ...base, ...r, ...(r.mark !== 'right' && a.trace && { trace: a.trace }), models: a.models, ms: Date.now() - t0, made: a.pictures });
  let faults: string[];
  try {
    faults = q.check(a.seen);
  } catch (e) {
    faults = [`the result could not be read: ${(e as Error).message}`];
  }
  if (faults.length) {
    if (a.error) return done({ mark: 'open', why: oneLine(a.error) });
    return done({ mark: 'wrong', why: oneLine(`${a.asked ? 'it asked a question back; ' : ''}${faults.join('; ')}`) });
  }
  if (!q.look) return done({ mark: 'right' });
  if (!a.pictures[0]) return done({ mark: 'open', why: 'there is no picture to look at' });
  try {
    const j = await env.judge(q.look, a.pictures[0], signal);
    if (signal.aborted) return undefined;
    return done({ mark: j.ok ? 'right' : 'wrong', ...(!j.ok && { why: j.why }), judgedBy: j.model });
  } catch (e) {
    if (signal.aborted) return undefined;
    return done({ mark: 'open', why: oneLine(`nobody could look at the picture: ${(e as Error).message}`) });
  }
}

// ---- the report -------------------------------------------------------------------------------------------------------

const WORD = { right: 'right', wrong: 'WRONG', open: 'NOT FINISHED' } as const;
const nice = (id: string) => id.slice(id.indexOf('/') + 1).replace(/:latest$/, '');
export function reportOf(run: HiveTestRun, before?: HiveTestRun): string {
  const n = (m: HiveTestResult['mark']) => run.results.filter((r) => r.mark === m).length;
  const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');
  const took = run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : 0;
  const head = [
    `Test HiveMind: ${n('right')} right, ${n('wrong')} wrong, ${n('open')} not finished`,
    `Version ${run.version}, ${when(run.startedAt)} UTC, took ${fmtDuration(took)}${run.waitedMs >= 1000 ? ` (waited ${fmtDuration(run.waitedMs)} for real chats and other work)` : ''}`,
    ...(run.ended ? [`Ended early: ${run.ended}`] : []),
  ];
  const line = (r: HiveTestResult) => `- ${WORD[r.mark]}: ${r.title}, ${fmtDuration(r.ms)}${r.models.length ? `, ${r.models.map(nice).join(' + ')}` : ''}${r.judgedBy ? `, judged by AI (${nice(r.judgedBy)})` : ''}${r.why ? `: ${r.why}` : ''}`;
  const changed = before
    ? run.results.flatMap((r) => {
        const was = before.results.find((x) => x.id === r.id);
        return !was ? [`- ${r.title}: new`] : was.mark !== r.mark ? [`- ${r.title}: ${WORD[was.mark]} -> ${WORD[r.mark]}`] : [];
      })
    : [];
  const since = before ? [`Changed since ${before.version} (${when(before.startedAt)}):${changed.length ? '' : ' nothing'}`, ...changed.slice(0, 8)] : ['First run: nothing to compare with'];
  const all = [...head, ...run.results.map(line), ...since];
  if (all.length <= REPORT_LINES) return all.join('\n');
  // A long list: what is right goes on one line.
  const bad = run.results.filter((r) => r.mark !== 'right').map(line);
  const room = REPORT_LINES - head.length - since.length - 1;
  return [...head, `- right: ${run.results.filter((r) => r.mark === 'right').map((r) => r.title).join(', ')}`, ...(bad.length > room ? [...bad.slice(0, room - 1), `- and ${bad.length - room + 1} more that are not right`] : bad), ...since].join('\n');
}

// ---- runs, kept state -------------------------------------------------------------------------------------------------

interface Kept {
  phase: string;
  current?: HiveTestRun;
  runs: HiveTestRun[];
}
let state: Kept | undefined;
let running: AbortController | undefined;
let asking = false;
let runDone: Promise<void> = Promise.resolve();
// Only while a question is answered: between two questions the Model test, the agent test or a training job may go first.
nightGpuUser(SELF, () => asking);

const save = () => setSetting(KEY, JSON.stringify({ current: state!.current, runs: state!.runs }));
function load(): Kept {
  if (state) return state;
  let kept: Partial<Kept> = {};
  try {
    kept = JSON.parse(getSetting(KEY) ?? '{}') as Partial<Kept>;
  } catch {
    /* starts empty */
  }
  state = { phase: '', runs: kept.runs ?? [], ...(kept.current && { current: kept.current }) };
  // It ran when the server went down: what was done is a report too.
  if (state.current) finish(state.current, 'HiveMind restarted', TEST_QUESTIONS);
  return state;
}

function finish(run: HiveTestRun, ended: string | undefined, questions: TestQuestion[]): void {
  const st = state!;
  for (const q of questions) if (!run.results.some((r) => r.id === q.id)) run.results.push({ id: q.id, title: q.title, mark: 'open', why: ended ?? 'not asked', models: [], ms: 0 });
  Object.assign(run, { finishedAt: clockNow().toISOString(), ...(ended && { ended }) });
  run.report = reportOf(run, st.runs[0]);
  const all = [run, ...st.runs];
  for (const old of all.slice(KEEP)) for (const p of old.results.flatMap((r) => r.pictures ?? [])) dropPicture(p);
  Object.assign(st, { runs: all.slice(0, KEEP), current: undefined, phase: '' });
  save();
  if (!testUserMade()) return;
  try {
    emptyTestUser();
  } catch (e) {
    // The next run starts with emptying it again.
    run.ended = oneLine(`${run.ended ? `${run.ended}; ` : ''}the test chats could not be removed: ${(e as Error).message}`);
    run.report = reportOf(run, st.runs[1]);
    save();
  }
}

const userOf = (id: string) => db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as User | undefined;
/** Whose models are tested and who sees the pictures: the admin who made the test user. */
const owner = (): User | undefined => {
  const u = userOf(getSetting(OWNER) ?? '');
  return u?.role === 'admin' ? u : (db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined);
};
function dropPicture(path: string) {
  try {
    const u = owner();
    if (u && path.startsWith('test-hivemind/')) deleteFile(u, path);
  } catch {
    /* gone already */
  }
}
/** The pictures of one that failed go to the owner: the test user's own files are taken away. */
function keepPictures(runId: string, r: HiveTestResult, made: string[]): string[] {
  const u = owner();
  return made.slice(0, 3).flatMap((p, i) => {
    try {
      const ext = /\.(png|jpe?g|webp|gif)$/i.exec(p)?.[0] ?? '.png';
      return [writeUnique(`test-hivemind/${runId}/${r.id}-${i + 1}${ext}`, readOwnFile(testUser(), p), u?.id ?? null)];
    } catch {
      return [];
    }
  });
}

export function getHiveTest(): HiveTestState {
  const st = load();
  return { user: testUserMade(), running: !!running, phase: st.phase, ...(st.current && { current: st.current }), runs: st.runs, night: nightSetting(), questions: TEST_QUESTIONS.map(({ id, title, ask, right }) => ({ id, title, ask, right })) };
}

export function makeHiveTestUser(by: User): void {
  makeTestUser();
  setSetting(OWNER, by.id);
}
export function removeHiveTestUser(): void {
  if (running) throw fail('The test is running: stop it first', 409);
  removeTestUser();
}

/** Waits until no real chat, workflow, Model test or training needs the card. */
async function quiet(signal: AbortSignal, careful: boolean, byHand: boolean): Promise<void> {
  const { runningTurns } = await import('../api/chats.js');
  const { liveRunCount } = await import('../events/runs.js');
  while (!signal.aborted) {
    const job = nightGpuBusy(SELF);
    const why = (careful && personWhy(byHand)) || (personWorking() || runningTurns() > 0 ? 'a chat is answering' : liveRunCount() > 0 ? 'a workflow is running' : job && `${job} uses the GPU`);
    if (!why) return;
    load().phase = `waits: ${why}`;
    await sleep(testTiming.quietMs);
  }
}

const ENDED: Record<string, string> = { user: 'you stopped it', window: "the Model test's time began" };

export function startHiveTest(o: { night?: boolean; env?: TestEnv } = {}): void {
  const st = load();
  if (!testUserMade()) throw fail('Press "Make test user" first', 409);
  if (running) throw fail('The test is already running', 409);
  const env = o.env ?? realEnv();
  const ctl = (running = new AbortController());
  const run: HiveTestRun = { id: randomUUID().slice(0, 8), version: process.env.APP_VERSION || 'dev', startedAt: clockNow().toISOString(), waitedMs: 0, ...(o.night && { night: true }), results: [] };
  Object.assign(st, { current: run, phase: 'starting' });
  // The Model test's times are its own: a night run never goes on in them.
  const tick = o.night ? setInterval(() => benchWindow().open && ctl.abort('window'), testTiming.windowMs) : undefined;
  tick?.unref();
  runDone = (async () => {
    let broke = '';
    try {
      emptyTestUser();
      forgetTools();
      const who = owner();
      if (who) useOwnersModels(who.id);
      let careful = !!o.night;
      for (const [i, q] of env.questions.entries()) {
        for (;;) {
          const w = Date.now();
          await quiet(ctl.signal, careful, !o.night);
          run.waitedMs += Date.now() - w;
          if (ctl.signal.aborted) break;
          st.phase = `question ${i + 1} of ${env.questions.length}: ${q.title}`;
          save();
          const y = personStops(ctl.signal);
          const cut = new AbortController();
          const pass = () => cut.abort();
          if (y.signal.aborted) pass();
          else y.signal.addEventListener('abort', pass, { once: true });
          let late = false;
          const limit = setTimeout(() => {
            late = true;
            cut.abort();
          }, q.minutes * 60_000);
          const t0 = Date.now();
          asking = true;
          let last: Answer | undefined;
          let r: Awaited<ReturnType<typeof runQuestion>>;
          try {
            r = await runQuestion(env, q, cut.signal, (a) => (last = a));
          } catch (e) {
            if (!cut.signal.aborted) r = { id: q.id, title: q.title, mark: 'open', why: oneLine((e as Error).message), models: [], ms: Date.now() - t0, made: [] };
          } finally {
            asking = false;
            clearTimeout(limit);
            y.done();
          }
          if (!r && late) r = { id: q.id, title: q.title, mark: 'open', why: `out of time after ${q.minutes} minutes`, ...(last?.trace && { trace: last.trace }), models: last?.models ?? [], ms: Date.now() - t0, made: [] };
          if (!r) {
            if (ctl.signal.aborted) break;
            // A person came in: asked again once it has been quiet for a while. Their chat makes its own room on the card
            // (this model may be the very one it needs).
            careful = true;
            run.waitedMs += Date.now() - t0;
            continue;
          }
          const { made, ...res } = r;
          const pictures = res.mark === 'right' ? [] : keepPictures(run.id, res, made);
          run.results.push({ ...res, ...(pictures.length && { pictures }) });
          save();
          break;
        }
        if (ctl.signal.aborted) break;
      }
    } catch (e) {
      broke = oneLine((e as Error).message);
    }
    clearInterval(tick);
    st.phase = 'cleans up';
    // A chat looks once more after its pause if it must go on; its chat must still be there then.
    if (!o.env) await sleep((await import('../api/chats.js')).autoTiming.pauseMs + testTiming.afterMs);
    finish(run, broke || (ctl.signal.aborted ? (ENDED[String(ctl.signal.reason)] ?? 'stopped') : undefined), env.questions);
  })().finally(() => {
    running = undefined;
  });
}
export const hiveTestDone = () => runDone;

export function stopHiveTest(): void {
  if (!running) return;
  load().phase = 'stopping';
  running.abort('user');
}

// ---- at night (off until the owner switches it on) -----------------------------------------------------------------------

/** A run starts at its time, or up to this long after it when something else was busy. */
const LATE_MIN = 180;
export function nightSetting(): { on: boolean; time: string } {
  try {
    const s = JSON.parse(getSetting(NIGHT) ?? '{}') as { on?: unknown; time?: unknown };
    return { on: s.on === true, time: validTime(s.time) ? s.time : '01:00' };
  } catch {
    return { on: false, time: '01:00' };
  }
}
export function setNight(b: { on?: unknown; time?: unknown }): void {
  const cur = nightSetting();
  const next = { on: typeof b.on === 'boolean' ? b.on : cur.on, time: b.time ?? cur.time };
  if (!validTime(next.time)) throw fail('The time looks like 01:00 (24-hour clock)', 400);
  const w = benchWindow();
  const at = new Date(clockNow());
  at.setHours(0, minutesOf(next.time), 0, 0);
  if (next.on && windowAt(w, at).open) throw fail(`The Model test has the time from ${w.from} to ${w.to}: pick a time outside it`, 400);
  setSetting(NIGHT, JSON.stringify(next));
}
export async function hiveTestTick(d: { busy(): Promise<boolean>; start(): void } = { busy: serverBusy, start: () => startHiveTest({ night: true }) }): Promise<boolean> {
  load();
  const n = nightSetting();
  if (!n.on || running || !testUserMade()) return false;
  const t = clockNow();
  const late = (minutesOf(hhmm(t)) - minutesOf(n.time) + 1440) % 1440;
  if (late >= LATE_MIN || benchWindow(t).open) return false;
  // The night this belongs to: the day its time was, also past midnight.
  const night = new Date(t.getTime() - late * 60_000).toDateString();
  if (getSetting(LAST_NIGHT) === night || (await d.busy()) || running) return false;
  setSetting(LAST_NIGHT, night);
  d.start();
  return true;
}
let timer: NodeJS.Timeout | undefined;
export function startHiveTestNights(): void {
  timer ??= setInterval(() => void hiveTestTick().catch(() => {}), 60_000);
  timer.unref();
}

/** Tests: forget what is in memory. */
export const resetHiveTest = () => (state = undefined);
