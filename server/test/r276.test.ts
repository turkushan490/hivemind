// R276: looking things up with the free sources: the page about the subject first, its info box, no junk, and one item of a
// list at a time from its own pages. Every answer of the network is a saved fake.
import type { CanvasGraph, RunEvent } from '@hivemind/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupGraph } from '../src/agent/factWork.js';
import { moreTools } from '../src/agent/moreTools.js';
import { readBest } from '../src/agent/searchRead.js';
import { runGraph } from '../src/engine/run.js';
import type { NodeServices } from '../src/nodes/index.js';
import { bestSites } from '../src/nodes/research.js';
import { boxFor, pageText } from '../src/services/pageText.js';
import { aboutSubject, duckduckgo, titleGuesses, webSearch } from '../src/services/search.js';
import { chain, fakeProvider, node } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());
const signal = new AbortController().signal;

const BOX = `<table class="infobox vevent"><caption class="infobox-title">Blender</caption><tbody>
<tr><td colspan="2" class="infobox-image"><img alt="x > y" src="a.png"></td></tr>
<tr><th scope="row" class="infobox-label">Developer</th><td class="infobox-data"><div class="plainlist"><ul><li>Blender Foundation</li><li>Community</li></ul></div></td></tr>
<tr><th scope="row" class="infobox-label"><a href="/wiki/x">Stable release</a></th><td class="infobox-data"><div>5.3.1<sup id="cite_ref-1" class="reference"><a href="#n">&#91;1&#93;</a></sup> / 12&nbsp;November 2026<span style="display:none">&nbsp;(<span class="bday dtstart">2026-11-12</span>)</span></div></td></tr>
<tr><th scope="row" class="infobox-label">Website</th><td class="infobox-data"><table><tbody><tr><td><a href="https://www.blender.org">www.blender.org</a></td></tr></tbody></table></td></tr>
</tbody></table>`;
const article = (box: string, more = '') => `<html><head><title>Blender - Wikipedia</title></head><body><main><h1>Blender</h1>${box}<p>Blender is a 3D program.<sup class="reference"><a>[2]</a></sup> ${'It is used for films and games. '.repeat(30)}</p>${more}</main></body></html>`;

describe('the info box', () => {
  it('comes first, as "label: value", without references and hidden text, and once', () => {
    const p = pageText(article(BOX));
    expect(p.text.startsWith('Blender\nDeveloper: Blender Foundation, Community\nStable release: 5.3.1 / 12 November 2026\n')).toBe(true);
    expect(p.text).not.toMatch(/\[\d\]|2026-11-12|infobox/);
    expect(p.text.match(/Stable release/g)).toHaveLength(1);
    expect(p.text.indexOf('Stable release')).toBeLessThan(p.text.indexOf('Blender is a 3D program'));
    expect(p.text).toContain('www.blender.org');
  });
  it('works for other subjects and languages, and a page without one stays as it was', () => {
    const city = pageText(article('<table class="infobox geography"><tr><th>Burgemeester</th><td>Jan Jansen</td></tr><tr><th colspan="2">Inwoners</th></tr><tr><th>• Totaal:</th><td>374.411</td></tr></table>'));
    expect(city.box).toBe('Burgemeester: Jan Jansen\nInwoners\n• Totaal: 374.411');
    const fandom = pageText(article('<aside class="portable-infobox"><div><h3 class="pi-data-label">Height</h3><div class="pi-data-value">1.7 m</div></div><div><h3 class="pi-data-label">Type</h3><div class="pi-data-value">Fire</div></div></aside>'));
    expect(fandom.box).toBe('Height: 1.7 m\nType: Fire');
    expect(pageText(article('')).box).toBe('');
    expect(pageText(article('<table class="infobox"><tr><th>never closed</th>')).text).toContain('Blender is a 3D program');
  });
  it('a long box gives the rows asked for first', () => {
    const box = [...Array.from({ length: 60 }, (_, i) => `Row ${i}: some value here`), 'Population', '• Total: 821,752'].join('\n');
    const part = boxFor(box, 'population of the city', 300);
    expect(part.length).toBeLessThanOrEqual(300);
    expect(part).toMatch(/^Row 0[\s\S]*Population\n• Total: 821,752$/);
  });
  it('is in what the chat reads: the best pages of a search, and fetch_page', async () => {
    const page = pageText(article(BOX, `<p>${'The release notes of a version tell about the latest stable release date. '.repeat(200)}</p>`));
    const r = await readBest('Blender latest stable version release date', [{ title: 'Blender', url: 'https://en.wikipedia.org/wiki/B' }], signal, 3, async (url) => ({ url, ...page }));
    expect(r).toContain('Stable release: 5.3.1 / 12 November 2026');
    const body = article(BOX, `<p>${'Other words. '.repeat(2000)}</p>`);
    const tools = moreTools({ user: { id: 'u' } as never, chatPictures: [], project: () => ({ id: 'p', name: 'p' }), resolve: async () => ['93.184.216.34'], fetchPage: async (u) => ({ status: 200, type: 'text/html', url: u.toString(), body }) });
    const fetchPage = tools.find((t) => t.def.function.name === 'fetch_page')!;
    for (const args of [{}, { find: 'films' }]) expect((await fetchPage.run({ url: 'https://en.wikipedia.org/wiki/B', ...args }, signal)).text).toContain('Stable release: 5.3.1 / 12 November 2026');
  });
});

