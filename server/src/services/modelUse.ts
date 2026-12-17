// R104: what loaded a local model and what used it last ("Model test", "Chat “…”", "Workflow “…”", "API: …", "Kept warm").
// The caller is carried with AsyncLocalStorage, so the Ollama adapter can note it on every call without passing it down.
import { AsyncLocalStorage } from 'node:async_hooks';
import { getSetting, setSetting } from '../db/index.js';

const als = new AsyncLocalStorage<string>();

/** Run `fn` as `source`: every model call inside it (also async ones it starts) is noted as that. */
export const useAs = <T>(source: string, fn: () => T): T => als.run(source, fn);
/** Mark the rest of the current async flow (a request handler) as `source`. */
export const useFromHere = (source: string) => als.enterWith(source);
export const currentUse = () => als.getStore();

export interface ModelUse {
  loadedBy?: string;
  loadedAt?: number;
  lastBy?: string;
  lastAt?: number;
}
// R107: kept in the database, so a HiveMind restart (every update) no longer turns its own models into "loaded outside".
const STORE_KEY = 'models.use';
const uses = new Map<string, ModelUse>();
let loaded = false;
function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = getSetting(STORE_KEY);
    const cut = Date.now() - 7 * 86_400_000;
    if (raw) for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, ModelUse>)) if ((v.lastAt ?? 0) > cut) uses.set(k, v);
  } catch {
    /* a broken value starts empty */
  }
}
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    try {
      setSetting(STORE_KEY, JSON.stringify(Object.fromEntries(uses)));
    } catch {
      /* the database may be closed (tests, shutdown) */
    }
  }, 5_000);
  saveTimer.unref?.();
}
const key = (base: string, model: string) => `${base.replace(/\/+$/, '')}|${model.replace(/:latest$/, '')}`;

/** A call to `model` on the Ollama at `base`; `loads` = it was not in memory, so this call loads it. */
export function noteUse(base: string, model: string, loads: boolean, source = currentUse() ?? 'HiveMind (background)'): void {
  ensureLoaded();
  const k = key(base, model);
  const u = uses.get(k) ?? {};
  const now = Date.now();
  if (loads) Object.assign(u, { loadedBy: source, loadedAt: now });
  Object.assign(u, { lastBy: source, lastAt: now });
  uses.set(k, u);
  saveSoon();
}
export const modelUse = (base: string, model: string): ModelUse | undefined => (ensureLoaded(), uses.get(key(base, model)));
export const resetModelUse = () => {
  uses.clear();
  loaded = true;
  clearTimeout(saveTimer);
  saveTimer = undefined;
};
