// R303: model files somebody put on the server themselves (/data/models-gguf/<name>/…gguf): shown on the Models page and
// added to Ollama from there. A model may come in parts (…-00001-of-00002.gguf) and with an mmproj file (its eyes);
// Ollama gets them all under their own names and puts them together. Ollama itself splits a big one over GPU and RAM.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { config } from '../config.js';

export const ggufDir = () => join(config.dataDir, 'models-gguf');
export interface GgufModel {
  /** Folder and first file: what the page sends back. */
  id: string;
  /** The name it gets in Ollama. */
  name: string;
  files: string[];
  sizeBytes: number;
  /** It has an mmproj file: it can look at pictures. */
  sees: boolean;
  /** Not usable yet, and why. */
  problem?: string;
  /** Something writes it right now: not to be deleted. */
  busy?: boolean;
}
const PART = /-(\d{5})-of-(\d{5})\.gguf$/i;
const EYES = /mmproj/i;
/** A file that is still coming in, or whose download broke off. */
const HALF = /\.gguf\.(?:part|partial|tmp|incomplete|aria2|crdownload)$/i;
const STILL_MS = 10 * 60_000;
const QUANT = /[-_.]((?:UD-|AD-)?(?:IQ\d_[A-Z]+|Q\d_K(?:_(?:XL|[SML]))?|Q\d_\d|BF16|F16|F32))$/i;

/** "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf" → "qwen4-35b-a3b-uncensored:ad-iq3_s". */
export function ollamaName(file: string): string {
  const stem = basename(file).replace(PART, '').replace(/\.gguf$/i, '');
  const q = QUANT.exec(stem);
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-_.]+|[-_.]+$/g, '');
  return `${clean(q ? stem.slice(0, q.index) : stem).slice(0, 80)}${q ? `:${clean(q[1])}` : ''}`;
}

/** What the download script wrote down per file ("path: OK" / "path: FAILED"); a file it does not name is not judged. */
export function logSays(log: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of log.matchAll(/^(?:.*[\\/])?([^\\/\n]+\.gguf):\s*(\S.*)$/gim)) out.set(m[1].toLowerCase(), m[2].trim());
  return out;
}

export function ggufModels(dir = ggufDir()): GgufModel[] {
  if (!existsSync(dir)) return [];
  const said = logSays(existsSync(join(dir, 'get.log')) ? readFileSync(join(dir, 'get.log'), 'utf8').slice(-200_000) : '');
  const out: GgufModel[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const names = readdirSync(join(dir, d.name));
    for (const f of names.filter((x) => HALF.test(x))) {
      const s = statSync(join(dir, d.name, f));
      const busy = Date.now() - s.mtimeMs < STILL_MS;
      out.push({ id: `${d.name}/${f}`, name: ollamaName(f.replace(/\.[^.]+$/, '')), files: [f], sizeBytes: s.size, sees: false, problem: busy ? 'it is still coming in' : 'the download broke off', ...(busy && { busy }) });
    }
    const all = names.filter((f) => /\.gguf$/i.test(f)).sort();
    const eyes = all.find((f) => EYES.test(f));
    const mains = all.filter((f) => !EYES.test(f));
    for (const first of mains.filter((f) => !PART.test(f) || PART.exec(f)![1] === '00001')) {
      const part = PART.exec(first);
      const want = part ? Array.from({ length: Number(part[2]) }, (_, i) => first.replace(PART, `-${String(i + 1).padStart(5, '0')}-of-${part[2]}.gguf`)) : [first];
      const files = [...want.filter((f) => mains.includes(f)), ...(eyes ? [eyes] : [])];
      const missing = want.length - want.filter((f) => mains.includes(f)).length;
      const bad = files.find((f) => said.has(f.toLowerCase()) && !/^OK\b/i.test(said.get(f.toLowerCase())!));
      out.push({
        id: `${d.name}/${first}`,
        name: ollamaName(first),
        files,
        sizeBytes: files.reduce((a, f) => a + statSync(join(dir, d.name, f)).size, 0),
        sees: !!eyes,
        ...(missing ? { problem: `${missing} of the ${want.length} parts ${missing === 1 ? 'is' : 'are'} missing` } : bad ? { problem: `the download check says "${said.get(bad.toLowerCase())}" for ${bad}` } : {}),
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Deletes the files of one entry. The eyes file stays while another model in that folder uses it; an empty folder goes. */
export function deleteGguf(id: string, dir = ggufDir()): boolean {
  const all = ggufModels(dir);
  const m = all.find((x) => x.id === id);
  if (!m) return false;
  if (m.busy) throw new Error('This file is still coming in: stop that download first');
  const folder = m.id.slice(0, m.id.indexOf('/'));
  const others = new Set(all.filter((x) => x !== m && x.id.startsWith(`${folder}/`)).flatMap((x) => x.files));
  for (const f of m.files) if (!others.has(f)) rmSync(join(dir, folder, f), { force: true });
  if (!readdirSync(join(dir, folder)).length) rmdirSync(join(dir, folder));
  return true;
}

/** Files (parts, mmproj) into one Ollama model: each is uploaded as a blob, then the model is made from them. Ollama reads
 *  the chat template from the GGUF. `tell` follows the bytes: every file is read twice (its checksum, then the upload). */
export async function putInOllama(files: readonly string[], name: string, ollamaUrl: string, o: { signal?: AbortSignal; tell?: (p: { status: string; completed: number; total: number; digest?: string }) => void } = {}) {
  const base = ollamaUrl.replace(/\/+$/, '');
  const total = files.reduce((a, f) => a + statSync(f).size, 0) * 2;
  let completed = 0;
  const digests: Record<string, string> = {};
  const count = (status: string) =>
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        completed += chunk.length;
        o.tell?.({ status, completed, total });
        done(null, chunk);
      },
    });
  for (const [i, file] of files.entries()) {
    const n = files.length > 1 ? ` (file ${i + 1} of ${files.length})` : '';
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal: o.signal }).pipe(count(`reading${n}`))) hash.update(chunk as Buffer);
    const digest = `sha256:${hash.digest('hex')}`;
    digests[basename(file)] = digest;
    o.tell?.({ status: `reading${n}`, completed, total, digest });
    const head = await fetch(`${base}/api/blobs/${digest}`, { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
    if (head.ok) {
      completed += statSync(file).size;
      continue;
    }
    const up = await fetch(`${base}/api/blobs/${digest}`, {
      method: 'POST',
      body: Readable.toWeb(createReadStream(file).pipe(count(`copying into Ollama${n}`))) as unknown as RequestInit['body'],
      headers: { 'content-length': String(statSync(file).size) },
      duplex: 'half',
      signal: o.signal,
    } as RequestInit);
    if (!up.ok) throw new Error(`Ollama refused the model file: HTTP ${up.status} ${(await up.text().catch(() => '')).slice(0, 200)}`);
  }
  o.tell?.({ status: 'making the model', completed: total, total });
  const res = await fetch(`${base}/api/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: name, files: digests, stream: false }),
    signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(30 * 60_000)]) : AbortSignal.timeout(30 * 60_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; status?: string };
  if (!res.ok || data.error) throw new Error(`Ollama could not create ${name}: ${data.error ?? `HTTP ${res.status}`}`);
}