/** A small Wikipedia: pages by title; `search` is what its ordinary search gives. */
type Fake = { extract?: string; description?: string; list?: boolean; box?: string };
function fakeWiki(pages: Record<string, Fake>, o: { search?: string[]; redirects?: Record<string, string>; broken?: boolean } = {}) {
  const asked: URLSearchParams[] = [];
  const out = (title: string, index: number) => ({ title, index, fullurl: `https://en.wikipedia.org/wiki/${title.replace(/ /g, '_')}`, extract: pages[title]?.extract ?? '', description: pages[title]?.description, ...(pages[title]?.list && { pageprops: { disambiguation: '' } }) });
  const reply = (titles: string[], more = {}) => Response.json({ query: { pages: Object.fromEntries(titles.map((t, i) => [i + 1, out(t, i + 1)])), ...more } });
  vi.stubGlobal('fetch', async (u: string) => {
    const q = new URL(String(u)).searchParams;
    if (q.get('gsrsearch')) return reply((o.search ?? []).slice(0, Number(q.get('gsrlimit'))));
    asked.push(q);
    if (o.broken) return new Response('no', { status: 503 });
    if (q.get('titles')) {
      const titles = q.get('titles')!.split('|');
      const moved = titles.filter((t) => o.redirects?.[t]).map((from) => ({ from, to: o.redirects![from] }));
      return reply(Object.keys(pages).filter((t) => titles.includes(t) || moved.some((m) => m.to === t)), { redirects: moved });
    }
    if (q.get('gpssearch')) return reply(Object.keys(pages).filter((t) => t.toLowerCase().startsWith(q.get('gpssearch')!.toLowerCase())));
    return Response.json({ parse: { text: { '*': pages[q.get('page')!]?.box ?? '' } } });
  });
  return asked;
}
const wiki = async (q: string, count = 3) => (await webSearch(q, { source: 'wikipedia', count })).map((r) => r.title);

