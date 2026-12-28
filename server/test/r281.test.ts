import { describe, expect, it } from 'vitest';
import { wikiWithSizes } from '../src/agent/searchRead.js';
import { listedIn } from '../src/agent/factWork.js';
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

describe('R282: the list in a message, when the planner did not give it', () => {
  it('names with commas, bullets, "and" before the last one', () => {
    const c = listedIn('Look up online for each of these 15 countries: the capital, the population and the year of the newest population figure, with the source link. Netherlands, Belgium, Germany, France, Spain, Portugal, Italy, Austria, Switzerland, Denmark, Sweden, Norway, Finland, Poland, Ireland. Make one table.');
    expect(c).toHaveLength(15);
    expect([c[0], c[14]]).toEqual(['Netherlands', 'Ireland']);
    expect(listedIn('for each of these 5 programs, search the newest version: Blender, Krita, GIMP, OBS Studio and VLC. Then a table.')).toEqual(['Blender', 'Krita', 'GIMP', 'OBS Studio', 'VLC']);
    expect(listedIn('Zoek voor elk van deze:\n- Utrecht\n- Den Haag\n- Gouda\n- Leiden')).toEqual(['Utrecht', 'Den Haag', 'Gouda', 'Leiden']);
  });
  it('a normal sentence is no list', () => {
    expect(listedIn('Find the price, the size, the weight and the colour of this TV.')).toEqual([]);
    expect(listedIn('Compare Ajax, PSV and Feyenoord for me.')).toEqual([]);
  });
});

it('R284: the article with the sizes in it, not the one with the same name', () => {
  const said = '# EPAL\nhttps://en.wikipedia.org/wiki/Enterprise_Privacy_Authorization_Language\nA language for rules, 2003.\n# EUR-pallet\nhttps://en.wikipedia.org/wiki/EUR-pallet\nIt is 1,200 mm × 800 mm × 144 mm.';
  expect(wikiWithSizes(said)).toEqual(['https://en.wikipedia.org/wiki/EUR-pallet']);
});
