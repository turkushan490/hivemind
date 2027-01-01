import { expect, it } from 'vitest';
import { euro, wouldCost } from './Usage';

it('R334: what the same tokens cost with a paid model', () => {
  expect(wouldCost({ input: 2_000_000, output: 500_000 }, { input: 4, output: 20 })).toBe(18);
  expect([euro(0), euro(1.234), euro(-2), euro(1234.5)]).toEqual(['€0.00', '€1.23', '-€2.00', '€1,235']);
});
