// R301 D3: a graphics card for Code-Any-Shape. A card with enough memory really empty is used at once; else the models on
// it that nobody needs go off it first (the rules of "Unload the model when done", R296); else there is no room and the
// chat builds without this helper. It never waits for somebody else's work and never stops it.
import type { RouterStatus } from '@hivemind/shared';
import { usableRows, resolverFor } from '../api/providers.js';
import type { User } from '../api/auth.js';
import { hostBusy, holdHost } from '../engine/run.js';
import { listGpus } from '../engines/localEngine.js';
import { allowedFor } from './access.js';
import type { DraftTurn } from './anyShape.js';
import { gpuLabel, reallyFree, routerStatus } from './routerStatus.js';
import { modelNeeded } from './unloadWhenDone.js';

type Route = RouterStatus['routes'][number];
export interface RoomDeps {
  routes(): Promise<Route[]>;
  /** May this model leave the card now? */
  need(model: string): Promise<'keep' | 'wait' | 'free'>;
  unload(model: string): Promise<void>;
  wait(ms: number): Promise<void>;
}
const mb = (b: number) => Math.round(b / 1024 ** 2);

/** A card with needMb really empty, after idle models made room; or why there is none. */
export async function makeRoom(d: RoomDeps, needMb: number, note: (t: string) => void): Promise<{ uuid: string; name: string } | { none: string }> {
  const bytes = needMb * 1024 ** 2;
  const cards = async () => (await d.routes()).filter((r) => !r.cpu && r.uuid);
  const all = await cards();
  const roomy = (r: Route) => (reallyFree(r) ?? 0) >= bytes;
  const at = (r: Route) => ({ uuid: r.uuid!, name: gpuLabel(r.name) });
  const now = all.filter(roomy).sort((a, b) => Number(a.busy) - Number(b.busy) || reallyFree(b)! - reallyFree(a)!)[0];
  if (now) return at(now);
  // Free memory in the router's sense counts the models it could unload: only such a card can get enough room.
  const could = all.filter((r) => (r.freeBytes ?? 0) >= bytes).sort((a, b) => (reallyFree(b) ?? 0) - (reallyFree(a) ?? 0));
  let why = all.length ? `no graphics card here can give ${mb(bytes)} MB (the most is ${Math.max(0, ...all.map((r) => mb(r.freeBytes ?? 0)))} MB on the ${gpuLabel([...all].sort((a, b) => (b.freeBytes ?? 0) - (a.freeBytes ?? 0))[0].name)})` : 'no graphics card was found';
  for (const r of could) {
    const name = gpuLabel(r.name);
    if (r.busy) {
      why = `the ${name} is answering something else`;
      continue;
    }
    const need = await Promise.all(r.models.map(async (m) => ({ m, need: await d.need(m.model) })));
    const idle = need.filter((x) => x.need === 'free');
    if ((reallyFree(r) ?? 0) + idle.reduce((a, x) => a + x.m.vramBytes, 0) < bytes) {
      why = `the ${name} is in use by ${need.filter((x) => x.need !== 'free').map((x) => x.m.model).join(' and ') || 'another program'}`;
      continue;
    }
    // The biggest first, and no more than needed.
    let free = reallyFree(r) ?? 0;
    for (const { m } of idle.sort((a, b) => b.m.vramBytes - a.m.vramBytes)) {
      if (free >= bytes) break;
      note(`Taking ${m.model} off the ${name}: nobody uses it now`);
      await d.unload(m.model).catch(() => {});
      free += m.vramBytes;
    }
    for (let i = 0; i < 20; i++) {
      const again = (await cards()).find((x) => x.uuid === r.uuid);
      if (again && roomy(again)) return at(again);
      await d.wait(1000);
    }
    why = `the ${name} did not get empty`;
  }
  return { none: why };
}

export async function draftTurn(user: User, o: { signal: AbortSignal; needMb: number; note(t: string): void }): Promise<DraftTurn> {
  const resolve = resolverFor(user);
  const rows = usableRows(user, allowedFor(user)).filter((r) => r.enabled && r.local && !r.cpu_only);
  const providers = (await Promise.all(rows.map((r) => resolve(r.id).then((p) => ({ id: r.id, p }), () => undefined)))).filter((x) => !!x?.p.baseUrl) as { id: string; p: Awaited<ReturnType<typeof resolve>> }[];
  let router: (typeof providers)[number] | undefined;
  for (const x of providers) if (!router && (await routerStatus(x.p.baseUrl!, 2000).catch(() => null))?.routes.length) router = x;
  let card: { uuid: string; name: string } | { none: string };
  if (router) {
    const { id, p } = router;
    const since = Date.now();
    card = await makeRoom(
      {
        routes: async () => (await routerStatus(p.baseUrl!, 0).catch(() => null))?.routes ?? [],
        need: (m) => modelNeeded(user, `${id}/${m}`, since),
        unload: async (m) => void (await p.adapter.unload?.(m)),
        wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      },
      o.needMb,
      o.note,
    );
  } else {
    // No router to ask: only a card that is empty by itself.
    const g = (await listGpus()).sort((a, b) => b.totalMb - b.usedMb - (a.totalMb - a.usedMb))[0];
    card = g && g.totalMb - g.usedMb >= o.needMb ? { uuid: g.uuid, name: g.name } : { none: g ? `the ${g.name} has ${g.totalMb - g.usedMb} MB free, it needs ${o.needMb} MB` : 'no graphics card was found' };
  }
  if ('none' in card) return card;
  const key = `${router?.p.hostKey ?? 'hivemind-gpu'}#${card.uuid}`;
  if (hostBusy(key)) return { none: `the ${card.name} is doing another job` };
  const release = await holdHost(key, { signal: o.signal, label: 'Code-Any-Shape', model: 'code-any-shape' });
  o.note(`Code-Any-Shape works on the ${card.name}`);
  return { gpu: card.uuid, name: card.name, release };
}
