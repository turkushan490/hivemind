import { afterEach, describe, expect, it, vi } from 'vitest';
import { commentCircles, toolCallRunaway } from '../src/agent/runaway.js';
import { passagesFor } from '../src/agent/searchRead.js';
import { covers, duckduckgo, topicWords, webSearch } from '../src/services/search.js';

afterEach(() => vi.unstubAllGlobals());

describe('R261: a script that thinks in circles', () => {
  const block = ['# Correct EPAL:', '# 9 deckboards. Each 1200mm long, 145mm wide.', '# They are placed along the 800mm width.', '# 9 * 145 = 1305. This is wrong.', '# I will use the standard layout:', '# Each board is 145mm WIDE along the side.', "# Let's try 145mm wide along the 800mm side."];
  it('is stopped, also inside the JSON of the call', () => {
    const args = JSON.stringify({ script: Array.from({ length: 12 }, () => block.join('\n')).join('\n') });
    expect(commentCircles(args)).toBeTruthy();
    expect(toolCallRunaway(args, 1000)).toMatch(/repeating|in circles/);
  });
  it('a commented script and repeated code go on', () => {
    expect(commentCircles(Array.from({ length: 80 }, (_, i) => `# the board number ${i} of the deck\nbox("b", 1)`).join('\n'))).toBeUndefined();
    expect(commentCircles(Array.from({ length: 200 }, () => 'ctx.fill();').join('\n'))).toBeUndefined();
  });
});

describe('R262: the backup search', () => {
  const feed = (rows: [string, string][]) => `<rss>${rows.map(([t, u]) => `<item><title>${t}</title><link>${u}</link><description>x</description></item>`).join('')}</rss>`;
  it('asks again with other words when the results are about the first word only', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      const url = String(u);
      if (url.includes('duckduckgo')) return new Response('no', { status: 403 });
      const q = new URL(url).searchParams.get('q')!;
      asked.push(q);
      return new Response(/^Euro\b/.test(q) ? feed([['Euro', 'https://a.example/euro'], ['Euro sign', 'https://a.example/sign']]) : feed([['Pallet board sizes, Euro pallet', 'https://b.example/pallet']]));
    });
    const r = await duckduckgo('Euro pallet board thickness', 8);
    expect(asked.length).toBeGreaterThan(1);
    expect(r[0].url).toBe('https://b.example/pallet');
  });
  it('Wikipedia is asked for any of the words when all of them finds nothing', async () => {
    vi.stubGlobal('fetch', async (u: string) => {
      const q = new URL(String(u)).searchParams.get('gsrsearch')!;
      return Response.json(q.includes(' OR ') ? { query: { pages: { 1: { title: 'EUR-pallet', fullurl: 'https://en.wikipedia.org/wiki/EUR-pallet', index: 1, extract: 'x' } } } } : {});
    });
    expect((await webSearch('EPAL 1 standard Euro pallet exact dimensions', { source: 'wikipedia', count: 2 }))[0].title).toBe('EUR-pallet');
  });
  it('counts the words a result names', () => {
    expect(topicWords('exact dimensions for the Euro pallet')).toEqual(['Euro', 'pallet']);
    expect(covers({ title: 'Euro', url: 'https://x.example', text: '' }, ['Euro', 'pallet'])).toBe(0.5);
  });
  it('a question about sizes gets the part with the sizes', () => {
    const talk = 'The pallet pool grew and pallet users in Europe share the pallet with other pallet users. '.repeat(40);
    expect(passagesFor(`${talk}The pallet is 800 mm x 1200 mm x 144 mm and weighs 25 kg. ${talk}`, 'pallet dimensions mm')).toContain('144 mm');
  });
});
