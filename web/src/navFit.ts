/**
 * Which top-bar tabs fit in the available width; the rest go under "More ▾". Tabs keep their order; the active
 * tab always stays visible (it takes the place of the last ones that would fit). The More button's width is only
 * reserved when something overflows.
 *
 * @param widths    width of each tab, in order
 * @param available width of the nav
 * @param moreWidth width of the "More ▾" button
 * @param gap       space between items
 * @param active    index of the active tab, or -1
 * @returns indices of the visible tabs, in order
 */
export function fitTabs(widths: number[], available: number, moreWidth: number, gap: number, active = -1): number[] {
  const all = widths.map((_, i) => i);
  const span = (ids: number[]) => ids.reduce((s, i) => s + widths[i], 0) + Math.max(0, ids.length - 1) * gap;
  if (span(all) <= available) return all;
  // With the More button after the tabs.
  const fits = (ids: number[]) => (ids.length ? span(ids) + gap : 0) + moreWidth <= available;
  const keep = active >= 0 && active < widths.length ? active : -1;
  const shown: number[] = [];
  for (const i of all) {
    const next = [...shown, i];
    // While the active tab is still to come, leave room for it.
    if (!fits(keep > i ? [...next, keep] : next)) break;
    shown.push(i);
  }
  if (keep >= 0 && !shown.includes(keep)) {
    // The active tab comes later than what fits on its own: drop the last tabs until it fits (it always shows).
    while (shown.length && !fits([...shown, keep])) shown.pop();
    shown.push(keep);
  }
  return shown.sort((a, b) => a - b);
}