describe('Wikipedia: the page whose title is the subject', () => {
  it('guesses the subject from the beginning, and from names further on', () => {
    expect(titleGuesses('VLC media player latest version').begins).toContain('VLC media player');
    expect(titleGuesses('What is the newest version of OBS Studio?').names).toEqual(['OBS Studio']);
    expect(titleGuesses('wat is de hoogte van de Domtoren').names).toEqual(['Domtoren']);
    expect(titleGuesses('The Hague population').begins).toContain('The Hague');
  });
  it('puts it first, with its info box, and keeps the ordinary results after it', async () => {
    const asked = fakeWiki({ Krita: { extract: 'Krita is a paint program.', box: BOX }, 'VLC media player': {}, WebP: { extract: 'WebP is a format that Krita opens.' } }, { search: ['WebP', 'Krita'] });
    const r = await webSearch('Krita newest stable version release date', { source: 'wikipedia', count: 3 });
    expect(r.map((x) => x.title)).toEqual(['Krita', 'WebP']);
    expect(r[0].text).toMatch(/Stable release: 5\.3\.1 \/ 12 November 2026[\s\S]*Krita is a paint program/);
    expect(asked.length).toBeLessThanOrEqual(3);
    expect((await wiki('VLC media player latest stable version release date'))[0]).toBe('VLC media player');
  });
  it('finds a name in the middle, a redirect, and other capitals', async () => {
    fakeWiki({ 'OBS Studio': {}, 'Eiffel Tower': {}, Tall: { list: true } }, { redirects: { Eiffeltoren: 'Eiffel Tower' } });
    expect(await wiki('newest version of OBS Studio')).toEqual(['OBS Studio']);
    expect(await wiki('obs studio latest version')).toEqual(['OBS Studio']);
    expect(await wiki('How tall is the Eiffel Tower')).toEqual(['Eiffel Tower']);
    expect(await wiki('hoe hoog is de Eiffeltoren')).toEqual(['Eiffel Tower']);
  });
  it('a name with more meanings: the one that fits the question', async () => {
    const pages: Record<string, Fake> = {
      Blender: { list: true, extract: 'Blender may refer to:' },
      'Blender (magazine)': { description: 'American music magazine', extract: 'Blender was a music magazine.' },
      'Blender (software)': { description: '3D computer graphics software', extract: 'Blender is a free software tool set.' },
      'Open Shading Language': { extract: 'A shading language for computer graphics software.' },
      Java: { description: 'Island of Indonesia', extract: 'Java is an island.' },
      'Java (programming language)': { description: 'Object-oriented programming language', extract: 'Java is a programming language; the latest stable version is 25.' },
    };
    const asked = fakeWiki(pages, { search: ['Open Shading Language'] });
    expect((await wiki('Blender latest stable version'))[0]).toBe('Blender (software)');
    expect(asked.length).toBeLessThanOrEqual(3);
    expect((await wiki('Java latest stable version'))[0]).toBe('Java (programming language)');
    expect((await wiki('Java island population'))[0]).toBe('Java');
  });
  it('a title search that fails leaves the ordinary results', async () => {
    fakeWiki({ WebP: { extract: 'Krita opens it.' } }, { search: ['WebP'], broken: true });
    expect(await wiki('Krita newest version')).toEqual(['WebP']);
  });
});

describe('junk results', () => {
  const r = (title: string, url: string, text = '') => ({ title, url, text });
  const krita = [r('Microsoft Update Catalog', 'https://catalog.update.microsoft.com/', 'Search updates by version'), r('Krita download', 'https://krita.org/en/download'), r('Weather', 'https://weather.example/'), r('Notes', 'https://krita.org/en/notes')];
  it('what names no word of the query goes, what only names words around it goes last', () => {
    expect(aboutSubject(krita, 'Krita newest stable version release date').map((x) => x.title)).toEqual(['Krita download', 'Notes', 'Microsoft Update Catalog']);
  });
  it('never leaves fewer than two', () => {
    expect(aboutSubject([r('A', 'https://a.example'), r('B', 'https://b.example'), r('Krita', 'https://krita.org')], 'Krita versie').map((x) => x.title)).toEqual(['Krita', 'A']);
    expect(aboutSubject([r('A', 'https://a.example'), r('B', 'https://b.example')], 'Krita')).toHaveLength(2);
  });
  it('an ordinary first word is no subject', () => {
    const list = [r('Sizes of a pallet', 'https://a.example'), r('Pallet makers', 'https://b.example'), r('Good pallet shops', 'https://c.example')];
    expect(aboutSubject(list, 'compare pallet makers')).toEqual(list);
  });
  it('is used on the web search', async () => {
    vi.stubGlobal('fetch', async () => new Response(krita.map((x) => `<div class="result "><a class="result__a" href="${x.url}">${x.title}</a><div class="result__snippet">${x.text}</div></div>`).join('')));
    expect((await duckduckgo('Krita newest stable version', 8)).map((x) => x.title)).toEqual(['Krita download', 'Notes', 'Microsoft Update Catalog']);
  });
});

