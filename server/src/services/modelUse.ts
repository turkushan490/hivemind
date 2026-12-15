// R104: what loaded a local model and what used it last ("Model test", "Chat “…”", "Workflow “…”", "API: …", "Kept warm").
// The caller is carried with AsyncLocalStorage, so the Ollama adapter can note it on every call without passing it down.
import { AsyncLocalStorage } from 'node:async_hooks';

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
const uses = new Map<string, ModelUse>();
const key = (base: string, model: string) => `${base.replace(/\/+$/, '')}|${model.replace(/:latest$/, '')}`;

/** A call to `model` on the Ollama at `base`; `loads` = it was not in memory, so this call loads it. */
export function noteUse(base: string, model: string, loads: boolean, source = currentUse() ?? 'HiveMind (background)'): void {
  const k = key(base, model);
  const u = uses.get(k) ?? {};
  const now = Date.now();
  if (loads) Object.assign(u, { loadedBy: source, loadedAt: now });
  Object.assign(u, { lastBy: source, lastAt: now });
  uses.set(k, u);
}
export const modelUse = (base: string, model: string): ModelUse | undefined => uses.get(key(base, model));
export const resetModelUse = () => uses.clear();
