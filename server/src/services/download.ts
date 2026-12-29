// Downloads that repair themselves: big model files (Hugging Face and its CDN, GitHub releases) break off, stall,
// answer 503 or 429, or arrive short far too often to need a person each time. Everything here resumes the .part file
// with an HTTP Range request, waits longer after each failure (exponential back-off, Retry-After for 429/503), aborts
// a stalled connection, checks the size (and the sha256 Hugging Face gives for LFS files) and only then renames the
// .part to the real file. Errors that waiting can't fix (gated model, no token, file not found, disk full) stop at once
// with a message that says what to do.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { PullProgress } from '../providers/types.js';

export const DEFAULT_TRIES = 8;
export const DEFAULT_STALL_MS = 60_000;
/** The longest wait between two tries (Retry-After is capped at 5 minutes). */
const MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** An error with what to do about it: retryable errors are tried again, the others stop the download. */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly kind: 'network' | 'http' | 'stall' | 'short' | 'verify' | 'gated' | 'notfound' | 'disk' | 'toobig' | 'cancelled',
    readonly retryable: boolean,
    /** For 429/503: how long the server asked us to wait. */
    readonly waitMs?: number,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

export const GATED_HINT =
  'this model needs your Hugging Face token, or you have to accept its licence on huggingface.co first. Put a token in Settings → Hugging Face, then open the model on huggingface.co with that account and accept its terms';
export const DISK_HINT = 'the disk is full. Free up space and start the download again: it continues where it stopped';

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Cancelled'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason ?? new Error('Cancelled'))), { once: true });
  });
let wait: (ms: number, signal?: AbortSignal) => Promise<void> = sleepFor;
/** Tests: skip (or record) the waits between tries. */
export const setDownloadWait = (f?: (ms: number, signal?: AbortSignal) => Promise<void>) => (wait = f ?? sleepFor);

/** Retry-After in milliseconds (seconds or an HTTP date), capped; undefined when absent or unreadable. */
export function retryAfterMs(h: string | null | undefined, now = Date.now()): number | undefined {
  if (!h) return;
  const ms = /^\d+(\.\d+)?$/.test(h.trim()) ? Number(h) * 1000 : Date.parse(h) - now;
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : undefined;
}

/** 1 s, 2 s, 4 s … up to a minute, with a little jitter so many downloads don't all come back at once. */
export const backoffMs = (failures: number) => Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, failures - 1)) + Math.floor(Math.random() * 250);

/**
 * Sorts an error message from somewhere else (Ollama, colibri's Python downloader, huggingface_hub) into what to do:
 * gated / disk / notfound stop with a clear message; anything else may be tried again.
 */
