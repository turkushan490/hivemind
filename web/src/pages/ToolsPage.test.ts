import { expect, it } from 'vitest';
import { groupTools, type ToolRow } from './ToolsPage';

const rows: ToolRow[] = [
  { name: 'weather', about: 'The weather now.', group: 'Web', on: true },
  { name: 'home', about: 'Lights at home.', group: 'Home', needs: 'Home Assistant', on: true },
  { name: 'read_feed', about: 'News of a feed.', group: 'Web', on: false },
];
it('groups the tools, and finds them by any words', () => {
  expect(groupTools(rows, '', 'all').map(([g, l]) => [g, l.length])).toEqual([['Web', 2], ['Home', 1]]);
  expect(groupTools(rows, 'feed news', 'all').flatMap(([, l]) => l.map((r) => r.name))).toEqual(['read_feed']);
  expect(groupTools(rows, 'read_feed', 'all')).toHaveLength(1);
  expect(groupTools(rows, '', 'off').flatMap(([, l]) => l.map((r) => r.name))).toEqual(['read_feed']);
  expect(groupTools(rows, '', 'needs').flatMap(([, l]) => l.map((r) => r.name))).toEqual(['home']);
  expect(groupTools(rows, 'zzz', 'all')).toEqual([]);
});
