// R219: after a server update an open page still asks for its old files (assets/Model3dViewer-<hash>.js), which are
// gone: "Failed to fetch dynamically imported module". The page then reloads itself ONCE (remembered per failing address
// in sessionStorage, so never a loop) and logs it as a notice. Not while a recording or an upload runs. Still failing
// after that reload: a problem, with a readable card and a Reload button.
import { reportProblem } from './notify';

const KEY = 'hm.chunkReload';

const text = (err: unknown) => (err instanceof Error ? err.message : String((err as { message?: unknown } | undefined)?.message ?? err ?? ''));

/** A lazy page part (a JS or CSS file of the build) that could not be loaded. */
export const isStaleChunk = (err: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError/i.test(text(err));

/** The failing file's address (the whole message when it names none). */
export const chunkAddress = (err: unknown) => {
  const m = text(err);
  return (m.match(/https?:\/\/[^\s'"]+|\/assets\/[^\s'"]+/)?.[0] ?? m).slice(0, 300);
};

export type ChunkVerdict = 'reload' | 'busy' | 'again';

/**
 * Pure: reload once per failing address. The same address again (this tab already reloaded for it) = 'again', never
 * another reload; something running that a reload would cut off = 'busy' (nothing remembered: a later try may reload).
 */
export function decideReload(address: string, store: Pick<Storage, 'getItem' | 'setItem'>, busy: string | undefined): ChunkVerdict {
  let seen: string | null = null;
  try {
    seen = store.getItem(KEY);
  } catch {}
  if (seen === address) return 'again';
  if (busy) return 'busy';
  try {
    store.setItem(KEY, address);
  } catch {
    return 'again'; // can't remember it: no reload, or it could loop
  }
  return 'reload';
}

// ---- what a reload would cut off: a microphone in use, or an upload on its way ----

const streams = new Set<MediaStream>();
let uploads = 0;
const bigBody = (b: unknown) => b instanceof Blob || b instanceof FormData || b instanceof ArrayBuffer || (typeof b === 'string' && b.length > 100_000);

/** Watches getUserMedia and fetch (once, at the start of the page) so busyWith can tell. */
export function watchBusy() {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (md?.getUserMedia) {
    const gum = md.getUserMedia.bind(md);
    md.getUserMedia = async (c?: MediaStreamConstraints) => {
      const s = await gum(c);
      streams.add(s);
      return s;
    };
  }
  if (typeof window !== 'undefined' && window.fetch) {
    const f = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!bigBody(init?.body)) return f(input, init);
      uploads++;
      try {
        return await f(input, init);
      } finally {
        uploads--;
      }
    };
  }
}

/** 'a recording' / 'an upload' while one runs; undefined when a reload is safe. */
export function busyWith(): string | undefined {
  for (const s of streams) {
    if (s.getTracks().some((t) => t.readyState === 'live')) return 'a recording';
    streams.delete(s);
  }
  return uploads > 0 ? 'an upload' : undefined;
}

/** This page load's verdict per address: one failure reaches several handlers (boundary, StrictMode, a rejection). */
const handled = new Map<string, ChunkVerdict>();

/** Handles a failed lazy load: reloads once (a notice), or logs why not. undefined = not a stale page part. */
export function handleStaleChunk(err: unknown): ChunkVerdict | undefined {
  if (!isStaleChunk(err)) return undefined;
  const address = chunkAddress(err);
  const before = handled.get(address);
  if (before) return before;
  const busy = busyWith();
  let store: Storage | undefined;
  try {
    store = sessionStorage;
  } catch {}
  const v = store ? decideReload(address, store, busy) : 'again';
  handled.set(address, v);
  const stack = err instanceof Error ? err.stack : undefined;
  if (v === 'reload') {
    reportProblem(`Page reloaded itself after a HiveMind update (an old page file was gone): ${address}`, stack, 'notice');
    setTimeout(() => location.reload(), 300);
  } else if (v === 'busy') reportProblem(`Page needs a reload after a HiveMind update; not done by itself while ${busy} runs: ${address}`, stack, 'notice');
  else reportProblem(`Page part could not be loaded, also not after a reload: ${text(err)}`, stack);
  return v;
}
