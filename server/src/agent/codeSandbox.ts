// R176: the code a model writes in the Model test runs here, in a worker thread of its own, never on the server's thread.
// Before, it ran in node:vm on the main thread: a promise the model's code left rejecting (a promise-queue task reading
// `.reject` of undefined) reached the server's unhandledRejection handler and showed up on the Problems page, and an
// endless loop blocked the whole server for the 2 s time limit of every test. Now:
//   - each test still runs in its own empty vm context (no require, no process, no timers), 2 s at most;
//   - all of that happens in a worker: its errors, also async ones and ones that come after the test ended, stay in the
//     worker (which swallows them) and only fail that test item;
//   - the worker has a memory cap and a hard time limit; it is terminated when the tests are done, so nothing it left
//     running lives on;
//   - at most two run at a time, so a busy test cannot fill the CPU.
import { Worker } from 'node:worker_threads';

export interface JsResult {
  passed: number;
  total: number;
  why?: string;
}

const PRELUDE = 'var console={log(){},info(){},warn(){},error(){},debug(){}};var module={exports:{}};var exports=module.exports;\n';

/** The worker: plain CommonJS (an eval worker), so it runs the same from the TypeScript sources and the built server. */
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { createContext, runInContext } = require('node:vm');
// The tested code's own errors never leave this thread.
process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => {});
const short = (s, n) => { const t = String(s).replace(/\\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '\\u2026' : t; };
const { code, tests, prelude, perTestMs } = workerData;
let passed = 0;
let why;
for (const [expr, want] of tests) {
  try {
    const ctx = createContext(Object.create(null), { microtaskMode: 'afterEvaluate' });
    runInContext(prelude + code + '\\n;(async()=>{try{__r=JSON.stringify(await (' + expr + '))}catch(e){__e=String(e&&e.message||e)}})();', ctx, { timeout: perTestMs });
    const r = ctx.__r;
    const e = ctx.__e;
    const got = typeof r === 'string' ? r : undefined;
    if (got !== undefined && got === JSON.stringify(want)) passed++;
    else if (why === undefined) why = typeof e === 'string' ? short(expr, 60) + ' threw: ' + short(e, 80) : got === undefined ? short(expr, 60) + ': no result (never finished?)' : short(expr, 60) + ' \\u2192 ' + short(got, 50) + ', expected ' + short(JSON.stringify(want), 50);
  } catch (e) {
    if (why === undefined) why = short(expr, 60) + ': ' + short(e && e.message ? e.message : e, 80);
  }
}
parentPort.postMessage({ passed, total: tests.length, ...(why !== undefined && { why }) });
`;

/** Limits; tests make them small. */
export const sandboxLimits = { perTestMs: 2000, extraMs: 5000, memoryMb: 128, parallel: 2 };

let busy = 0;
const waiting: (() => void)[] = [];
async function slot(): Promise<() => void> {
  if (busy >= sandboxLimits.parallel) await new Promise<void>((r) => waiting.push(r));
  busy++;
  return () => {
    busy--;
    waiting.shift()?.();
  };
}

/**
 * Runs `code` and then each test expression in its own empty context, 2 s each. A test may be async: its promise chain
 * runs inside the same time limit (microtaskMode afterEvaluate). Never throws: a crash of the code is a failed test.
 */
export async function runJs(code: string, tests: [string, unknown][]): Promise<JsResult> {
  const total = tests.length;
  if (!total) return { passed: 0, total };
  const free = await slot();
  try {
    return await new Promise<JsResult>((resolve) => {
      let done = false;
      let w: Worker | undefined;
      const finish = (r: JsResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        void w?.terminate().catch(() => {});
        resolve(r);
      };
      const timer = setTimeout(() => finish({ passed: 0, total, why: 'the code ran too long and was stopped' }), sandboxLimits.perTestMs * total + sandboxLimits.extraMs);
      timer.unref?.();
      try {
        w = new Worker(WORKER, {
          eval: true,
          workerData: { code, tests, prelude: PRELUDE, perTestMs: sandboxLimits.perTestMs },
          resourceLimits: { maxOldGenerationSizeMb: sandboxLimits.memoryMb, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
          stdout: true,
          stderr: true,
        });
      } catch (e) {
        finish({ passed: 0, total, why: `the code could not be run: ${String((e as Error).message).slice(0, 80)}` });
        return;
      }
      w.once('message', (m: JsResult) => finish(m && typeof m.passed === 'number' ? m : { passed: 0, total, why: 'no result' }));
      w.once('error', (e) => finish({ passed: 0, total, why: /memory/i.test(String(e?.message)) ? 'the code used too much memory' : `the code crashed: ${String(e?.message ?? e).slice(0, 80)}` }));
      w.once('exit', () => finish({ passed: 0, total, why: 'the code stopped without a result' }));
    });
  } finally {
    free();
  }
}