export function classifyMessage(message: string): 'gated' | 'disk' | 'notfound' | undefined {
  const m = message.toLowerCase();
  if (/no space left|enospc|errno 28|disk (is )?full|not enough (free )?(disk )?space/.test(m)) return 'disk';
  if (/\bgated\b|gatedrepo|access to model .* is restricted|accept (the|its) (licen[cs]e|terms)|\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid (user )?token|repository not found or (you )?(do not|don't) have access/.test(m)) return 'gated';
  if (/\b404\b|not found|does not exist|no such (file|model|repo)|entrynotfound|repositorynotfound|revisionnotfound|is not available in the repository/.test(m)) return 'notfound';
  return undefined;
}

/** The message shown when a download stops for good: the original reason plus what to do. */
export function friendlyMessage(what: string, message: string): string {
  const kind = classifyMessage(message);
  if (kind === 'gated' && !message.includes(GATED_HINT)) return `${what}: ${GATED_HINT} (${message})`;
  if (kind === 'disk' && !message.includes(DISK_HINT)) return `${what}: ${DISK_HINT} (${message})`;
  return message.startsWith(what) ? message : `${what}: ${message}`;
}

export interface RetryInfo {
  /** The try that is coming next (2 … maxTries). */
  attempt: number;
  maxTries: number;
  reason: string;
  waitMs: number;
}

/** "retrying (3/8) after the connection dropped, in 4 s" — the line the UI shows while waiting. */
export const retryLine = (r: RetryInfo) => `retrying (${r.attempt}/${r.maxTries}) after ${r.reason}${r.waitMs >= 1000 ? `, in ${Math.round(r.waitMs / 1000)} s` : ''}`;

export interface RetryOptions {
  maxTries?: number;
  signal?: AbortSignal;
  onRetry?: (r: RetryInfo) => void;
  /** Should this error be tried again, and after how long (undefined = back-off)? */
  classify?: (err: unknown) => { retryable: boolean; waitMs?: number };
  /** Called after a failed try: true when it got further than the try before (then the count starts over). */
  madeProgress?: (err: unknown) => boolean;
}

const defaultClassify = (err: unknown) => {
  if (err instanceof DownloadError) return { retryable: err.retryable, waitMs: err.waitMs };
  const kind = classifyMessage(String((err as Error)?.message ?? err));
  return { retryable: !kind };
};

/**
 * Runs fn until it works, at most maxTries failures in a row (a try that made progress starts the count over, so a
 * 40 GB file on a flaky line still gets there). Waits back-off or what the server asked between tries.
 */
export async function withRetries<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const maxTries = o.maxTries ?? DEFAULT_TRIES;
  const classify = o.classify ?? defaultClassify;
  let failures = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (o.signal?.aborted) throw err;
      const c = classify(err);
      if (o.madeProgress?.(err)) failures = 0;
      failures++;
      if (!c.retryable || failures >= maxTries) {
        if (c.retryable && err instanceof Error) err.message = `${err.message} (gave up after ${failures} tries)`;
        throw err;
      }
      const waitMs = c.waitMs ?? backoffMs(failures);
      o.onRetry?.({ attempt: failures + 1, maxTries, reason: shortReason(err), waitMs });
      await wait(waitMs, o.signal);
    }
  }
}

/** A short "after …" reason for the retry line. */
function shortReason(err: unknown): string {
  const msg = String((err as Error)?.message ?? err).replace(/\s+/g, ' ').trim();
  return msg.length > 140 ? `${msg.slice(0, 137)}…` : msg || 'an error';
}

// ---- One file ----

export interface FileMeta {
  size?: number;
  sha256?: string;
}

export interface DownloadProgress {
  got: number;
  total: number;
  /** Set while waiting to try again: "retrying (3/8) after …". */
  note?: string;
}

export interface DownloadOptions {
  url: string;
  /** The finished file; while downloading it is <dest>.part. */
  dest: string;
  /** Sent as Authorization: Bearer (fetch drops it when Hugging Face redirects to its CDN on another host). */
  token?: string;
  headers?: Record<string, string>;
  /** Known size / sha256 (otherwise read from Hugging Face's headers when it gives them). */
  size?: number;
  sha256?: string;
  /** Refuse files bigger than this. */
  maxBytes?: number;
  maxTries?: number;
  /** No bytes for this long: abort the connection and resume. */
  stallMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
  /** The file's name in messages. */
  what?: string;
  /** Ask the server for size and sha256 first (HEAD, without following the redirect). Default true. */
  head?: boolean;
}

