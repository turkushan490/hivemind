import { describe, expect, it } from 'vitest';
import { allWorkedOut, ownNumbers, unusedTools } from '../src/agent/factCheck.js';
import { blenderHint } from '../src/services/blender.js';
import { listItems } from '../src/nodes/projects.js';
import { changeOffice, makeOffice } from '../src/services/officeFile.js';
import { readZip } from '../src/services/zip.js';

const TABLE = '| Month | A | B | Total |\n|---|---|---|---|\n| Jan | 10 | 5 | 15 |\n| Feb | 20 | 6 | 26 |\n| Mar | 30 | 7 | 37 |';
const part = (data: Buffer, name: string) => readZip(data).find((e) => e.name === name)?.data?.toString() ?? '';

describe('R304: a chart in a workbook', () => {
  it('draws the number columns, without the one that only adds them up and without the total row', async () => {
    const m = await makeOffice('sales.xlsx', TABLE, { total: true, chart: 'line' });
    const xml = part(m.data, 'xl/charts/chart1.xml');
    expect(xml).toContain('<c:lineChart>');
    expect(xml.match(/<c:ser>/g)).toHaveLength(2);
    expect(xml).toContain('$B$2:$B$4');
    expect(part(m.data, '[Content_Types].xml')).toContain('/xl/charts/chart1.xml');
    expect(part(m.data, 'xl/worksheets/sheet1.xml')).toContain('<drawing');
    expect(m.said).toContain('a line chart of A, B');
  });

  it('keeps the chart when the workbook is changed, and lets it grow with a new row', async () => {
    const m = await makeOffice('sales.xlsx', TABLE, { total: true, chart: 'bar' });
    const c = await changeOffice('sales.xlsx', m.data, { addRows: [['Apr', 40, 8, 48]] });
    const xml = part(c.data, 'xl/charts/chart1.xml');
    expect(xml).toContain('<c:barDir val="bar"/>');
    expect(xml).toContain('$B$2:$B$5');
  });

  it('says when there is no chart, and refuses one without numbers', async () => {
    const m = await makeOffice('sales.xlsx', TABLE, {});
    expect(m.said).toContain('There is no chart in it');
    expect(part(m.data, 'xl/charts/chart1.xml')).toBe('');
    await expect(makeOffice('names.xlsx', 'Name,City\nAnn,Paris\nBob,Rome', { chart: 'pie' })).rejects.toThrow('no column of numbers');
  });
});

describe('R304: what the live tests showed', () => {
  const Q = 'How many days are there between 27 December 2026 and 14 March 2027?';
  const SUM = 'From 2026-12-27 (Sunday) to 2027-03-14 (Sunday): 77 days (11 weeks and 0 days)';
  it('an answer that is only the calculator result is not "from memory"', () => {
    expect(allWorkedOut('There are **77 days** between 27 December 2026 and 14 March 2027.', Q, SUM)).toBe(true);
    expect(allWorkedOut('77 days.', Q, '')).toBe(false);
    expect(allWorkedOut('78 days.', Q, SUM)).toBe(false);
    expect(allWorkedOut('77 days. The king then is Willem Alexander.', Q, SUM)).toBe(false);
    expect(allWorkedOut('It is a long time.', Q, SUM)).toBe(false);
  });
  it('sees a tool the answer says it used and did not', () => {
    const tools = ['search_web', 'fetch_page', 'calculate'];
    const ran = (n: string) => n === 'search_web';
    expect(unusedTools('Source: Wikipedia, verified with a `fetch_page` call after search_web.', tools, ran)).toEqual(['fetch_page']);
    expect(unusedTools('I calculate that https://x.org/fetch_page/ is fine.', tools, ran)).toEqual([]);
  });
  it('sees the numbers nobody gave', () => {
    expect(ownNumbers('Eén anderhalf uur is negen minuten.', 'Hoeveel minuten zitten er in anderhalf uur?')).toEqual(['9']);
    expect(ownNumbers('You have 5 cats and one dog.', 'I have five cats and a dog?')).toEqual([]);
  });
  it('one question with pictures: the pictures are the items', () => {
    const [a, b] = ['![Picture 1](hm-file:chats/x/1.png)', '![Picture 2](hm-file:chats/x/2.png)'];
    expect(listItems(`Describe these images\n${a}\n${b}`)).toEqual([a, b]);
    expect(listItems(`cat\ndog\n${a}`)).toEqual(['cat', 'dog', a]);
    expect(listItems('cat\ndog')).toEqual(['cat', 'dog']);
  });
});

describe('R304: the errors a figure script came back with', () => {
  it('a used-up part is named as that, also when the script says bpy somewhere', () => {
    const h = blenderHint('line 3: ReferenceError: StructRNA of type Object has been removed', '# no bpy here\nk = blend("k", body, horn)\nflat_base(body, 1)');
    expect(h).toContain('body went into k on line 2');
  });
});
