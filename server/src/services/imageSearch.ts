// Free picture search for references (no key): DuckDuckGo images, Bing images as the fallback. Safe search off (the
// owner decides what a chat may show); the picture check marks NSFW itself. Downloads are checked to be real pictures.
type Fetch = typeof fetch;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function ddg(query: string, f: Fetch, signal?: AbortSignal): Promise<string[]> {
  const page = await (await f(`https://duckduckgo.com/?${new URLSearchParams({ q: query, iax: 'images', ia: 'images' })}`, { headers: { 'user-agent': UA }, signal })).text();
  const vqd = page.match(/vqd=["']?([\d-]+)/)?.[1];
  if (!vqd) return [];
  const res = await f(`https://duckduckgo.com/i.js?${new URLSearchParams({ l: 'us-en', o: 'json', q: query, vqd, f: ',,,,,', p: '-1' })}`, {
    headers: { 'user-agent': UA, referer: 'https://duckduckgo.com/' },
    signal,
  });
  if (!res.ok) return [];
  const j = (await res.json()) as { results?: { image?: string }[] };
  return (j.results ?? []).map((r) => r.image ?? '').filter((u) => /^https?:\/\//.test(u));
}

async function bing(query: string, f: Fetch, signal?: AbortSignal): Promise<string[]> {
  const html = await (await f(`https://www.bing.com/images/search?${new URLSearchParams({ q: query, adlt: 'off', form: 'HDRSC2' })}`, { headers: { 'user-agent': UA }, signal })).text();
  return [...html.matchAll(/murl&quot;:&quot;(.*?)&quot;/g)].map((m) => m[1].replace(/&amp;/g, '&')).filter((u) => /^https?:\/\//.test(u));
}

/** Picture links for a query, best first, without repeats. */
export async function searchImages(query: string, o: { fetch?: Fetch; signal?: AbortSignal; max?: number } = {}): Promise<string[]> {
  const f = o.fetch ?? fetch;
  let urls: string[] = [];
  for (const engine of [ddg, bing]) {
    try {
      urls = await engine(query, f, o.signal);
    } catch {
      urls = [];
    }
    if (urls.length) break;
  }
  return [...new Set(urls)].slice(0, o.max ?? 40);
}

/** The picture type from its first bytes (png / jpg / webp / gif), or undefined when it is not a picture. */
export function pictureType(b: Buffer): string | undefined {
  if (b.length < 12) return undefined;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (b.toString('ascii', 0, 3) === 'GIF') return 'gif';
  return undefined;
}

/** Downloads up to `count` real pictures (≥ 8 KB, ≤ 12 MB) from the links, a few at a time. */
export async function downloadImages(urls: string[], count: number, o: { fetch?: Fetch; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ url: string; data: Buffer; ext: string }[]> {
  const f = o.fetch ?? fetch;
  const got: { url: string; data: Buffer; ext: string }[] = [];
  const queue = [...urls];
  const one = async (url: string) => {
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    o.signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, o.timeoutMs ?? 15_000);
    try {
      const res = await f(url, { headers: { 'user-agent': UA }, signal: ctl.signal });
      if (!res.ok) return;
      const data = Buffer.from(await res.arrayBuffer());
      const ext = pictureType(data);
      if (ext && ext !== 'gif' && data.length >= 8_000 && data.length <= 12_000_000 && got.length < count) got.push({ url, data, ext });
    } catch {
      /* skip it */
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', stop);
    }
  };
  while (queue.length && got.length < count && !o.signal?.aborted) await Promise.all(queue.splice(0, 4).map(one));
  return got.slice(0, count);
}
