// R292: every model Blender makes gets its video by itself: the first page of the owner that shows the card draws it, one
// video at a time, and the card shows how far it is. This part is small; drawing (three.js) is loaded when it is needed.
import { useSyncExternalStore } from 'react';
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';

/** R295: a model made from a picture: what its film shows. */
export interface MeshSource {
  picture: string;
  glb: string;
  /** "reference picture 7". */
  from?: string;
}
export type VideoState = { share: number } | { path: string; name: string } | { error: string };
const states = new Map<string, VideoState>();
const jobs = new Map<string, { ctl: AbortController; done: Promise<{ path: string; name: string } | undefined> }>();
const subs = new Set<() => void>();
const put = (build: string, s: VideoState | undefined) => {
  if (s) states.set(build, s);
  else states.delete(build);
  for (const f of subs) f();
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
export const useVideo = (build: string | undefined) => {
  const get = () => (build ? states.get(build) : undefined);
  return useSyncExternalStore(subscribe, get, get);
};

let line: Promise<unknown> = Promise.resolve();
/** The video of this build: the one that is there, or a new one (after the others that are being made). */
export function wantVideo(chat: string, build: string, title: string, mesh?: MeshSource): Promise<{ path: string; name: string } | undefined> {
  const has = states.get(build);
  if (has && 'path' in has) return Promise.resolve(has);
  const busy = jobs.get(build);
  if (busy) return busy.done;
  const ctl = new AbortController();
  put(build, { share: 0 });
  const work = async () => {
    try {
      ctl.signal.throwIfAborted();
      const v = await import('./buildVideo');
      const told = (share: number) => put(build, { share });
      const f = mesh ? await v.makeMeshVideo(chat, build, title, mesh, told, ctl.signal) : await v.makeVideo(chat, build, title, await v.loadSteps(build, ctl.signal), told, ctl.signal);
      put(build, f);
      return f;
    } catch (e) {
      put(build, ctl.signal.aborted ? undefined : { error: (e as Error).message });
      return undefined;
    } finally {
      jobs.delete(build);
    }
  };
  const done = line.then(work, work);
  line = done;
  jobs.set(build, { ctl, done });
  return done;
}
export const stopVideo = (build: string) => jobs.get(build)?.ctl.abort();

const asked = new Set<string>();
/** By itself, once per page: is there a video of this build? No: make it. Not over a phone's mobile data (30 MB goes up). */
export async function videoByItself(chat: string, build: string, title: string, mesh?: MeshSource) {
  if (asked.has(build)) return;
  asked.add(build);
  try {
    const r = await api<{ path?: string; name?: string; busy?: boolean }>(`/api/chats/${encodeURIComponent(chat)}/build3d/video`, { body: { build, look: true } });
    if (r.path) return put(build, { path: r.path, name: r.name ?? 'video.mp4' });
    const net = (navigator as { connection?: { type?: string; saveData?: boolean } }).connection;
    if (r.busy || net?.saveData || net?.type === 'cellular') return;
    await wantVideo(chat, build, title, mesh);
  } catch {
    asked.delete(build); // the button is still there
  }
}

export function saveAs(f: { path: string; name: string }) {
  const a = document.createElement('a');
  a.href = fileUrl(f.path, false);
  a.download = f.name;
  a.click();
}
