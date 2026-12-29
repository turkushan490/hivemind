// R305: what a stopped or failed Ollama download leaves in its model folder. Ollama has no call to delete that, and the
// Ollama inside HiveMind does not clean up at its start (OLLAMA_NOPRUNE), so HiveMind does it when somebody presses Delete.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BLOB = /^sha256-([0-9a-f]{64})(-partial.*)?$/;

/** Every digest a model in this folder uses. Throws when a manifest cannot be read: then nothing may be called unused. */
function usedDigests(dir: string): Set<string> {
  const used = new Set<string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else for (const m of readFileSync(join(d, e.name), 'utf8').matchAll(/sha256[:-]([0-9a-f]{64})/g)) used.add(m[1]);
    }
  };
  walk(join(dir, 'manifests'));
  return used;
}

/** The files in the folder that no model uses: half downloads and layers of a model that never got finished. `only`: just these digests. */
export function unusedBlobs(dir: string, only?: ReadonlySet<string>): { path: string; size: number }[] {
  const blobs = join(dir, 'blobs');
  if (!existsSync(blobs) || !existsSync(join(dir, 'manifests'))) return [];
  try {
    const used = usedDigests(dir);
    return readdirSync(blobs).flatMap((name) => {
      const m = BLOB.exec(name);
      if (!m || used.has(m[1]) || (only && !only.has(m[1]))) return [];
      return [{ path: join(blobs, name), size: statSync(join(blobs, name)).size }];
    });
  } catch {
    return [];
  }
}

export const bytesOf = (files: { size: number }[]) => files.reduce((n, f) => n + f.size, 0);
export function removeBlobs(files: { path: string }[]) {
  for (const f of files) rmSync(f.path, { force: true });
}
