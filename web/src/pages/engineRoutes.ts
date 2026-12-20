/** The cards of the Ollama inside HiveMind, as a list the admin puts in order. */
export interface Gpu {
  index: number;
  uuid: string;
  name: string;
  totalMb: number;
  usedMb: number;
  temp?: number;
  lanes?: number;
}
export interface RouteItem {
  /** A GPU UUID, "uuid+uuid" or "cpu". */
  route: string;
  on: boolean;
  label: string;
  hint: string;
  missing?: boolean;
}

const gb = (mb: number) => `${Math.round(mb / 1024)} GB`;

/** Every choice there is: the saved ones first, in their order; then the rest. Nothing saved = all on, the first card first. */
export function routeItems(gpus: Gpu[], saved: string[]): RouteItem[] {
  const [first, ...rest] = gpus;
  const all = first ? [first.uuid, ...(rest.length ? [gpus.map((g) => g.uuid).join('+')] : []), ...rest.map((g) => g.uuid), 'cpu'] : ['cpu'];
  const describe = (route: string): Omit<RouteItem, 'route' | 'on'> => {
    if (route === 'cpu') return { label: 'CPU', hint: 'From normal memory; slow, but always there' };
    const parts = route.split('+').map((id) => gpus.find((g) => g.uuid.toLowerCase() === id.toLowerCase()));
    if (parts.some((p) => !p)) return { label: 'A card that is not in this container now', hint: route, missing: true };
    const cards = parts as Gpu[];
    const size = gb(cards.reduce((n, c) => n + c.totalMb, 0));
    return cards.length > 1 ? { label: `${cards.map((c) => c.name).join(' + ')} together`, hint: `${size} · for models too big for one card` } : { label: cards[0].name, hint: size };
  };
  const order = [...saved, ...all.filter((r) => !saved.some((s) => s.toLowerCase() === r.toLowerCase()))];
  return order.map((route) => ({ route, on: !saved.length || saved.includes(route), ...describe(route) }));
}

/** One step up (-1) or down (1). */
export function moveItem<T>(list: T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}
