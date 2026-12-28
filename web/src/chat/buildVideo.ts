// R292: the .mp4 of how a model was made: every picture of the film is drawn here with the same scene as the player, and
// ffmpeg on the server makes the file, kept next to the model.
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';
import { BuildScene } from './buildScene';
import type { MeshSource } from './buildVideoStore';
import { FILM_S, MeshFilm, meshWords } from './meshFilm';
import { angleAt, clockOf, readLines, stepText, type Steps, whereAt } from './buildSteps';

export const EMPTY: Steps = { steps: [] };

export async function loadSteps(path: string, signal: AbortSignal): Promise<Steps> {
  const res = await fetch(fileUrl(path), { signal });
  if (!res.ok) throw new Error(res.status === 404 ? 'The steps of this model are not there any more' : `The steps could not be fetched (HTTP ${res.status})`);
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser is too old to play it');
  const text = await new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text();
  const data = readLines(EMPTY, text.split('\n'));
  if (!data.steps.length) throw new Error('There are no steps to show for this model');
  return data;
}

const W = 1280;
const H = 720;
/** Draws a film picture by picture and sends it to the server, a second at a time. Returns the finished file. */
async function makeFilm(chat: string, path: string, seconds: number, draw: (g: CanvasRenderingContext2D, t: number) => { left: string; right?: string }, progress: (share: number) => void, signal: AbortSignal): Promise<{ path: string; name: string }> {
  const base = `/api/chats/${encodeURIComponent(chat)}/build3d/video`;
  const begun = await api<{ video?: string; fps?: number; path?: string; name?: string }>(base, { body: { build: path } });
  if (begun.path) return { path: begun.path, name: begun.name ?? 'video.mp4' };
  try {
    const fps = begun.fps ?? 24;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d')!;
    const total = Math.round(seconds * fps);
    const send = async (q: string, body?: Blob) => {
      const r = await fetch(`${base}/${begun.video}?${q}`, { method: 'POST', signal, ...(body && { body, headers: { 'content-type': 'application/octet-stream' } }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string; path?: string; name?: string };
      if (!r.ok) throw new Error(j.error ?? `The video could not be made (HTTP ${r.status})`);
      return j;
    };
    let batch: Blob[] = [];
    // One second goes up while the next one is drawn.
    let sending: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < total; i++) {
      if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
      const words = draw(g, i / fps);
      const shade = g.createLinearGradient(0, H - 130, 0, H);
      shade.addColorStop(0, 'rgba(0,0,0,0)');
      shade.addColorStop(1, 'rgba(0,0,0,.7)');
      g.fillStyle = shade;
      g.fillRect(0, H - 130, W, 130);
      g.fillStyle = '#e6edf3';
      g.font = '600 30px system-ui, sans-serif';
      g.fillText(words.left, 40, H - 44, W - 260);
      if (words.right) {
        g.fillStyle = '#8b949e';
        g.font = '22px system-ui, sans-serif';
        g.textAlign = 'right';
        g.fillText(words.right, W - 40, H - 44);
        g.textAlign = 'left';
      }
      // toBlob waits for an idle moment of the browser (0.4 s a picture here); this takes a few milliseconds.
      const b64 = atob(cv.toDataURL('image/jpeg', 0.82).split(',')[1] ?? '');
      if (!b64) throw new Error('This browser could not draw the video');
      batch.push(new Blob([Uint8Array.from(b64, (c) => c.charCodeAt(0))]));
      if (i % 4 === 3) await new Promise((r) => setTimeout(r, 0));
      if (batch.length === fps || i === total - 1) {
        await sending;
        const n = batch.length;
        sending = send(`n=${n}`, new Blob(batch));
        sending.catch(() => {});
        batch = [];
        progress(i / total);
      }
    }
    await sending;
    const done = await send('end=1');
    return { path: done.path!, name: done.name ?? 'video.mp4' };
  } catch (e) {
    void api(`${base}/${begun.video}`, { method: 'DELETE' }).catch(() => {});
    throw e;
  }
}

export async function makeVideo(chat: string, path: string, title: string, data: Steps, progress: (share: number) => void, signal: AbortSignal) {
  const gl = document.createElement('canvas');
  const scene = new BuildScene(gl, { ratio: 1 });
  try {
    scene.size(W, H);
    scene.load(data.steps, true);
    const clock = clockOf(data.steps);
    return await makeFilm(
      chat,
      path,
      clock.total,
      (g, t) => {
        const { k, u } = whereAt(clock, t);
        scene.draw(k, u, angleAt(clock, t));
        g.drawImage(gl, 0, 0, W, H);
        const building = k >= 0 && t < clock.built;
        return { left: building ? stepText(data.steps[k]) : title, ...(building && { right: `${k + 1} / ${data.steps.length}` }) };
      },
      progress,
      signal,
    );
  } finally {
    scene.dispose();
  }
}

/** R295: a model made from a picture: the picture, then the finished model all around. path: its recipe (.mesh.json). */
export async function makeMeshVideo(chat: string, path: string, title: string, mesh: MeshSource, progress: (share: number) => void, signal: AbortSignal) {
  const film = await MeshFilm.load(mesh, signal);
  try {
    return await makeFilm(
      chat,
      path,
      FILM_S,
      (g, t) => {
        film.draw(g, W, H, t);
        return { left: meshWords(mesh.from, title, t) };
      },
      progress,
      signal,
    );
  } finally {
    film.dispose();
  }
}
