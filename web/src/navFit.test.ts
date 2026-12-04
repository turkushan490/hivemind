import { describe, expect, it } from 'vitest';
import { fitTabs } from './navFit';

const w = [50, 50, 50, 50, 50]; // 5 tabs, gap 10: all need 290

describe('fitTabs (top bar → More ▾)', () => {
  it('shows every tab when they fit, with no More button reserved', () => {
    expect(fitTabs(w, 290, 60, 10)).toEqual([0, 1, 2, 3, 4]);
  });

  it('moves what does not fit under More, keeping room for the More button', () => {
    // 3 tabs = 170, + gap 10 + More 60 = 240
    expect(fitTabs(w, 240, 60, 10)).toEqual([0, 1, 2]);
    expect(fitTabs(w, 239, 60, 10)).toEqual([0, 1]);
  });

  it('keeps the active tab visible even when it would overflow', () => {
    expect(fitTabs(w, 240, 60, 10, 4)).toEqual([0, 1, 4]);
    expect(fitTabs(w, 240, 60, 10, 1)).toEqual([0, 1, 2]);
  });

  it('shows the active tab alone when nothing else fits', () => {
    expect(fitTabs(w, 70, 60, 10, 3)).toEqual([3]);
    expect(fitTabs(w, 70, 60, 10)).toEqual([]);
  });

  it('never makes the shown tabs plus More wider than the room (except the lone active tab)', () => {
    const widths = [40, 120, 65, 90, 30, 75, 55, 110, 48];
    for (let avail = 100; avail < 700; avail += 7) {
      for (let active = -1; active < widths.length; active++) {
        const shown = fitTabs(widths, avail, 70, 4, active);
        if (active >= 0) expect(shown).toContain(active);
        if (shown.length === widths.length) continue;
        const used = shown.reduce((s, i) => s + widths[i], 0) + shown.length * 4 + 70;
        if (shown.length > 1 || active < 0) expect(used).toBeLessThanOrEqual(avail);
        expect([...shown].sort((a, b) => a - b)).toEqual(shown);
      }
    }
  });
});
