// R235-R237: facts are looked up, sums are exact, links are real, one new app is one job, a list of look-ups is a workflow.
import { describe, expect, it } from 'vitest';
import { answerOnlyTools, BUILDS_NEW, heuristicPlan, intentsOf, jobPrompt, parsePlan, ThinkSplitter, workNote } from '../src/agent/chatAgent.js';
import { asksFresh, calculate, calculateTool, countOf, dropLinks, lookupGraph, unseenLinks } from '../src/agent/factWork.js';
import { chatGraphProblems } from '../src/agent/workflowTools.js';

const signal = new AbortController().signal;

describe('sums and counts', () => {
  it('works them out exactly', () => {
    expect(calculate('3*14-17')).toBe(25);
    expect(calculate('(3*14-17)%5')).toBe(0);
    expect(calculate('0.1+0.2')).toBe(0.3);
    expect(calculate('-2^2')).toBe(-4);
    expect(calculate('2^3^2')).toBe(512);
    expect(calculate('round(10/3, 2)')).toBe(3.33);
    expect(calculate('1 000 ÷ 8')).toBe(125);
    for (const bad of ['1/0', '2+', 'process.exit()', 'constructor(1)', '(1', '1 2']) expect(() => calculate(bad)).toThrow();
  });
  it('counts letters', async () => {
    expect(countOf('refrigerator', 'r')).toBe(4);
    expect((await calculateTool().run({ text: 'Strawberry', find: 'r' }, signal)).text).toContain('3 time');
    expect((await calculateTool().run({ sums: ['2+2', '1/0'] }, signal)).failed).toBe(true);
    expect((await calculateTool().run({}, signal)).failed).toBe(true);
  });
});

describe('links', () => {
  const seen = 'Results: 1. Blender\n https://www.blender.org/download/releases/5-3/ and https://example.com/a?x=1';
  it('finds the ones nobody showed', () => {
    const a = 'See [5.3](https://www.blender.org/download/releases/5-3), https://blender.org/ and [notes](https://github.com/blender/made-up).\n```html\n<script src="https://cdn.example.com/x.js">\n```';
    expect(unseenLinks(a, seen)).toEqual(['https://github.com/blender/made-up']);
    expect(dropLinks(a, ['https://github.com/blender/made-up'])).toContain('and notes.');
    expect(unseenLinks('http://192.168.0.6:4820/api/projects/x', '')).toEqual([]);
  });
});

describe('what a message needs', () => {
  const plan = (j: object, text: string) => parsePlan(JSON.stringify({ level: 'easy', action: 'answer', intents: ['answer'], ...j }), heuristicPlan(text, false));
  it('reads recent facts as a search', () => {
    expect(intentsOf('What is the newest stable version of Blender? Give the links you used.')).toContain('search');
    expect(asksFresh('Wat is de nieuwste versie van Krita?')).toBe(true);
    for (const t of ['explain how a loop works', 'make the links in the menu blue', 'write a story about a cat']) expect(asksFresh(t)).toBe(false);
  });
  it('takes web, exact and items from the planner', () => {
    const p = plan({ web: true, exact: true, items: ['Spain', 'Italy', 'Spain', 'France', 'Poland'] }, 'Which year did he win the Tour?');
    expect(p.intents).toContain('search');
    expect(p.exact).toBe(true);
    expect(p.items).toEqual(['Spain', 'Italy', 'France', 'Poland']);
    expect(workNote(p)).toContain('look_up: true');
    expect(workNote(p)).toContain('calculate');
    expect(plan({ web: true, write: true }, 'write a prompt about a cat on the water').intents).not.toContain('search');
    expect(plan({ web: true, intents: ['project'] }, 'build me a site about cats').intents).not.toContain('search');
  });
  it('lets a search make a workflow, but not build other things', () => {
    const ok = answerOnlyTools({ action: 'answer', intents: ['answer', 'search'] }, 'What is the capital of each?')!;
    expect(ok('make_workflow')).toBe(true);
    expect(ok('write_file')).toBe(false);
  });
});

