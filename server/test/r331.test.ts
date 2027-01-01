import { expect, it } from 'vitest';
import { checkFacts } from '../src/agent/factCheck.js';
import { worseFit } from '../src/agent/fit3d.js';

it('R331: a phone stand that holds the phone worse does not replace the better one', () => {
  const was = { faults: 1, back: 69 };
  expect(worseFit(was, { faults: 1, back: 0 })).toBe(true);
  expect(worseFit(was, { faults: 2, back: 69 })).toBe(true);
  expect(worseFit(was, { faults: 1, back: 60 })).toBe(false);
  expect(worseFit(was, { faults: 0 })).toBe(false);
  expect(worseFit({ faults: 1 }, { faults: 1 })).toBe(false);
});

it('R331: the facts that stood the check are named, so a rewrite keeps who won', async () => {
  const good: string[] = [];
  const pages = '# World Cup 2026 final\nSpain won the final against Argentina in New Jersey.';
  const said = [JSON.stringify({ parts: [{ ask: 'Who won the World Cup 2026 final?', english: '', kind: 'look up' }], facts: [{ part: 1, fact: 'Spain won the final against Argentina', english: '' }, { part: 1, fact: 'Ferran Torres scored in minute 106', english: '' }] }),
    JSON.stringify({ facts: [{ n: 1, quote: 'Spain won the final against Argentina in New Jersey.', about: 'the final', same: true, says: true }, { n: 2, quote: '', about: '', same: false, says: false }] })];
  const bad = await checkFacts({ question: 'Who won the World Cup 2026 final?', answer: 'x', pages, sums: '', good }, async () => said.shift()!);
  expect(bad.map((b) => b.fact)).toEqual(['Ferran Torres scored in minute 106']);
  expect(good).toEqual(['Spain won the final against Argentina']);
});
