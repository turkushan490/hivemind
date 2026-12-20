import { describe, expect, it } from 'vitest';
import { moveItem, routeItems, type Gpu } from './engineRoutes';

const gpus: Gpu[] = [
  { index: 0, uuid: 'GPU-aaaa', name: 'RTX 3080', totalMb: 10240, usedMb: 1 },
  { index: 1, uuid: 'GPU-bbbb', name: 'Tesla T4', totalMb: 16384, usedMb: 1 },
];
const show = (saved: string[], g = gpus) => routeItems(g, saved).map((r) => `${r.on ? '+' : '-'}${r.label}`);

describe('the order of the cards', () => {
  it('starts with every card on: first card, both together, the others, CPU', () => {
    expect(show([])).toEqual(['+RTX 3080', '+RTX 3080 + Tesla T4 together', '+Tesla T4', '+CPU']);
  });
  it('keeps the saved order and shows what is off below it', () => {
    expect(show(['GPU-bbbb', 'cpu'])).toEqual(['+Tesla T4', '+CPU', '-RTX 3080', '-RTX 3080 + Tesla T4 together']);
  });
  it('says so when a saved card is gone', () => {
    expect(routeItems([gpus[1]], ['GPU-aaaa', 'GPU-bbbb'])[0].missing).toBe(true);
  });
  it('without a GPU only the CPU is left', () => expect(show([], [])).toEqual(['+CPU']));
  it('moves a row, and not past the ends', () => {
    expect(moveItem(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
  });
});
