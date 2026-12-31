import { describe, expect, it } from 'vitest';
import { allWorkedOut, ownNumbers, unusedTools } from '../src/agent/factCheck.js';
import { languageOf, onlyComplexity, promisesMoreWork } from '../src/agent/chatAgent.js';
import { applyRoles, fitAsk, holdHow, readHolds } from '../src/agent/holds3d.js';
import { sumWithoutSource } from '../src/agent/factWork.js';
import { badRows, PageBook } from '../src/agent/rowCheck.js';
import { applyEdits } from '../src/agent/model3dTool.js';
import { compareTarget } from '../src/agent/target3d.js';
import { blenderHint } from '../src/services/blender.js';
import { listItems } from '../src/nodes/projects.js';
import { changeOffice, makeOffice } from '../src/services/officeFile.js';
import { glbColors } from '../src/services/mesh3dGlb.js';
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
  it('a made-up source behind the calculator result goes, a fact that is more than the sum stays', () => {
    const url = 'https://www.timeanddate.com/date/duration.html';
    expect(sumWithoutSource(`**77 days** (verified with the Date Duration Calculator at ${url}, which shows the same result for these dates).`, Q, SUM, '')).toBe('**77 days**.');
    expect(sumWithoutSource(`77 days. This was checked at ${url}.`, Q, SUM, '')).toBe('77 days.');
    expect(sumWithoutSource(`77 days (see ${url}).`, Q, SUM, url)).toBeUndefined();
    expect(sumWithoutSource(`77 days. The king then is Willem Alexander (see ${url}).`, Q, SUM, '')).toBeUndefined();
    expect(sumWithoutSource('77 days.', Q, SUM, '')).toBeUndefined();
  });
  it('quotes under a short table are no rows, and any page about an item may hold its number', () => {
    const book = new PageBook();
    book.add({ url: 'https://fifa.com/final', title: 'Final', text: 'The 2026 final. Tickets.' });
    book.add({ url: 'https://news.com/a', title: 'Who won the final? Spain', text: 'Final: Spain 1-0 Argentina on July 19, 2026, goal in the 105th minute' });
    const quotes = '- Final: Spain 1-0 Argentina\n- Date: July 19, 2026\n- Goal: the 105th minute';
    expect(badRows(`| Question | Answer |\n|---|---|\n| Who won? | Spain |\n| Score? | 1–0 |\n| Date? | July 19, 2026 |\n\n${quotes}`, book)).toEqual([]);
    expect(badRows(quotes, book)).toEqual([]);
    expect(badRows(quotes.replace('Spain 1-0', 'Spain 4-3'), book).map((b) => b.row.label)).toEqual(['Final']);
  });
  it('"illustrative" is no "I\'ll"', () => {
    expect(promisesMoreWork('Both images are 3D renders with simple, illustrative styling.')).toBe(false);
    expect(promisesMoreWork('I’ll check the pictures next.')).toBe(true);
    expect(promisesMoreWork("I'll check the pictures next.")).toBe(true);
  });
  it('a short Dutch question is Dutch, a short English one English', () => {
    expect(languageOf('Hoeveel minuten zitten er in anderhalf uur?')).toBe('Dutch');
    expect(languageOf('Waar kan ik dat op zetten?')).toBe('Dutch');
    expect(languageOf('How many minutes are there in an hour and a half?')).toBe('English');
    expect(languageOf('Who won the 2026 World Cup final?')).toBe('English');
  });
  it('a phone that stands is 7.8 deep, also when its size is copied as the user wrote it', () => {
    const ms = [147.6, 71.6, 7.8].map((mm) => ({ said: '147.6 x 71.6 x 7.8 mm', mm })) as unknown as Parameters<typeof applyRoles>[1];
    const roles = { made: 'phone stand', held: 'phone', round: false, count: 1, fixed: false, sizes: ['held' as const], lookedUp: 'made' as const };
    const up = applyRoles({ ...roles, upright: true }, ms)!;
    expect(up.size).toEqual([71.6, 7.8, 147.6]);
    expect(holdHow(up)).toContain('8.8 to 9.8 deep');
    expect(fitAsk(readHolds({ size: [147.6, 71.6, 7.8], at: [0, 15, 6], tilt: 15 }), up)!.size).toEqual([71.6, 7.8, 147.6]);
    // On its side is the AI's choice, and what lies flat stays flat.
    expect(fitAsk(readHolds({ size: [147.6, 7.8, 71.6], at: [0, 15, 6], tilt: 15 }), up)!.size).toEqual([147.6, 7.8, 71.6]);
    expect(fitAsk(readHolds({ size: [147.6, 71.6, 7.8], at: [0, 0, 6], tilt: 15 }), applyRoles(roles, ms))!.size).toEqual([147.6, 71.6, 7.8]);
  });
  it('the colours of the user\'s .glb are read, not guessed', () => {
    const glb = (j: object) => {
      const text = Buffer.from(JSON.stringify(j).padEnd(80));
      const head = Buffer.alloc(20);
      [0x46546c67, 2, 20 + text.length, text.length, 0x4e4f534a].forEach((v, i) => head.writeUInt32LE(v, i * 4));
      return Buffer.concat([head, text]);
    };
    const mat = (name: string, c: number[], more = {}) => ({ name, pbrMetallicRoughness: { baseColorFactor: c, ...more } });
    expect(glbColors(glb({ materials: [mat('moss', [0.13, 0.3, 0.16, 1]), mat('skin', [1, 1, 1, 1], { baseColorTexture: { index: 0 } }), mat('x"]\n', [0, 0, 2, 1])] }))).toEqual(['#65946f moss', '#0000ff x']);
    expect(glbColors(glb({}))).toEqual([]);
    expect(glbColors(Buffer.from('solid stl'))).toEqual([]);
  });
  it('an edit that restates other parts replaces them where they stand, nothing is there twice', () => {
    const old = 'body = creature("k", height=110,\n    horn=0.1)\nnose_horn = horn("nose_horn", (0, 0, 1), 22, on=body.head)\nr = 5\nclub = ball("club", body.tail_tip, r)\nk = blend("k", body, nose_horn, club)';
    const e = applyEdits(old, [{ part: 'body', code: '# new\nbody = creature("k", height=110,\n    horns=0.3)\nr = 9\near = ear("ear", on=body.head)\nnose_horn = horn("nose_horn", (0, 0, 1),\n    30, on=body.head)' }]);
    expect(e).toMatchObject({ ok: true, changed: ['body', 'nose_horn'], added: [] });
    expect(e.ok && e.script).toBe('# new\nbody = creature("k", height=110,\n    horns=0.3)\nr = 9\near = ear("ear", on=body.head)\nnose_horn = horn("nose_horn", (0, 0, 1),\n    30, on=body.head)\nr = 5\nclub = ball("club", body.tail_tip, r)\nk = blend("k", body, nose_horn, club)');
    // The head an earlier part stands on is replaced there, not taken away from under it.
    const h = applyEdits('head = ball("head", 1)\neye = eye("eye", on=head)\nhat = cone("hat", on=head)', [{ part: 'hat', code: 'head = ball("head", 2)\nhat = cone("hat", 3, on=head)' }]);
    expect(h.ok && h.script).toBe('head = ball("head", 2)\neye = eye("eye", on=head)\nhat = cone("hat", 3, on=head)');
  });
  it('an edit that goes on with a part, or is the whole script, never leaves a name that does not exist', () => {
    const script = (z: number, k: string) => `k = open_file("k.glb")\nk.scale = (1, 1, 1)\nhead = take(k, z=(${z}, 110))\nhead.scale = (0.5, 0.5, 1)\nk = join("k", k, head)\nblend("${k}", k)`;
    const run = (old: string, edits: unknown) => { const e = applyEdits(old, edits); return e.ok ? e.script : e.error; };
    // The whole script, sent as the edit of one part (also one that is not in it).
    expect(run(script(70, 'k'), [{ part: 'k', code: script(80, 'k') }])).toBe(script(80, 'k'));
    expect(run(script(70, 'k'), [{ part: 'main_script', code: script(80, 'k') }])).toBe(script(80, 'k'));
    // New steps go before the line that finishes the model, one after the other.
    const step = (n: string) => `${n} = take(k, z=(1, 2))\n${n}.scale = (2, 2, 1)\nk = join("k", k, ${n})`;
    expect(run('k = open_file("k.glb")\nblend("k", k)', [{ part: 'head', code: step('head') }, { part: 'belly', code: step('belly') }]))
      .toBe(`k = open_file("k.glb")\n${step('head')}\n${step('belly')}\nblend("k", k)`);
    // A part made anew takes its old next steps with it.
    expect(run(script(70, 'k'), [{ part: 'head', code: 'head = take(k, z=(90, 110))\nhead.scale = (0.7, 0.7, 1)\nk = join("k", k, head)' }]))
      .toBe(script(90, 'k').replace('0.5, 0.5', '0.7, 0.7'));
    // Restated inside the edit of another part: its next step moves along.
    expect(run('a = ball("a", 1)\nb = ball("b", 1)\nm = blend("m", a, b)', [{ part: 'a', code: 'a = ball("a", 2)\nb = ball("b", 2)\nb.scale = (2, 1, 1)' }]))
      .toBe('a = ball("a", 2)\nb = ball("b", 2)\nb.scale = (2, 1, 1)\nm = blend("m", a, b)');
  });
  it('the next step of the assistant itself is no question for the user', () => {
    expect(onlyComplexity('I need to check your installed models to compare their 3D building capabilities.')).toBe(true);
    expect(onlyComplexity('I need to check which size you want')).toBe(false);
    expect(onlyComplexity('I need to know the size of the pictures')).toBe(false);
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
  it('a part asked from a plain shape: it hears which name to use', () => {
    const h = blenderHint("line 3: AttributeError: 'Object' object has no attribute 'head'", 'body = ball("body", (0, 0, 50), 50)\nhead = ball("head", (0, 0, 88), 30)\nh = horn("h", (0, 0, 1), length=20, on=body.head)');
    expect(h).toContain('write head instead');
  });
  it('a head that is too small is not told to its little nose horn', () => {
    const ball = (c: number[], r: number[]) => {
      const p = (i: number, j: number) => [c[0] + r[0] * Math.sin((Math.PI * i) / 24) * Math.cos((Math.PI * j) / 24), c[1] + r[1] * Math.sin((Math.PI * i) / 24) * Math.sin((Math.PI * j) / 24), c[2] + r[2] * Math.cos((Math.PI * i) / 24)];
      return Array.from({ length: 24 }, (_, i) => Array.from({ length: 48 }, (_, j) => [p(i, j), p(i + 1, j), p(i + 1, j + 1), p(i, j), p(i + 1, j + 1), p(i, j + 1)])).flat(3);
    };
    const body = ball([0, 0, 30], [25, 25, 30]);
    const horn = ball([0, -16, 85], [3, 8, 3]);
    const part = (name: string, c: number[], r: number[]) => ({ name, min: c.map((v, i) => v - r[i]), max: c.map((v, i) => v + r[i]) }) as unknown as Parameters<typeof compareTarget>[2] extends readonly (infer P)[] | undefined ? P : never;
    const r = compareTarget(Float32Array.from([...body, ...ball([0, 0, 85], [14, 14, 25]), ...horn]), Float32Array.from([...body, ...ball([0, 0, 85], [32, 32, 25]), ...horn]), [part('body', [0, 0, 30], [25, 25, 30]), part('head', [0, 0, 85], [14, 14, 25]), part('nose_horn', [0, -16, 85], [3, 8, 3])])!;
    expect(r.faults.length).toBeGreaterThan(0);
    expect(r.faults.map((f) => f.part)).not.toContain('nose_horn');
    expect(r.faults.map((f) => f.part)).toContain('head');
  });
});
