import { describe, expect, it } from 'vitest';
import { datesIn, dayFaults } from '../src/agent/dayCheck.js';

describe('R281: the days between two dates are counted by code', () => {
  it('the real answer of 28 December: 78 is wrong, 77 is right', () => {
    const say = (n: number) => `**2) Days Calculation**\nThere are **${n} days** from December 27, 2026, to March 14, 2027. (Source: Calculation tool)`;
    expect(dayFaults(say(78))[0]).toMatch(/: 77 days .*not 78$/);
    expect(dayFaults(say(77))).toEqual([]);
  });
  it('reads English, Dutch and ISO dates', () => {
    expect(datesIn('27 december 2026, 14 maart 2027, 2026-12-27, March 3rd, 2027, 1 mei 2027, 5 okt. 2026')).toEqual(['2026-12-27', '2027-03-14', '2026-12-27', '2027-03-03', '2027-05-01', '2026-10-05']);
    expect(dayFaults('Van 27 december 2026 tot 14 maart 2027 zijn het 76 dagen.')).toHaveLength(1);
  });
  it('leaves alone what it cannot judge', () => {
    expect(dayFaults('From 2026-12-27 to 2027-03-14 are 78 days, counting both days.')).toEqual([]);
    expect(dayFaults('From 2026-12-27 to 2027-03-14 are 55 working days.')).toEqual([]);
    expect(dayFaults('The trip is 10 days. It starts on 2026-12-27 and the next one on 2027-03-14.')).toEqual([]);
    expect(dayFaults('From 2026-02-30 to 2027-03-14 are 5 days.')).toEqual([]);
  });
});