describe('a look-up for each item of a list', () => {
  const web: Record<string, { title: string; url: string; text: string }[]> = {
    Krita: [
      { title: 'Krita Central', url: 'https://kritacentral.example/', text: 'Krita 9.9 free download' },
      { title: 'Krita download', url: 'https://krita.example/download', text: 'Get Krita' },
    ],
    VLC: [
      { title: 'VLC refuses', url: 'https://refuses.example/vlc', text: 'VLC line' },
      { title: 'VLC official', url: 'https://videolan.example/vlc', text: 'VLC 3' },
    ],
    Zyx: [],
  };
  const read: string[] = [];
  let now = 0;
  let most = 0;
  const services: NodeServices = {
    search: async (q, o) => {
      const item = Object.keys(web).find((k) => q.startsWith(k))!;
      if (o.source !== 'wikipedia') return web[item];
      if (item === 'Zyx') return [];
      return item === 'Krita' ? [{ title: 'Krita', url: 'https://en.wikipedia.org/wiki/Krita', text: 'Krita is a paint program' }] : [{ title: 'Robert Plant', url: 'https://en.wikipedia.org/wiki/Robert_Plant', text: 'A singer' }];
    },
    readPage: async (url) => {
      read.push(url);
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 15));
      now--;
      if (url.includes('refuses')) throw new Error('HTTP 403');
      return `${url.includes('wikipedia') ? 'Stable release: 5.3.1 / 12 November 2026\nWebsite: krita.example\n' : ''}${`The page ${url} says something. `.repeat(5)}`;
    },
  };
  const wrote = () => fakeProvider((r) => `wrote ${/THE THING: (.*)/.exec(r.messages.at(-1)!.content)?.[1]}`);
  const run = async (graph: CanvasGraph, question: string, svc = services, provider = wrote()) => {
    const events: RunEvent[] = [];
    const result = await runGraph(graph, question, { resolve: async () => provider, emit: (e) => events.push(e as RunEvent), services: svc }, signal);
    return { result, events, prompts: provider.calls.map((c) => c.messages.at(-1)!.content) };
  };
  const model = { providerId: 'p', model: 'm' };

  it("opens the item's own Wikipedia page and the official page, side by side, and answers in order", async () => {
    const { result, prompts } = await run(lookupGraph('newest version', model, 'newest version release date'), 'Krita\nVLC');
    expect(result.status).toBe('done');
    expect(result.final).toMatch(/Item 1: Krita\nwrote Krita[\s\S]*Item 2: VLC\nwrote VLC/);
    const krita = prompts.find((p) => p.includes('THE THING: Krita'))!;
    // The site its own encyclopedia page names wins from the look-alike that came first.
    expect(krita).toMatch(/PAGE 1: Krita\nLINK: https:\/\/en\.wikipedia\.org\/wiki\/Krita\nStable release: 5\.3\.1[\s\S]*PAGE 2: Krita download\nLINK: https:\/\/krita\.example\/download/);
    expect(read).not.toContain('https://kritacentral.example/');
    const vlc = prompts.find((p) => p.includes('THE THING: VLC'))!;
    // A page about something else is not used, a site that refuses makes room for the next one.
    expect(vlc).not.toContain('Robert Plant');
    expect(vlc).toContain('PAGE 1: VLC official');
    expect(most).toBeGreaterThan(1);
  });
  it('an item without pages does not stop the others, and the model is told so', async () => {
    const { result, prompts } = await run(lookupGraph('newest version', model, 'version'), 'Zyx\nKrita');
    expect(prompts.find((p) => p.includes('THE THING: Zyx'))).toContain('NO PAGE COULD BE READ');
    expect(result.final).toMatch(/Item 1: Zyx\nwrote Zyx[\s\S]*Item 2: Krita\nwrote Krita/);
  }, 15_000);
  it('the search does not take the GPU, the model still runs one at a time', async () => {
    let busy = 0;
    let peak = 0;
    const p = fakeProvider(() => 'ok', { local: true });
    const stream = p.adapter.stream.bind(p.adapter);
    p.adapter.stream = async function* (...a: Parameters<typeof stream>) {
      peak = Math.max(peak, ++busy);
      await new Promise((r) => setTimeout(r, 10));
      yield* stream(...a);
      busy--;
    };
    const { result, events } = await run(lookupGraph('x', model, 'version'), 'Krita\nVLC\nKrita 2', services, p);
    expect(result.status).toBe('done');
    expect(peak).toBe(1);
    expect(events.filter((e) => e.type === 'node_queued').every((e) => e.nodeId === 'facts')).toBe(true);
  });
  it('a For each without "atOnce" still runs one item after another', async () => {
    let busy = 0;
    let peak = 0;
    const svc: NodeServices = {
      search: async () => {
        peak = Math.max(peak, ++busy);
        await new Promise((r) => setTimeout(r, 5));
        busy--;
        return [{ title: 't', url: 'https://a.example', text: 'x' }];
      },
    };
    const { result } = await run(chain(node('q', 'input'), node('e', 'foreach'), node('s', 'search'), node('c', 'collect'), node('o', 'output')), 'a\nb\nc', svc);
    expect(result.status).toBe('done');
    expect(peak).toBe(1);
  });
  it('the site whose address is the name goes before the others', () => {
    const f = (url: string) => ({ title: '', url, text: '' });
    expect(bestSites([f('https://news.example/a'), f('https://www.acme-tool.org/x')], 'Acme Tool', '').map((r) => r.url)[0]).toBe('https://www.acme-tool.org/x');
  });
});