const SHA256 = /^[a-f0-9]{64}$/i;
const unquote = (s: string | null | undefined) => (s ?? '').replace(/^W\//, '').replace(/^"|"$/g, '');

/**
 * Size and sha256 of a Hugging Face file: a HEAD on …/resolve/… answers with a redirect to the CDN that carries
 * x-linked-size and x-linked-etag (the LFS sha256); a small git file answers 200 with content-length (its etag is a
 * git sha1, not used). Other servers: content-length, and an etag only when it is a sha256.
 */
export async function headMeta(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<FileMeta> {
  let at = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(at, { method: 'HEAD', headers, redirect: 'manual', signal: anySignal([signal, AbortSignal.timeout(30_000)]) });
    statusError(res, url);
    const linkedSize = Number(res.headers.get('x-linked-size'));
    const linkedTag = unquote(res.headers.get('x-linked-etag'));
    if (linkedSize || SHA256.test(linkedTag)) return { ...(linkedSize > 0 && { size: linkedSize }), ...(SHA256.test(linkedTag) && { sha256: linkedTag.toLowerCase() }) };
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return {};
      const next = new URL(loc, at);
      // Only follow within the same host (a renamed repository); the CDN's own HEAD tells us nothing more.
      if (next.host !== new URL(at).host) return {};
      at = next.toString();
      continue;
    }
    const len = Number(res.headers.get('content-length'));
    const tag = unquote(res.headers.get('etag'));
    return { ...(len > 0 && { size: len }), ...(SHA256.test(tag) && { sha256: tag.toLowerCase() }) };
  }
  return {};
}

/** Throws the right DownloadError for an answer that isn't a success (or a redirect). */
function statusError(res: Response, url: string): void {
  const s = res.status;
  if (s < 400) return;
  const where = new URL(url).host;
  if (s === 401 || s === 403) throw new DownloadError(`${where} refused the download (HTTP ${s}): ${GATED_HINT}`, 'gated', false, undefined, s);
  if (s === 404 || s === 410) throw new DownloadError(`${where} has no such file (HTTP ${s})`, 'notfound', false, undefined, s);
  if (s === 429) throw new DownloadError(`${where} is rate limiting (HTTP 429)`, 'http', true, retryAfterMs(res.headers.get('retry-after')) ?? 30_000, s);
  if (s >= 500 || s === 408) throw new DownloadError(`${where} answered HTTP ${s}`, 'http', true, retryAfterMs(res.headers.get('retry-after')), s);
  throw new DownloadError(`${where} answered HTTP ${s}`, 'http', false, undefined, s);
}

function anySignal(list: (AbortSignal | undefined)[]): AbortSignal {
  const real = list.filter((s): s is AbortSignal => !!s);
  return real.length === 1 ? real[0] : AbortSignal.any(real);
}

const isDiskFull = (err: unknown) => {
  const e = err as NodeJS.ErrnoException;
  return e?.code === 'ENOSPC' || e?.code === 'EDQUOT' || /no space left/i.test(String(e?.message));
};

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** What a file that is not finished yet takes on the disk. */
export const partBytes = (dest: string) => sizeOf(`${dest}.part`);
const sizeOf = (file: string) => (existsSync(file) ? statSync(file).size : 0);

/**
 * Downloads url to dest, repairing itself (see the top of this file). Resolves with the final size; throws a
 * DownloadError with a readable message when it can't. The .part stays after a failure so the next try resumes it.
 */
