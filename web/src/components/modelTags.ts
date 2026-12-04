import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ModelTagMap } from './modelPickerLogic';

// The user's own model tags (Settings → Models), loaded once and shared by every picker on the page; saving one
// updates all of them at once.

let cache: ModelTagMap = {};
let loading: Promise<void> | undefined;
let loadedAt = 0;
const listeners = new Set<(m: ModelTagMap) => void>();

const publish = () => listeners.forEach((l) => l(cache));

export function reloadModelTags(): Promise<void> {
  loading = api<ModelTagMap>('/api/model-tags', { quiet: true })
    .then((m) => {
      cache = m && typeof m === 'object' ? m : {};
      loadedAt = Date.now();
      publish();
    })
    .catch(() => {})
    .finally(() => (loading = undefined));
  return loading;
}

/** The tag map; refreshed when older than a minute. */
export function useModelTags(): ModelTagMap {
  const [tags, setTags] = useState(cache);
  useEffect(() => {
    listeners.add(setTags);
    if (!loading && Date.now() - loadedAt > 60_000) void reloadModelTags();
    return () => void listeners.delete(setTags);
  }, []);
  return tags;
}

/** Saves one model's tags (an empty list removes them); every picker updates. */
export async function saveModelTags(providerId: string, model: string, tags: string[]): Promise<string[]> {
  const r = await api<{ tags: string[] }>('/api/model-tags', { method: 'PUT', body: { providerId, model, tags } });
  const key = `${providerId}/${model}`;
  const next = { ...cache };
  if (r.tags.length) next[key] = r.tags;
  else delete next[key];
  cache = next;
  publish();
  return r.tags;
}