describe('one job or more', () => {
  it('sees when something new is made', () => {
    for (const t of ['Build me a small web app called test-spaarpot: a savings jar tracker.', 'make a workflow and run it here', 'maak een kleine website over katten', 'Create a simple game']) expect(BUILDS_NEW.test(t)).toBe(true);
    for (const t of ['fix the menu and make the game work', 'the score is wrong and the button is broken']) expect(BUILDS_NEW.test(t)).toBe(false);
  });
  it('gives only site work the site routine', () => {
    expect(jobPrompt('fix the menu and the score', ['fix the menu', 'fix the score'], 0)).toContain('test_site');
    expect(jobPrompt('compare these two books', ['read book A', 'read book B'], 0)).not.toContain('test_site');
  });
});

it('the look-up workflow is valid', async () => {
  const g = lookupGraph('the capital {{vars.x}} and the population', { providerId: 'p', model: 'm' });
  expect(await chatGraphProblems(g)).toEqual([]);
  expect(JSON.stringify(g)).not.toContain('vars.x}}');
});

it('a closing think tag at the very end is never the answer', () => {
  const t = new ThinkSplitter();
  const parts = [...t.push('</thi'), ...t.push('nk>'), ...t.flush()];
  expect(parts.filter((p) => p.kind === 'text').map((p) => p.text).join('')).toBe('');
  const u = new ThinkSplitter();
  const more = [...u.push('hm </think>'), ...u.push('more </think>42'), ...u.flush()];
  expect(more.filter((p) => p.kind === 'text').map((p) => p.text).join('')).toBe('more 42');
});

it('reads the page itself, finds the part asked for, and knows the search feed', async () => {
  const { pageText, partsWith } = await import('../src/agent/moreTools.js');
  const { parseFeed } = await import('../src/services/search.js');
  const html = `<body><nav>Main menu Donate</nav><main><nav>Contents</nav><h1>Kettle</h1><p data-x='{"a":"<b>junk</b>"}'>${'A kettle boils water. '.repeat(30)}</p></main><footer>Log in</footer></body>`;
  const t = pageText(html).text;
  expect(t).toContain('A kettle boils water');
  expect(t).not.toMatch(/Main menu|Contents|Log in|junk/);
  expect(partsWith(`${'x '.repeat(3000)} the release date is 10 November 2026 ${'y '.repeat(3000)}`, 'release date')).toContain('10 November 2026');
  expect(parseFeed('<rss><title>q</title><item><title>A &amp; B</title><link>https://a.example/x</link><description>hi</description></item></rss>')).toEqual([{ title: 'A & B', url: 'https://a.example/x', text: 'hi' }]);
});

it('the look-up needs no model for its search words when they were given', () => {
  const m = { providerId: 'p', model: 'm' } as never;
  const words = (g: { nodes: unknown[] }) => (g.nodes as { id: string; type: string; config: { prompt?: string; raw?: boolean } }[]).find((n) => n.id === 'words')!;
  expect(words(lookupGraph('price', m)).type).toBe('llm');
  expect(words(lookupGraph('price', m, 'price {item} euro'))).toMatchObject({ type: 'template', config: { raw: true, prompt: '{{inputs}} price euro' } });
});

it('a fact needs words that really stand on a page, about the same thing', async () => {
  const { unbackedFacts } = await import('../src/agent/factWork.js');
  const pages = 'Blender 5.3 was released on November 10, 2026. In 1996 the Tour de France was won by Bjarne Riis of Denmark.';
  const j = (fact: string, quote: string, says = true) => JSON.stringify({ facts: [{ fact, quote, says }] });
  expect(unbackedFacts(j('Blender 5.3 came out on 10 November 2026', 'Blender 5.3 was released on November 10, 2026'), pages)).toEqual([]);
  expect(unbackedFacts(j('Jan de Vries won the Tour in 1996', 'Jan de Vries won the 1996 Tour'), pages)).toHaveLength(1);
  expect(unbackedFacts(j('Piet Klaas Smit won', 'the Tour de France was won by Bjarne Riis'), pages)).toHaveLength(1);
  expect(unbackedFacts(j('Blender 5.3 is out', '', false), pages)).toHaveLength(1);
  expect(unbackedFacts('no json', pages)).toEqual([]);
  for (const sum of ['Total screws: 42', "Letter 'r' count in 'refrigerator': 4", '3 boxes × 14 screws = 42 screws total.']) expect(unbackedFacts(j(sum, '', false), pages, { sums: true })).toEqual([]);
  expect(unbackedFacts(j('In 1977 Jan de Vries won', '', false), pages, { sums: true })).toHaveLength(1);
});