export async function downloadFile(o: DownloadOptions): Promise<number> {
  const what = o.what ?? o.dest.split(/[\\/]/).pop() ?? 'file';
  const part = `${o.dest}.part`;
  const stallMs = o.stallMs ?? DEFAULT_STALL_MS;
  const headers: Record<string, string> = { 'user-agent': 'HiveMind', ...o.headers, ...(o.token && { authorization: `Bearer ${o.token}` }) };
  mkdirSync(dirname(o.dest), { recursive: true });
  const meta: FileMeta = { size: o.size, sha256: o.sha256?.toLowerCase() };
  let metaKnown = !!(o.size && o.sha256) || o.head === false;
  let total = meta.size ?? 0;
  let best = sizeOf(part);
  let note: string | undefined;
  const report = (got: number) => o.onProgress?.({ got, total: Math.max(total, got), ...(note && { note }) });

  const attempt = async () => {
    if (o.signal?.aborted) throw new DownloadError('Cancelled', 'cancelled', false);
    if (!metaKnown) {
      // Best effort: a HEAD that fails for a passing reason is not worth failing the try for, but gated/404 is.
      try {
        const m = await headMeta(o.url, headers, o.signal);
        meta.size ??= m.size;
        meta.sha256 ??= m.sha256;
        metaKnown = true;
      } catch (err) {
        if (err instanceof DownloadError && (err.kind === 'gated' || err.kind === 'notfound')) throw err;
        if (o.signal?.aborted) throw err;
      }
      total = meta.size ?? total;
    }
    if (meta.size && o.maxBytes && meta.size > o.maxBytes) throw new DownloadError(`${what} is too big (${Math.round(meta.size / 1e6)} MB, max ${Math.round(o.maxBytes / 1e6)} MB)`, 'toobig', false);

    let have = sizeOf(part);
    if (meta.size && have > meta.size) {
      rmSync(part, { force: true });
      have = 0;
    }
    if (!(meta.size && have === meta.size)) {
      const ac = new AbortController();
      let stalled = false;
      let timer: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stalled = true;
          ac.abort(new DownloadError(`no data for ${Math.round(stallMs / 1000)} s`, 'stall', true));
        }, stallMs);
      };
      arm();
      try {
        let res: Response;
        try {
          res = await fetch(o.url, { headers: { ...headers, ...(have > 0 && { range: `bytes=${have}-` }) }, redirect: 'follow', signal: anySignal([o.signal, ac.signal]) });
        } catch (err) {
          throw netError(err, o.signal, stalled, stallMs);
        }
        if (res.status === 416) {
          // Asked for bytes past the end: the .part is already whole (when we know the size) or wrong.
          await res.body?.cancel().catch(() => {});
          if (!(meta.size && have >= meta.size)) {
            rmSync(part, { force: true });
            throw new DownloadError('the server could not resume the partial file (HTTP 416), starting over', 'http', true, 0, 416);
          }
        } else {
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            statusError(res, o.url);
          }
          let append = false;
          if (res.status === 206) {
            const cr = res.headers.get('content-range')?.match(/bytes (\d+)-(\d+)\/(\d+|\*)/);
            const start = cr ? Number(cr[1]) : have;
            if (cr && cr[3] !== '*') total = meta.size ?? Number(cr[3]);
            if (start !== have) {
              await res.body?.cancel().catch(() => {});
              rmSync(part, { force: true });
              throw new DownloadError(`the server resumed at byte ${start} instead of ${have}, starting over`, 'http', true, 0);
            }
            append = have > 0;
          } else {
            // 200: the whole file (the server ignored or didn't get the Range).
            const len = Number(res.headers.get('content-length'));
            if (!meta.size && len > 0) total = len;
            have = 0;
          }
          if (o.maxBytes && total > o.maxBytes) {
            await res.body?.cancel().catch(() => {});
            throw new DownloadError(`${what} is too big (${Math.round(total / 1e6)} MB, max ${Math.round(o.maxBytes / 1e6)} MB)`, 'toobig', false);
          }
          if (!res.body) throw new DownloadError('the answer had no body', 'short', true);
          let got = have;
          note = undefined;
          report(got);
          const count = new Transform({
            transform(chunk: Buffer, _enc, cb) {
              arm();
              got += chunk.length;
              if (got > best) best = got;
              if (o.maxBytes && got > o.maxBytes) return cb(new DownloadError(`${what} is too big (over ${Math.round(o.maxBytes / 1e6)} MB)`, 'toobig', false));
              report(got);
              cb(null, chunk);
            },
          });
          try {
            await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), count, createWriteStream(part, { flags: append ? 'a' : 'w' }));
          } catch (err) {
            if (err instanceof DownloadError) throw err;
            if (isDiskFull(err)) throw new DownloadError(`${what}: ${DISK_HINT}`, 'disk', false);
            throw netError(err, o.signal, stalled, stallMs);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }

    // Size and checksum, before the file may be used.
    const size = sizeOf(part);
    const want = meta.size || total;
    if (want && size < want) throw new DownloadError(`the connection ended early (${size} of ${want} bytes)`, 'short', true);
    if (want && size > want) {
      rmSync(part, { force: true });
      throw new DownloadError(`the file came out bigger than expected (${size} of ${want} bytes), starting over`, 'verify', true, 0);
    }
    if (meta.sha256) {
      const got = await sha256Of(part);
      if (got !== meta.sha256) {
        rmSync(part, { force: true });
        best = 0;
        throw new DownloadError(`the checksum did not match (sha256 ${got.slice(0, 12)}… instead of ${meta.sha256.slice(0, 12)}…), downloading it again`, 'verify', true);
      }
    }
    renameSync(part, o.dest);
    return size;
  };

  let lastBest = best;
  try {
    return await withRetries(attempt, {
      maxTries: o.maxTries,
      signal: o.signal,
      madeProgress: (err) => {
        const moved = best > lastBest;
        lastBest = best;
        // A checksum that keeps failing must not start the count over each time it downloads the file again.
        return moved && !(err instanceof DownloadError && err.kind === 'verify');
      },
      onRetry: (r) => {
        note = retryLine(r);
        report(sizeOf(part));
      },
    });
  } catch (err) {
    if (o.signal?.aborted) throw new DownloadError('Cancelled', 'cancelled', false);
    if (err instanceof DownloadError) {
      err.message = err.message.startsWith(what) ? err.message : `${what}: ${err.message}`;
      throw err;
    }
    throw new DownloadError(`${what}: ${(err as Error).message}`, 'network', false);
  }
}

