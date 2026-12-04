import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { classifyMessage, DownloadError, downloadFile, friendlyMessage, retryAfterMs, retryLine, setDownloadWait, withRetries } from '../src/services/download.js';
import { pullWithRetries } from '../src/services/download.js';

// A stand-in for Hugging Face and its CDN. Every test sets `route` to decide what the next requests get.
const FILE = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
const SHA = createHash('sha256').update(FILE).digest('hex');
type Route = (req: IncomingMessage, res: ServerResponse, n: number) => void;
let route: Route;
let calls: { method: string; url: string; range?: string; auth?: string }[] = [];
let server: Server;
let base = '';
let dir = '';
const waits: number[] = [];

/** Serves FILE (or part of it for a Range request), like a CDN that supports resume. */
function serveFile(req: IncomingMessage, res: ServerResponse, body = FILE) {
  const m = req.headers.range?.match(/bytes=(\d+)-/);
  const start = m ? Number(m[1]) : 0;
  if (start >= body.length) {
    res.writeHead(416, { 'content-range': `bytes */${body.length}` });
    return res.end();
  }
  if (m) res.writeHead(206, { 'content-length': body.length - start, 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` });
  else res.writeHead(200, { 'content-length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body.subarray(start));
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hm-download-'));
  server = createServer((req, res) => {
    calls.push({ method: req.method!, url: req.url!, range: req.headers.range, auth: req.headers.authorization });
    route(req, res, calls.filter((c) => c.method === 'GET').length);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  setDownloadWait(async (ms) => void waits.push(ms));
});
afterAll(() => {
  setDownloadWait();
  server.closeAllConnections();
  server.close();
});
afterEach(() => {
  calls = [];
  waits.length = 0;
});

let n = 0;
const dest = () => join(dir, `file-${++n}.bin`);

describe('downloadFile', () => {
  it('downloads a file and checks its size', async () => {
    route = (req, res) => serveFile(req, res);
    const d = dest();
    const progress: number[] = [];
    expect(await downloadFile({ url: `${base}/ok.bin`, dest: d, onProgress: (p) => progress.push(p.got) })).toBe(FILE.length);
    expect(readFileSync(d).equals(FILE)).toBe(true);
    expect(existsSync(`${d}.part`)).toBe(false);
    expect(progress.at(-1)).toBe(FILE.length);
  });

  it('resumes with a Range request when the connection drops mid-file', async () => {
    route = (req, res, gets) => {
      if (req.method === 'HEAD' || gets > 1) return serveFile(req, res);
      // First GET: half the file, then the connection breaks.
      res.writeHead(200, { 'content-length': FILE.length });
      res.write(FILE.subarray(0, 80_000), () => setTimeout(() => res.destroy(), 20));
    };
    const d = dest();
    const notes: string[] = [];
    await downloadFile({ url: `${base}/drop.bin`, dest: d, onProgress: (p) => p.note && notes.push(p.note) });
    expect(readFileSync(d).equals(FILE)).toBe(true);
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets).toHaveLength(2);
    expect(gets[1].range).toMatch(/^bytes=\d+-$/);
    expect(Number(gets[1].range!.match(/\d+/)![0])).toBeGreaterThan(0);
    expect(notes[0]).toMatch(/^retrying \(2\/8\) after .*connection dropped/);
  });

  it('starts over when the server ignores the Range and sends the whole file', async () => {
    const d = dest();
    writeFileSync(`${d}.part`, FILE.subarray(0, 1000));
    route = (req, res) => {
      res.writeHead(200, { 'content-length': FILE.length });
      res.end(req.method === 'HEAD' ? undefined : FILE);
    };
    await downloadFile({ url: `${base}/norange.bin`, dest: d });
    expect(readFileSync(d).equals(FILE)).toBe(true);
  });

  it('tries again after a 503, then succeeds', async () => {
    route = (req, res, gets) => {
      if (req.method === 'GET' && gets === 1) {
        res.writeHead(503);
        return res.end('busy');
      }
      serveFile(req, res);
    };
    const d = dest();
    await downloadFile({ url: `${base}/busy.bin`, dest: d });
    expect(readFileSync(d).equals(FILE)).toBe(true);
    expect(waits).toHaveLength(1);
  });

  it('waits as long as Retry-After says on a 429', async () => {
    route = (req, res, gets) => {
      if (req.method === 'GET' && gets <= 2) {
        res.writeHead(429, { 'retry-after': '7' });
        return res.end('slow down');
      }
      serveFile(req, res);
    };
    const d = dest();
    const notes: string[] = [];
    await downloadFile({ url: `${base}/limited.bin`, dest: d, onProgress: (p) => p.note && notes.push(p.note) });
    expect(waits).toEqual([7000, 7000]);
    expect(notes).toEqual([expect.stringMatching(/^retrying \(2\/8\) after .*429.*in 7 s$/), expect.stringMatching(/^retrying \(3\/8\) after/)]);
  });

  it('aborts a stalled connection and resumes it', async () => {
    route = (req, res, gets) => {
      if (req.method === 'HEAD' || gets > 1) return serveFile(req, res);
      // Sends a bit, then nothing at all (but keeps the connection open).
      res.writeHead(200, { 'content-length': FILE.length });
      res.write(FILE.subarray(0, 50_000));
    };
    const d = dest();
    await downloadFile({ url: `${base}/stall.bin`, dest: d, stallMs: 300 });
    expect(readFileSync(d).equals(FILE)).toBe(true);
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets).toHaveLength(2);
    expect(gets[1].range).toBe('bytes=50000-');
  });

  it('follows the redirect to the CDN, checks the sha256 Hugging Face gives, and downloads again on a mismatch', async () => {
    let corrupt = true;
    route = (req, res) => {
      if (req.url!.startsWith('/repo/resolve/')) {
        // Like huggingface.co: a redirect to the CDN carrying the LFS size and sha256.
        res.writeHead(302, { location: '/cdn/blob', 'x-linked-size': String(FILE.length), 'x-linked-etag': `"${SHA}"` });
        return res.end();
      }
      if (req.method === 'GET' && corrupt) {
        corrupt = false;
        const bad = Buffer.from(FILE);
        bad[123] ^= 0xff;
        return serveFile(req, res, bad);
      }
      serveFile(req, res);
    };
    const d = dest();
    const notes: string[] = [];
    await downloadFile({ url: `${base}/repo/resolve/main/model.gguf`, dest: d, token: 'hf_fake', onProgress: (p) => p.note && notes.push(p.note) });
    expect(readFileSync(d).equals(FILE)).toBe(true);
    expect(notes[0]).toMatch(/checksum did not match/);
    expect(calls.filter((c) => c.url === '/cdn/blob' && c.method === 'GET')).toHaveLength(2);
    // The token goes to the hub; the second request for the same origin keeps it too (same host in this fake).
    expect(calls[0].auth).toBe('Bearer hf_fake');
  });

  it('stops at once with a clear message for a gated model (401/403)', async () => {
    route = (_req, res) => {
      res.writeHead(403);
      res.end('gated');
    };
    const err = (await downloadFile({ url: `${base}/gated.bin`, dest: dest(), what: 'Llama' }).catch((e) => e)) as DownloadError;
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.kind).toBe('gated');
    expect(err.message).toMatch(/^Llama: .*HTTP 403.*needs your Hugging Face token.*accept its licence on huggingface\.co/);
    expect(calls).toHaveLength(1);
    expect(waits).toHaveLength(0);
  });

  it('gives up after 8 tries in a row without progress, and keeps the .part to resume later', async () => {
    route = (req, res) => {
      if (req.method === 'HEAD') return serveFile(req, res);
      res.writeHead(502);
      res.end();
    };
    const d = dest();
    writeFileSync(`${d}.part`, FILE.subarray(0, 10));
    const err = (await downloadFile({ url: `${base}/down.bin`, dest: d }).catch((e) => e)) as Error;
    expect(err.message).toMatch(/HTTP 502.*gave up after 8 tries/);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(8);
    expect(waits).toHaveLength(7);
    expect(existsSync(`${d}.part`)).toBe(true);
  });

  it('refuses a file bigger than maxBytes', async () => {
    route = (req, res) => serveFile(req, res);
    const err = (await downloadFile({ url: `${base}/big.bin`, dest: dest(), maxBytes: 1000 }).catch((e) => e)) as DownloadError;
    expect(err.kind).toBe('toobig');
  });

  it('can be cancelled', async () => {
    route = (req, res) => {
      if (req.method === 'HEAD') return serveFile(req, res);
      res.writeHead(200, { 'content-length': FILE.length });
      res.write(FILE.subarray(0, 1000));
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const err = (await downloadFile({ url: `${base}/cancel.bin`, dest: dest(), signal: ac.signal }).catch((e) => e)) as DownloadError;
    expect(err.kind).toBe('cancelled');
  });
});

describe('retry helpers', () => {
  it('reads Retry-After as seconds or a date', () => {
    expect(retryAfterMs('7')).toBe(7000);
    expect(retryAfterMs(new Date(Date.now() + 10_000).toUTCString())).toBeGreaterThan(8000);
    expect(retryAfterMs('99999')).toBe(300_000);
    expect(retryAfterMs(null)).toBeUndefined();
  });

  it('sorts error messages into gated / disk / not found', () => {
    expect(classifyMessage('pull model manifest: 401: {"error":"Access to model x/y is restricted"}')).toBe('gated');
    expect(classifyMessage('write /root/.ollama/models/blobs/sha256-x: no space left on device')).toBe('disk');
    expect(classifyMessage('[Errno 28] No space left on device')).toBe('disk');
    expect(classifyMessage('pull model manifest: file does not exist')).toBe('notfound');
    expect(classifyMessage('max retries exceeded: read tcp: connection reset by peer')).toBeUndefined();
    expect(friendlyMessage('Download x', 'no space left on device')).toMatch(/^Download x: the disk is full/);
  });

  it('formats the retry line', () => {
    expect(retryLine({ attempt: 3, maxTries: 8, reason: 'HTTP 503', waitMs: 4000 })).toBe('retrying (3/8) after HTTP 503, in 4 s');
  });

  it('starts the count over after a try that made progress', async () => {
    let tries = 0;
    let progress = 0;
    let seen = 0;
    const r = await withRetries(
      async () => {
        tries++;
        if (tries < 12) {
          progress++;
          throw new Error('dropped');
        }
        return 'ok';
      },
      {
        maxTries: 3,
        madeProgress: () => {
          const moved = progress > seen;
          seen = progress;
          return moved;
        },
      },
    );
    expect(r).toBe('ok');
    expect(tries).toBe(12);
  });
});

describe('ollama pull with retries', () => {
  async function* stream(lines: { status: string; total?: number; completed?: number }[], fail?: string) {
    for (const l of lines) yield l;
    if (fail) throw new Error(fail);
  }

  it('pulls again after a broken-off pull (Ollama resumes the layers itself) and shows the retry', async () => {
    let tries = 0;
    const statuses: string[] = [];
    await pullWithRetries(
      (() => {
        tries++;
        if (tries === 1) return stream([{ status: 'pulling abc', total: 100, completed: 40 }], 'Ollama pull m: unexpected EOF');
        if (tries === 2) return stream([{ status: 'pulling abc', total: 100, completed: 40 }]); // ended without "success"
        return stream([{ status: 'pulling abc', total: 100, completed: 100 }, { status: 'success' }]);
      }) as never,
      'hf.co/x/y:Q4_K_M',
      new AbortController().signal,
      (p) => statuses.push(p.status),
    );
    expect(tries).toBe(3);
    expect(statuses).toContain('success');
    expect(statuses.filter((s) => s.startsWith('retrying'))).toEqual([expect.stringMatching(/^retrying \(2\/8\) after .*unexpected EOF/), expect.stringMatching(/^retrying \(3\/8\) after the download stopped before it finished/)]);
  });

  it('does not retry a gated model or a full disk', async () => {
    for (const msg of ['Ollama pull m: pull model manifest: 401: unauthorized', 'Ollama pull m: write: no space left on device']) {
      let tries = 0;
      const err = (await pullWithRetries(
        (() => {
          tries++;
          return stream([], msg);
        }) as never,
        'm',
        new AbortController().signal,
        () => {},
      ).catch((e) => e)) as Error;
      expect(err.message).toBe(msg);
      expect(tries).toBe(1);
    }
  });
});
