import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * A resident helper process that answers one JSON line per request line (server/voiceid/worker.py). Each instance has
 * its own process and its own queue, so voice ID never waits for Whisper, a cloned voice or Kokoro. It is started on
 * first use or by start(), restarted when it dies while `keepAlive` is on, and refuses work instead of piling it up.
 */

export interface Launch {
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface WorkerStatus {
  running: boolean;
  starting: boolean;
  restarts: number;
  lastError?: string;
  loadMs?: number;
}

const here = dirname(fileURLToPath(import.meta.url));
/** server/voiceid/worker.py, from src/services (dev) or dist/services (built). */
export const voiceIdScript = () => [resolve(here, '../../voiceid/worker.py'), resolve(here, '../voiceid/worker.py')].find((p) => existsSync(p));
/** The image's Python (the training venv has numpy); VOICEID_PYTHON wins. */
export const voiceIdPython = () =>
  [process.env.VOICEID_PYTHON, '/opt/unsloth-venv/bin/python', '/usr/bin/python3'].find((p) => p && (p === process.env.VOICEID_PYTHON || existsSync(p))) ??
  (process.platform === 'win32' ? 'python' : 'python3');

export class LineWorker {
  private proc: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private deaths: number[] = [];
  private restartTimer: NodeJS.Timeout | undefined;
  private out = '';
  private st: WorkerStatus = { running: false, starting: false, restarts: 0 };
  /** Start it again when it dies (on while voice ID is on). */
  keepAlive = false;

  constructor(
    readonly name: string,
    private readonly launch: () => Launch | Promise<Launch>,
    private readonly opts: { startTimeoutMs?: number; maxQueue?: number } = {},
  ) {}

  status(): WorkerStatus {
    return { ...this.st };
  }

  /** Starts the process (once) and resolves when it said it is ready. */
  start(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.ready) return this.ready;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.st.starting = true;
    this.ready = (async () => {
      const { cmd, args, env } = await this.launch();
      const child = spawn(cmd, args, { env: { ...process.env, PYTHONUNBUFFERED: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.proc = child;
      this.out = '';
      child.stderr?.on('data', (d: Buffer) => (this.out = (this.out + d.toString()).slice(-3000)));
      child.stdin?.on('error', () => {});
      const lines = createInterface({ input: child.stdout! });
      await new Promise<void>((resolveReady, rejectReady) => {
        let isReady = false;
        const timer = setTimeout(() => {
          rejectReady(new Error(`${this.name} took more than ${Math.round((this.opts.startTimeoutMs ?? 90_000) / 1000)} s to start`));
          child.kill('SIGKILL');
        }, this.opts.startTimeoutMs ?? 90_000);
        lines.on('line', (line) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return; // a stray print from a library: not an answer
          }
          if (!isReady && 'ready' in msg) {
            clearTimeout(timer);
            if (msg.ready === true) {
              isReady = true;
              this.st.loadMs = typeof msg.loadMs === 'number' ? msg.loadMs : undefined;
              resolveReady();
            } else rejectReady(new Error(`${this.name} could not load: ${String(msg.error ?? 'no reason given')}`));
            return;
          }
          const id = typeof msg.id === 'number' ? msg.id : -1;
          const p = this.pending.get(id);
          if (!p) return; // answered after its caller gave up
          this.pending.delete(id);
          clearTimeout(p.timer);
          if (typeof msg.error === 'string') p.reject(new Error(msg.error));
          else p.resolve(msg);
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          rejectReady(new Error(`${this.name} could not start: ${err.message}`));
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          const why = this.out.trim().split('\n').slice(-3).join(' ').slice(0, 400);
          if (!isReady) rejectReady(new Error(`${this.name} stopped while starting (exit ${code ?? signal})${why ? `: ${why}` : ''}`));
          this.died(child, `${this.name} stopped (exit ${code ?? signal})${why ? `: ${why}` : ''}`);
        });
      });
      this.st = { ...this.st, running: true, starting: false, lastError: undefined };
    })().catch((err: Error) => {
      this.st = { ...this.st, running: false, starting: false, lastError: err.message };
      this.ready = undefined;
      if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGKILL');
      throw err;
    });
    return this.ready;
  }

  private died(child: ChildProcess, why: string) {
    if (this.proc !== child) return;
    this.proc = undefined;
    this.ready = undefined;
    this.st = { ...this.st, running: false, starting: false, lastError: why };
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      this.pending.delete(id);
    }
    if (!this.keepAlive) return;
    // Back off when it keeps dying (a broken model or library): once a second, at most 3 times a minute.
    const now = Date.now();
    this.deaths = [...this.deaths.filter((t) => now - t < 60_000), now];
    const wait = this.deaths.length > 3 ? 30_000 : 1000;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.keepAlive) return;
      this.st.restarts++;
      this.start().catch(() => {});
    }, wait);
    this.restartTimer.unref();
  }

  /** One request; rejects on its error, a timeout, a dead process, or a full queue. */
  async request(op: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.pending.size >= (this.opts.maxQueue ?? 4)) throw new Error(`${this.name} is busy`);
    await this.start();
    const child = this.proc;
    if (!child?.stdin) throw new Error(`${this.name} is not running`);
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`${this.name} took too long (over ${timeoutMs} ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      child.stdin!.write(`${JSON.stringify({ id, op, ...body })}\n`);
    });
  }

  async stop() {
    this.keepAlive = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const p = this.proc;
    if (p && p.exitCode === null) {
      const gone = new Promise((r) => p.once('exit', r));
      p.kill('SIGTERM');
      await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
      if (p.exitCode === null) p.kill('SIGKILL');
    }
    this.proc = undefined;
    this.ready = undefined;
    this.st = { ...this.st, running: false, starting: false };
  }

  /** Tests: the process id (to kill it from outside). */
  pid(): number | undefined {
    return this.proc?.pid;
  }
}

const all = new Set<LineWorker>();
export function trackWorker(w: LineWorker) {
  all.add(w);
  return w;
}
process.once('exit', () => {
  for (const w of all) {
    try {
      if (w.pid()) process.kill(w.pid()!, 'SIGTERM');
    } catch {}
  }
});