function netError(err: unknown, signal: AbortSignal | undefined, stalled: boolean, stallMs: number): DownloadError {
  if (signal?.aborted) return new DownloadError('Cancelled', 'cancelled', false);
  if (stalled) return new DownloadError(`no data for ${Math.round(stallMs / 1000)} s`, 'stall', true);
  if (err instanceof DownloadError) return err;
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const why = e.cause?.code || e.cause?.message || e.message || 'network error';
  return new DownloadError(`the connection dropped (${why})`, 'network', true);
}

/** Hugging Face's resolve URL for one file of a model (or dataset) repository. */
export const hfResolveUrl = (base: string, repo: string, file: string, revision = 'main', type: 'model' | 'dataset' = 'model') =>
  `${base.replace(/\/+$/, '')}/${type === 'dataset' ? 'datasets/' : ''}${repo}/resolve/${encodeURIComponent(revision)}/${file.split('/').map(encodeURIComponent).join('/')}`;

// ---- Ollama pulls ----

/**
 * One `ollama pull`, tried again when it fails (Ollama keeps the layers it has, so a new pull resumes): up to 8 failures
 * in a row with back-off; a try that got further starts the count over. A stream that ends without "success" was cut
 * off and counts as a failure. Gated models, unknown names and a full disk stop at once.
 */
export async function pullWithRetries(
  pull: (model: string, signal: AbortSignal) => AsyncIterable<PullProgress>,
  model: string,
  signal: AbortSignal,
  onProgress: (p: PullProgress) => void,
  o: Pick<RetryOptions, 'maxTries'> = {},
): Promise<void> {
  let best = 0;
  let seen = 0;
  await withRetries(
    async () => {
      let finished = false;
      for await (const p of pull(model, signal)) {
        if (p.status === 'success') finished = true;
        if (p.completed && p.completed > best) best = p.completed;
        onProgress(p);
      }
      if (!finished) throw new Error('the download stopped before it finished');
    },
    {
      ...o,
      signal,
      classify: (err) => ({ retryable: !classifyMessage(String((err as Error)?.message ?? err)) }),
      madeProgress: () => {
        const moved = best > seen;
        seen = best;
        return moved;
      },
      onRetry: (r) => onProgress({ status: retryLine(r) }),
    },
  );
}
