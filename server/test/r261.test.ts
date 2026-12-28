import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkSizes } from '../src/agent/measurements.js';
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

describe('R263: one click further', () => {
  it('the product page behind the front page, never an encyclopedia link or a page already found', async () => {
    const { nextClicks, readBest } = await import('../src/agent/searchRead.js');
    const front = { url: 'https://www.maker.example/en/', title: 'Maker | pallets', text: 'news', links: [{ url: 'https://www.maker.example/en/euro-pallet-xl', label: 'Euro pallet XL box' }, { url: 'https://www.maker.example/en/euro-pallet', label: 'Euro pallet' }, { url: 'https://www.maker.example/en/jobs', label: 'Jobs' }] };
    expect(nextClicks([front], 'Euro pallet dimensions', [])).toEqual(['https://www.maker.example/en/euro-pallet']);
    expect(nextClicks([{ ...front, url: 'https://en.wikipedia.org/wiki/X' }], 'Euro pallet dimensions', [])).toEqual([]);
    const pages: Record<string, unknown> = {
      'https://www.maker.example/en/': front,
      'https://www.maker.example/en/euro-pallet': { url: 'https://www.maker.example/en/euro-pallet', title: 'Euro pallet', text: 'Euro pallet page', links: [{ url: 'https://www.maker.example/x/datasheet_GB.pdf', label: 'Product Sheet' }] },
      'https://www.maker.example/x/datasheet_GB.pdf': { url: 'https://www.maker.example/x/datasheet_GB.pdf', title: 'datasheet_GB.pdf (PDF)', text: 'board 145 mm' },
    };
    const r = await readBest('Euro pallet dimensions', [{ title: 'Maker', url: 'https://www.maker.example/en/' }], new AbortController().signal, 3, async (u) => pages[u] as never);
    expect(r).toMatch(/^## datasheet_GB\.pdf \(PDF\)[\s\S]*145 mm[\s\S]*## Euro pallet\n/);
  });
});

describe('R264: the size sheet', async () => {
  const { countsIn, estimates, fitGap, kindsIn, LAYERS_SYSTEM, makerFirst, makeSheet, onPage, outsideMeasures, readShape, SHAPE_SYSTEM, pagePortions, placeParts, readLayers, readSheet, scaleOf, settle, sheetCall, sheetParts } = await import('../src/agent/sizeSheet3d.js');
  const L = (name: string, along_x: number, along_y: number, x: number, y: number, z: number, more: object = {}) => ({ name, along_x, along_y, x, y, z, at_height: -1, widths: [], ...more });
  it('R283: a gap read as a block, and bottom boards the wrong way round', async () => {
    const { readSheet } = await import('../src/agent/sizeSheet3d.js');
    const facts = 'Size 1200 x 800 x 144 mm\n5 top boards\n3 cross boards\n3 bottom boards\n9 blocks\nboards 24 mm thick, 100 mm wide\n287 mm (block length)';
    const sheet = (bx: number) => JSON.stringify({ object: 'Euro pallet', x: 1200, y: 800, z: 144, layers: [L('bottom boards', 3, 1, 100, 800, 24), L('blocks', 3, 3, bx, 100, 72), L('cross boards', 3, 1, 100, 800, 24), L('top boards', 1, 5, 1200, 100, 24)] });
    const got = readSheet(sheet(287), facts);
    expect([got.sheet!.layers[1].x, got.sheet!.layers[1].known]).toEqual([100, false]);
    // As it went live: every board along the long side.
    const live = readSheet(JSON.stringify({ object: 'Euro pallet', x: 1200, y: 800, z: 144, layers: [L('bottom boards', 1, 3, 1200, 100, 22), L('blocks', 3, 3, 287, 100, 78), L('cross boards', 1, 3, 1200, 100, 22), L('top boards', 1, 5, 1200, 100, 22)] }), facts.replace('24 mm thick', '22 mm thick'));
    expect(live.faults).toEqual([]);
    expect(live.sheet!.layers.map((l) => [l.x, l.y])).toEqual([[1200, 100], [100, 100], [100, 800], [1200, 100]]);
    expect(got.faults).toEqual([]);
    expect([got.sheet!.layers[0].x, got.sheet!.layers[0].y]).toEqual([1200, 100]);
  });
  it('R280: top and cross boards both laid the wrong way are turned by code', async () => {
    const { readSheet } = await import('../src/agent/sizeSheet3d.js');
    const facts = 'Size 1200 x 800 x 144 mm\n5 top boards\n3 cross boards\n3 bottom boards\n9 blocks\nboard width 90 mm, 27 mm thick\nblocks 140 mm, 63 mm high';
    const sheet = { object: 'Euro pallet', x: 1200, y: 800, z: 144, layers: [L('bottom boards', 1, 3, 1200, 90, 27), L('blocks', 3, 3, 140, 140, 63), L('cross boards', 1, 3, 1200, 90, 27), L('top boards', 5, 1, 90, 1200, 27)] };
    const got = readSheet(JSON.stringify(sheet), facts);
    expect(got.faults).toEqual([]);
    expect(got.sheet!.layers.map((l) => [l.x, l.y, l.along_x, l.along_y])).toEqual([[1200, 90, 1, 3], [140, 140, 3, 3], [90, 800, 3, 1], [1200, 90, 1, 5]]);
  });
  const sheet = (layers: object[]) => JSON.stringify({ object: 'Pallet', x: 1200, y: 800, z: 144, layers });
  const facts = 'Size 1,200 x 800 x 144 mm\n11 boards, 9 blocks\nNumber of blocks: 9\nTotal: 11 boards\nBoard thickness 22 mm\nOn the drawing: 145 mm, 100 mm';
  const right = [L('bottom boards', 1, 3, 1200, 100, 22), L('blocks', 3, 3, 145, 100, 100), L('cross boards', 3, 1, 145, 800, 22), L('top boards', 1, 5, 1200, 145, 22, { widths: [145, 100, 145, 100, 145] })];
  it('code stacks the layers to the real height and spreads the rows from edge to edge', () => {
    const { sheet: s, faults } = readSheet(sheet(right), facts);
    expect(faults).toEqual([]);
    expect(s!.layers.map((l) => [l.from, l.z])).toEqual([[0, 22], [22, 78], [100, 22], [122, 22]]);
    const p = sheetParts(s!, 0.1);
    expect(p).toHaveLength(20);
    expect([Math.min(...p.map((x) => x.y[0])), Math.max(...p.map((x) => x.y[1])), Math.max(...p.map((x) => x.z[1]))]).toEqual([-40, 40, 14.4]);
    const top = p.filter((x) => x.name.startsWith('top'));
    expect(top.map((x) => Math.round((x.y[1] - x.y[0]) * 10) / 10)).toEqual([14.5, 10, 14.5, 10, 14.5]);
    expect(Math.round((top[1].y[0] - top[0].y[1]) * 100) / 100).toBeCloseTo(4.13, 1);
    expect(sheetCall(s!, [], 0.1)).toMatch(/× 0\.1\)/);
  });
  it('sees a missing layer, bars instead of blocks, a stick for a board, and a row that does not fit', () => {
    const f = (l: object[]) => readSheet(sheet(l), facts).faults.join(' ');
    expect(f(right.filter((l) => l.name !== 'cross boards'))).toMatch(/11 boards in total, your layers have 8/);
    expect(f(right.map((l) => (l.name === 'blocks' ? L('blocks', 3, 1, 145, 800, 100) : l)))).toMatch(/not 3 long bars: write blocks as along_x 3, along_y 3/);
    expect(f([L('bottom boards', 1, 3, 1200, 22, 22), ...right.slice(1)])).toMatch(/wider than it is thick/);
    const heights = (l: object[]) => { const r = readSheet(sheet(l), facts); return [r.faults.length, ...r.sheet!.layers.map((x) => `${x.name} ${x.from}`)]; };
    const good = [0, 'bottom boards 0', 'blocks 22', 'cross boards 100', 'top boards 122'];
    // Turned the wrong way, or on top of the deck: only one arrangement leaves nothing in the air.
    expect(heights(right.map((l) => (l.name === 'cross boards' ? L('cross boards', 1, 3, 1200, 145, 22) : l)))).toEqual(good);
    expect(heights([right[0], right[1], right[3], right[2]]).slice(1)).toEqual(good.slice(1));
    expect(f([L('bottom boards', 1, 3, 1200, 160, 22), ...right.slice(1)])).toMatch(/160 mm of bottom boards is not in the facts; the drawing has 145, 100 mm/);
    const top = (more: object, x = 1200) => f([...right.slice(0, 3), L('top boards', 1, 5, x, 100, 22, more)]);
    expect(top({ widths: [145, 100, 100, 100, 145] })).toBe('');
    expect(top({ widths: [200, 100, 100, 100, 145] })).toMatch(/not the same from both sides/);
    expect(f([...right.slice(0, 3), L('top boards', 1, 5, 1200, 145, 10)])).toMatch(/10 mm thick, but the page says: Board thickness 22 mm/);
    expect(top({}, 22)).toMatch(/22 mm long and 100 mm wide/);
    expect(f([right[0], L('blocks', 9, 1, 100, 800, 100), right[2], right[3]])).toMatch(/9 blocks are not 9 long bars/);
    expect(f([L('bottom boards', 1, 3, 1200, 144, 22), ...right.slice(1)])).toMatch(/144 mm is the height/);
    expect(f([L('bottom boards', 1, 3, 1200, 500, 22), ...right.slice(1)])).toMatch(/only 800 mm in y/);
  });
  it('puts simple mix-ups right: a row in the wrong direction, nine in a line, a line per board', () => {
    const { sheet: s, faults } = readSheet(sheet([L('bottom boards', 3, 1, 1200, 100, 22), L('blocks', 9, 1, 145, 100, 100), right[2], ...[1, 2, 3, 4, 5].map((n) => L(`Top board ${n}`, 1, 1, 1200, 145, 22))]), facts);
    expect(faults).toEqual([]);
    expect(s!.layers.map((l) => [l.along_x, l.along_y])).toEqual([[1, 3], [3, 3], [3, 1], [1, 5]]);
  });
  it('reads counts two lines agree on, the scale, and says what was estimated', () => {
    expect([...countsIn(facts)]).toEqual([['board', 11], ['block', 9]]);
    expect([...countsIn('11 planks\n11 boards\n3 crossboards\n5 slats')]).toEqual([['board', 11]]);
    expect(readLayers(JSON.stringify({ layers: [{ name: 'top planks', count: 8, runs: 'grid' }] }), facts).faults[0]).toMatch(/3 boards are missing/);
    expect(countsIn('25 kg boards\n11 blocks').size).toBe(0);
    expect([scaleOf('print it at scale 1:10'), scaleOf('a pallet')]).toEqual([0.1, 1]);
    expect(estimates(readSheet(sheet([L('seat', 1, 1, 1200, 800, 22)]), facts).sheet!, false)).toBe('');
    expect(estimates(readSheet(sheet([L('leg', 2, 2, 41, 41, 111), L('seat', 1, 1, 1200, 800, 33, { at_height: -1 })]), facts).sheet!, false)).toMatch(/Estimated.*seat/);
    expect(pagePortions(`## a\n${'x'.repeat(9000)}\n## b\nshort\n## c\nshort`).map((p) => p.length <= 6000)).toEqual([true, true]);
  });
  it('builds on the best sheet and stops when it adds up', async () => {
    const users: string[] = [];
    const got = await makeSheet(
      async (o) => {
        if (o.system === SHAPE_SYSTEM) return '{"stacked":true,"width":0,"depth":0,"height":0}';
        if (o.system === LAYERS_SYSTEM) return JSON.stringify({ layers: [{ name: 'top boards', count: 5, runs: 'along the long side' }, { name: 'bottom boards', count: 3, runs: 'along the long side' }, { name: 'blocks', count: 9, runs: 'grid' }, { name: 'cross boards', count: 3, runs: 'along the short side' }] });
        users.push(o.user);
        return !o.json ? facts : users.length === 2 ? sheet(right.filter((l) => l.name !== 'cross boards')) : sheet(right);
      },
      'a pallet',
      `## page\n${facts}`,
    );
    expect(got.faults).toEqual([]);
    expect(users).toHaveLength(3);
    expect(users[2]).toMatch(/ALMOST RIGHT/);
    expect(users[1]).toMatch(/order\):\n- 3 × bottom boards.*\n- 9 × blocks, grid\n- 3 × cross.*\n- 5 × top/);
    expect(readLayers(JSON.stringify({ layers: [{ name: 'top boards', count: 8, runs: 'grid' }] }), facts).faults[0]).toMatch(/3 boards are missing/);
  });
  it('code puts the calculated parts in the call; the name, the colours and the rest stay', () => {
    const a = placeParts({ name: 'Pallet', formats: ['stl'], parts: [{ name: 'top_plank_1', color: '#AAAAAA', x: [0, 1] }, { name: 'block_9', color: '#BBBBBB' }], holes: [1], mirror: 'x' }, readSheet(sheet(right), facts).sheet!, 0.1) as { parts: { name: string; color?: string; z: number[] }[]; holes?: unknown; mirror?: unknown; formats: string[] };
    expect(a.parts).toHaveLength(20);
    expect([a.parts.find((p) => p.name === 'block_1')?.color, a.parts.find((p) => p.name.startsWith('top'))?.color, a.holes, a.mirror, a.formats]).toEqual(['#BBBBBB', '#AAAAAA', undefined, undefined, ['stl']]);
  });
  it('takes the widths from the drawing that leave the gap a page names', () => {
    const plain = readSheet(sheet(right.map((l) => (l.name === 'top boards' ? L('top boards', 1, 5, 1200, 100, 22) : l))), facts).sheet!;
    const top = fitGap(plain, `${facts}, 287 mm, 45 mm, 144 mm\nGaps between the boards on top: 40–43 mm`).layers.at(-1)!;
    expect([top.widths, top.gap]).toEqual([[145, 100, 145, 100, 145], 41.3]);
    expect(fitGap(plain, facts)).toBe(plain);
  });
  it('kinds that add up to the total are the layers', () => {
    const f = `${facts}\nfive top planks and three bottom planks\nCross planks: 3\nDeck boards: 11 boards running in the depth direction`;
    expect(Object.fromEntries(kindsIn(f))).toEqual({ 'top board': 5, 'bottom board': 3, 'cross board': 3 });
    expect(kindsIn(`${facts}\nfive top planks`).size).toBe(0);
    const rows = (n: [string, number][]) => readLayers(JSON.stringify({ layers: n.map(([name, count]) => ({ name, count, runs: 'grid' })) }), f).faults;
    expect(rows([['bottom boards', 3], ['blocks', 9], ['deck boards', 8]]).join()).toMatch(/5 top boards: its own layer.*3 cross boards/);
    expect(rows([['bottom boards', 3], ['blocks', 9], ['stringers', 3], ['deck boards', 5]])).toEqual([]);
  });
  it('a width that never came right is the width of the block, as an estimate', () => {
    const bad = readSheet(sheet([L('bottom boards', 1, 3, 1200, 100, 22, { widths: [287, 100, 145] }), ...right.slice(1)]), facts);
    expect(bad.faults).toHaveLength(1);
    const ok = settle(bad, facts);
    expect(ok.faults).toEqual([]);
    expect([ok.sheet!.layers[0].y, ok.sheet!.layers[0].widths, ok.sheet!.layers[0].known]).toEqual([100, [], false]);
    expect(makerFirst('Euro pallet EPAL 1')).toBe('EPAL 1 Euro pallet');
    expect(readSheet(sheet(right), 'nothing').faults.join()).toMatch(/on no page/);
  });
  it('R269: a TV stands up and gets the size from the page, never a made-up one', () => {
    const f = 'Outside size with stand: 122.2 x 75.7 x 23.0 cm';
    const r = readShape('{"stacked":false,"width":1222,"depth":230,"height":757}', f);
    expect(r).toEqual({ stacked: false, outside: { width: 1222, depth: 230, height: 757 } });
    expect(readShape('{"stacked":false,"width":1235,"depth":77,"height":757}', f).outside).toEqual({ width: 0, depth: 0, height: 757 });
    expect(outsideMeasures(r.outside, 0.1).map((m) => [m.kind, m.mm])).toEqual([['height', 75.7], ['width', 122.2], ['depth', 23]]);
    const m = outsideMeasures({ width: 71.6, depth: 7.8, height: 147.6 }, 1);
    expect(checkSizes(m, [72.6, 12, 147.6]).checks.map((c) => c.ok)).toEqual([true, true, true]);
    expect(checkSizes(m, [75.6, 14, 140]).checks.map((c) => c.ok)).toEqual([false, false, false]);
    const phone = 'The outside size is 147.6 mm × 71.6 mm × 7.8 mm.';
    expect(readShape('{"stacked":false,"width":72,"depth":78,"height":148}', phone).outside).toEqual({ width: 71.6, depth: 0, height: 147.6 });
    expect(readShape('{"stacked":false,"width":71.6,"depth":7.8,"height":147.6}', phone).outside).toEqual({ width: 71.6, depth: 7.8, height: 147.6 });
  });
  it('drops a fact with a number that is on no page', () => {
    expect(onPage('Size 1200 x 800 mm\nEach block is 95 mm wide\n9 blocks\nGap 40.5 mm\nMade of wood', 'It is 1.200 mm by 80 cm, gaps of 40,5 mm, nine blocks')).toBe('Size 1200 x 800 mm\n9 blocks\nGap 40.5 mm\nMade of wood');
  });
  it('always reads the product sheet too, and its facts come first', async () => {
    const asked: string[] = [];
    const got = await makeSheet(
      async (o) => (o.system === LAYERS_SYSTEM ? JSON.stringify({ layers: [{ name: 'boards', count: 11, runs: 'grid' }] }) : o.json ? sheet(right) : /Which real object/.test(o.system) ? 'Euro pallet EPAL' : o.user.includes('MORE') ? facts : 'Size 1200 x 800 x 144 mm'),
      'a pallet',
      '## p\nSize 1200 x 800 x 144 mm',
      undefined,
      async (q) => (asked.push(q), `## MORE\n${facts}`),
    );
    // R284: these facts say 11 boards and not which ones: one more look for that.
    expect([asked, got.faults]).toEqual([['EPAL Euro pallet dimensions specifications', 'Euro pallet EPAL construction how many top boards, cross boards and bottom boards'], []]);
  });
});
