// R290: "Make an Excel file with rent 950, …" gave costs_table.xlsx with a text table in it: Excel refused to open it.
// Real .xlsx/.docx/.pdf files, opened again to check them; a follow-up changes the same file; other binary types are refused.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkArgs } from '../src/agent/agentLoop.js';
import { docText, readTable } from '../src/services/docText.js';
import { parseMarkdown, readDocx, toMarkdown } from '../src/services/docxFile.js';
import { cleanFormula, moved, workOut, type Val } from '../src/services/formula.js';
import { changeOffice, excelName, makeOffice, officeText, realName } from '../src/services/officeFile.js';
import { pdfSource } from '../src/services/pdfFile.js';
import { checkBook, makeBook, readBook, typed, writeBook, type Cell } from '../src/services/workbook.js';
import { createZip, readZip } from '../src/services/zip.js';
import { bearer, testApp } from './helpers.js';

const COSTS = 'Item,Cost\nRent,950\nEnergy,140\nInternet,45\nFood,420';
const xlsx = (content: string, o = {}) => makeOffice('costs.xlsx', content, o);
const cell = (data: Buffer, at: string, sheet = 0): Cell | undefined => readBook(data).sheets[sheet].rows[Number(at.slice(1)) - 1]?.[at.charCodeAt(0) - 65];
const part = (data: Buffer, name: string) => String(readZip(data).find((e) => e.name === name)?.data ?? '');

describe('1: a real workbook', () => {
  it('R332: a total row put past the last column still adds up', async () => {
    const rows = '["Item","Cost"],["Rent",850],["Food",320]';
    for (const last of ['[null,null,"Total"]', '[null,null,"Total","=SUM(B2:B3)"]', '["","","Total",""]', '[null,null,"Total",1170]']) {
      const f = await xlsx(`[${rows},${last}]`, { total: true });
      expect([cell(f.data, 'A4')?.v, cell(f.data, 'B4')?.v, cell(f.data, 'C4')?.v]).toEqual(['Total', 1170, undefined]);
    }
    expect(cell((await xlsx('Item,Cost\nRent,850\nFood,320\n,,Total')).data, 'B4')?.v).toBe(1170);
  });
  it('the live test: numbers, a bold frozen header, and a total that is a formula WITH its value', async () => {
    const f = await xlsx(COSTS, { total: true });
    expect(f.data.subarray(0, 2).toString()).toBe('PK');
    expect(readTable('costs.xlsx', f.data)[0].rows).toEqual([['Item', 'Cost'], ['Rent', '950'], ['Energy', '140'], ['Internet', '45'], ['Food', '420'], ['Total', '1555']]);
    const sheet = part(f.data, 'xl/worksheets/sheet1.xml');
    expect(sheet).toMatch(/<c r="B2"[^>]*><v>950<\/v>/);
    expect(sheet).toMatch(/<c r="B6"[^>]*><f>SUM\(B2:B5\)<\/f><v>1555<\/v>/);
    expect(sheet).toMatch(/<pane ySplit="1"[^>]*state="frozen"/);
    expect(sheet).toMatch(/<col min="1" max="1" width="1\d/);
    expect(cell(f.data, 'A1')?.bold).toBe(true);
    expect(cell(f.data, 'A2')?.bold).toBeUndefined();
    expect(f.said).toContain('4 rows; Total Cost = 1555 (B6: =SUM(B2:B5))');
  });

  it('R327: "Total" typed in the column of the numbers still gets its sum', async () => {
    const m = await xlsx('Item,Cost\nRent,850\nFood,320\nPower,145\nPhone,40\nTravel,200\n,Total');
    expect(cell(m.data, 'A7')?.v).toBe('Total');
    // R330: in a third column that the table does not have.
    const far = await xlsx('[["Item","Cost"],["Rent",850],["Food",320],["Power",145],["Phone",40],["Travel",200],[null,null,"Total"]]');
    expect([cell(far.data, 'A7')?.v, cell(far.data, 'B7')?.v, cell(far.data, 'D7')?.v]).toEqual(['Total', 1555, undefined]);
    expect(cell(m.data, 'B7')).toMatchObject({ v: 1555, f: 'SUM(B2:B6)' });
  });
  it('takes what small models write: Markdown, JSON rows, JSON objects, lines with spaces', async () => {
    const want = [['Item', 'Cost'], ['Rent', '950'], ['Energy', '140'], ['Total', '1090']];
    const forms = [
      '| Item | Cost |\n|---|---:|\n| **Rent** | 950 |\n| Energy | 140 |\n| **Total** | **1090** |',
      '```csv\nItem;Cost\nRent;950\nEnergy;140\nTotal;\n```',
      '[["Item","Cost"],["Rent",950],["Energy",140],["Total",{"formula":"=SUM(B2:B3)"}]]',
      '[{"Item":"Rent","Cost":950},{"Item":"Energy","Cost":"140"},{"Item":"Total","Cost":1090}]',
      '{"columns":["Item","Cost"],"rows":[["Rent",950],["Energy",140],["Total",null]]}',
      'Item      Cost\nRent      950\nEnergy    140\nTotal     1090',
      'Item,Cost\nRent,950\nEnergy,140\nTotal,=SUM(B2:B3)',
    ];
    for (const c of forms) {
      const f = await xlsx(c);
      expect(readTable('x.xlsx', f.data)[0].rows, c).toEqual(want);
      expect(cell(f.data, 'B4')?.f, c).toBe('SUM(B2:B3)');
    }
  });

  it('euro, percent and dates are numbers with a format; codes and unclear dates stay text', () => {
    expect(typed('€ 1.234,50')).toEqual({ v: 1234.5, z: '"€" #,##0.00' });
    expect(typed('€ 1.234').v).toBe(1234);
    expect(typed('950 EUR').v).toBe(950);
    expect(typed('12%')).toEqual({ v: 0.12, z: '0%' });
    expect(typed('2026-12-28')).toEqual({ v: 46384, z: 'yyyy-mm-dd' });
    expect(typed('28-12-2026').v).toBe(46384);
    for (const t of ['0612345678', '1.2.3', '192.168.100.100', '3/4/2026', '31-02-2026', '4111 1111 1111 1111', 'NL91ABNA0417164300', '-', '5 kg']) expect(typed(t).v, t).toBe(t);
  });

  it('a column in euro is euro everywhere, also its total; formats can be asked for', async () => {
    const f = await xlsx('Date,Cost (€)\n2026-01-05,12.5\n2026-02-05,20', { total: true });
    expect(cell(f.data, 'B4')).toMatchObject({ v: 32.5, f: 'SUM(B2:B3)', z: '"€" #,##0.00' });
    expect(cell(f.data, 'A2')?.z).toBe('yyyy-mm-dd');
    expect(readTable('x.xlsx', f.data)[0].rows[1]).toEqual(['2026-01-05', '12.5']);
    const g = await xlsx('Item,Cost,VAT\nA,5,21', { formats: { Cost: 'euro', C: 'percent' } });
    expect(cell(g.data, 'B2')?.z).toContain('€');
    expect(cell(g.data, 'C2')?.v).toBe(0.21);
    await expect(xlsx(COSTS, { formats: { Price: 'euro' } })).rejects.toThrow(/no column "Price"\. The columns are: Item, Cost/);
  });

  it('more sheets, and a formula from one to the other', async () => {
    const f = await makeOffice('year.xlsx', '## January\nItem,Cost\nRent,950\nFood,400\nTotal,\n\n## February\nItem,Cost\nRent,950\nFood,380\nTotal,', { formulas: { D1: '=January!B4+February!B4' } });
    expect(readBook(f.data).sheets.map((s) => s.name)).toEqual(['January', 'February']);
    expect(cell(f.data, 'D1')).toMatchObject({ v: 2680, f: 'January!B4+February!B4' });
  });

  it('formulas are filled down and have their value', async () => {
    const f = await xlsx('Item,Pieces,Price each,Total\nPen,10,1.5,\nBook,2,12,\nTotal,,,', { formulas: { 'D2:D3': '=B2*C2' } });
    expect(cell(f.data, 'D3')).toMatchObject({ v: 24, f: 'B3*C3' });
    expect(cell(f.data, 'D4')).toMatchObject({ v: 39, f: 'SUM(D2:D3)' });
    expect(cell(f.data, 'C4')).toBeUndefined(); // the prices are not added up
  });

  it('text that looks like a formula stays text, and the model hears how to give a real one', async () => {
    const evil = '=HYPERLINK("https://bad.example","click")';
    const f = await makeOffice('pages.xlsx', JSON.stringify([['Title', 'Note'], ['Page', evil], ['Two', '=1+1'], ['Three', "+cmd|'/c calc'!A1"]]));
    expect(part(f.data, 'xl/worksheets/sheet1.xml')).not.toContain('<f>');
    expect(cell(f.data, 'B2')).toMatchObject({ v: evil });
    expect(part(f.data, 'xl/styles.xml')).toContain('quotePrefix="1"');
    expect(f.said).toMatch(/B2, B3: text that starts with "=" is kept as text.*"formulas"/s);
  });

  it('a bad formula or a comma in a number is a clear error, no file', async () => {
    await expect(xlsx(COSTS, { formulas: { B6: '=B6+1' } })).rejects.toThrow(/B6.*circle/);
    await expect(xlsx(COSTS, { formulas: { B6: '=VLOOKUP(A1,B:C,2)' } })).rejects.toThrow(/VLOOKUP is not supported here; use SUM/);
    await expect(xlsx(COSTS, { formulas: { B6: '=B2/0' } })).rejects.toThrow(/divides by zero/);
    await expect(xlsx('Item,Cost\nRent,950,50')).rejects.toThrow(/Row 2 .*has 3 cells, the header has 2/);
    await expect(xlsx('[["Item", "Cost"], ["Rent" 950]]')).rejects.toThrow(/cannot be read/);
  });

  it('works formulas out like Excel does', () => {
    const grid: Val[][] = [['Item', 'n'], ['a', 2], ['b', 3.5], ['a', 4], [null, 'x']];
    const run = (f: string) => workOut(f, { get: (_, c, r) => grid[r]?.[c] ?? null, rows: () => grid.length });
    const sums: [string, Val][] = [['=SUM(B:B)', 9.5], ['=SOM(B2;B3)', 5.5], ['=AVERAGE(B2:B5)', 9.5 / 3], ['=-2^2', 4], ['=2+3*4%', 2.12], ['=IF(B2>B3,"up","down")', 'down'], ['=SUMIF(A2:A4,"a",B2:B4)', 6], ['=COUNTIF(B2:B4,">=3")', 2], ['=ROUND(1.005,2)', 1.01], ['=IFERROR(B2/0,"-")', '-'], ['=A2&"-"&B2', 'a-2'], ['=0.1+0.2', 0.3], ['=MAX(B2:B4)-MIN(B2:B4)', 2]];
    for (const [f, v] of sums) typeof v === 'number' ? expect(run(f), f).toBeCloseTo(v, 10) : expect(run(f), f).toBe(v);
    expect(() => run('=B5*2')).toThrow(/B5 holds the text "x"/);
    expect(cleanFormula('=som( b2 ; $c$3 )')).toBe('SUM(B2,$C$3)');
    expect(moved("=B2*$C$1+'My sheet'!A1", 2, 1)).toBe("C4*$C$1+'My sheet'!B3");
  });
});

const MD = '# Offer for the fence\n\nDear **neighbour**, this is *the* offer. See [the shop](https://example.com/a_(b)?x=1&y=2).\n\n## Work\n\n- Remove the old fence\n   - and the posts\n- Place the new one\n\n1. Monday\n2. Tuesday\n\n| Part | Price |\n|---|---|\n| Wood | € 120 |\n| Screws | € 15 |\n| Total | € 135 |\n\n> Prices with VAT\n\nKind regards,\nŞule Yağız & Zoë';

describe('2: a real Word file and PDF from Markdown', () => {
  it('docx: headings, bold, lists, a table, a link; and it comes back as the same Markdown', async () => {
    const f = await makeOffice('offer.docx', MD);
    const xml = part(f.data, 'word/document.xml');
    expect(xml).toContain('<w:pStyle w:val="Heading1"/>');
    expect(xml).toMatch(/<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">neighbour<\/w:t>/);
    expect(xml).toMatch(/<w:tbl>.*<w:tblHeader\/>/s);
    expect(xml).toContain('<w:ilvl w:val="1"/><w:numId w:val="1"/>');
    expect(part(f.data, 'word/_rels/document.xml.rels')).toContain('Target="https://example.com/a_(b)?x=1&amp;y=2" TargetMode="External"');
    expect(await docText('offer.docx', f.data, 10_000)).toContain('Wood | € 120');
    const md = toMarkdown(readDocx(f.data));
    expect(md).toBe(toMarkdown(parseMarkdown(MD)));
    expect(toMarkdown(parseMarkdown(md))).toBe(md);
    expect(md).toContain('[the shop](https://example.com/a_(b)?x=1&y=2)');
  });

  it('pdf: the text can be read back, long tables go over pages, the source travels along', async () => {
    const rows = Array.from({ length: 90 }, (_, i) => `| Row ${i + 1} | ${'word '.repeat(12)}| ${i} |`).join('\n');
    const f = await makeOffice('offer.pdf', `${MD}\n\n| Name | Text | n |\n|---|---|---|\n${rows}`);
    expect(f.data.subarray(0, 5).toString()).toBe('%PDF-');
    const text = await docText('offer.pdf', f.data, 100_000);
    for (const t of ['Offer for the fence', 'Şule Yağız & Zoë', '€ 135', 'Row 90', '## Page 3']) expect(text).toContain(t);
    expect(f.data.toString('latin1')).toContain('/URI(https://example.com/a_\\(b\\)?x=1&y=2)');
    expect(pdfSource(f.data)).toContain('**neighbour**');
  });

  it('a script the PDF fonts do not have is refused with a way out; emoji are left out and named', async () => {
    await expect(makeOffice('x.pdf', 'Привет, this is a letter')).rejects.toThrow(/Latin letters only.*\.docx/);
    expect(await docText('x.docx', (await makeOffice('x.docx', 'Привет 你好')).data, 1000)).toBe('Привет 你好');
    expect((await makeOffice('x.pdf', 'A party 🎉 on Saturday')).said).toContain('Left out, because a PDF font does not have them: 🎉');
  });

  it('refuses what cannot be made, never text under a false name', () => {
    for (const n of ['a.zip', 'a.png', 'a.exe', 'a.mp3']) expect(() => realName(n), n).toThrow(/I cannot make a \.\w+ file: it is not text/);
    expect(() => realName('talk.pptx')).toThrow(/slides\)\. I can make a real \.docx or \.pdf/);
    expect([realName('a.xls'), realName('b.doc'), realName('c.bat'), realName('d.svg')]).toEqual(['a.xlsx', 'b.docx', 'c.bat', 'd.svg']);
  });

  it('asked for Excel, named .csv: the workbook; asked for a csv: the csv', () => {
    expect(excelName('costs.csv', 'make an Excel file of my costs')).toBe('costs.xlsx');
    expect(excelName('costs.csv', 'turn this excel into a csv')).toBe('costs.csv');
    expect(excelName('notes.md', 'write down what is in this excel')).toBe('notes.md');
  });
});

describe('3: the check', () => {
  it('a file that does not hold what it must hold is an error', () => {
    const { book } = makeBook(COSTS, 'Costs');
    const data = writeBook(book);
    checkBook(data, book);
    const broken = (from: string, to: string) => createZip(readZip(data).map((e) => ({ name: e.name, data: e.name.includes('sheet1') ? String(e.data).replace(from, to) : e.data })));
    expect(() => checkBook(broken('<v>950</v>', '<v>905</v>'), book)).toThrow(/row 2, column B: it reads "905" instead of "950"/);
    expect(() => checkBook(broken('<row r="5">', '<rox r="5">'), book)).toThrow(/rows/);
    expect(() => checkBook(Buffer.from('Item  Cost'), book)).toThrow(/ZIP/);
  });

  it('a total the model added up wrong is put right and named', async () => {
    const f = await xlsx(`${COSTS}\nTotal,1455`);
    expect(cell(f.data, 'B6')).toMatchObject({ v: 1555, f: 'SUM(B2:B5)' });
    expect(f.said).toContain('B6: you wrote 1455, but the rows add up to 1555');
  });

  it('a sum that is not the sum of its rows is named, and not changed when it may be meant so', async () => {
    const short = await xlsx(`${COSTS}\nTotal,`, { formulas: { B6: '=SUM(B2:B4)' } });
    expect(short.said).toMatch(/CHECK.*B6 "Total" is 1135 \(=SUM\(B2:B4\)\), but the rows above it add up to 1555/s);
    const less = await xlsx('Item,Cost\nWork,100\nDiscount,10\nTotal,90');
    expect(cell(less.data, 'B4')?.v).toBe(90);
    expect(less.said).toContain('add up to 110');
    const line = await xlsx('Item,Pieces,Price each,Total\nPen,10,1.5,16');
    expect(line.said).toContain('10 × 1.5 = 15');
    expect((await makeOffice('a.docx', '| Item | Cost |\n|---|---|\n| A | 5 |\n| B | 6 |\n| Total | 12 |')).said).toContain('add up to 11');
  });

  it('subtotals are not added twice, and VAT comes on top', async () => {
    const f = await xlsx('Item,Cost\nA,10\nB,20\nSubtotal,30\nVAT 21%,6.3\nTotal,36.3');
    expect(cell(f.data, 'B4')?.f).toBe('SUM(B2:B3)');
    expect(cell(f.data, 'B6')).toMatchObject({ f: 'B4+SUM(B5:B5)', v: 36.3 });
    expect(f.said).not.toContain('CHECK');
    const g = await xlsx('Item,Cost per month\nA,10\nTotal,10\nVAT,2\nTotal incl. VAT,12');
    expect(g.said).not.toContain('CHECK');
  });
});

describe('4: a follow-up changes the same file', () => {
  const start = async () => (await xlsx(COSTS, { total: true, headerColor: 'green', formats: { Cost: 'euro' } })).data;

  it('adds water, the sum follows, the look stays', async () => {
    const f = await changeOffice('costs.xlsx', await start(), { addRows: [['Water', 30]] });
    expect(readTable('x.xlsx', f.data)[0].rows.slice(-2)).toEqual([['Water', '30'], ['Total', '1585']]);
    expect(cell(f.data, 'B7')).toMatchObject({ v: 1585, f: 'SUM(B2:B6)', z: '"€" #,##0.00', bold: true });
    expect(cell(f.data, 'B6')).toMatchObject({ v: 30, z: '"€" #,##0.00' });
    expect(cell(f.data, 'A1')).toMatchObject({ fill: '548235', color: 'FFFFFF' });
  });

  it('makes the header blue and leaves every cell', async () => {
    const before = await start();
    const f = await changeOffice('costs.xlsx', before, { headerColor: 'blue' });
    expect(cell(f.data, 'B1')).toMatchObject({ v: 'Cost', fill: '2F5597', color: 'FFFFFF', bold: true });
    expect(readTable('x.xlsx', f.data)[0].rows).toEqual(readTable('x.xlsx', before)[0].rows);
    await expect(changeOffice('costs.xlsx', before, { headerColor: 'blurple' })).rejects.toThrow(/do not know the colour/);
  });

  it('changes and removes by name, in every way a small model writes it', async () => {
    const d = await start();
    const rows = async (o: object) => readTable('x.xlsx', (await changeOffice('costs.xlsx', d, o)).data)[0].rows.slice(1).map((r) => r.join(' '));
    expect(await rows({ set: { Energy: 160 }, removeRows: ['food'] })).toEqual(['Rent 950', 'Energy 160', 'Internet 45', 'Total 1155']);
    for (const addRows of [['Water', 30], ['Water,30'], [{ Item: 'Water', Cost: '30' }], 'Water,30', [['Item', 'Cost'], ['Water', 30]]]) expect((await rows({ addRows })).slice(-2), JSON.stringify(addRows)).toEqual(['Water 30', 'Total 1585']);
    await expect(rows({ removeRows: ['Gas'] })).rejects.toThrow(/no row "Gas"\. The rows are: Rent, Energy/);
    await expect(rows({})).rejects.toThrow(/Nothing to change/);
  });

  it('a new row works out the same formula, a new sheet leaves the old one', async () => {
    const { data } = await xlsx('Item,Pieces,Price each,Total\nPen,10,1.5,\nTotal,,,', { formulas: { D2: '=B2*C2' } });
    const f = await changeOffice('x.xlsx', data, { addRows: [['Book', 2, 12]] });
    expect(cell(f.data, 'D3')).toMatchObject({ v: 24, f: 'B3*C3' });
    expect(cell(f.data, 'D4')).toMatchObject({ v: 39, f: 'SUM(D2:D3)' });
    const g = await changeOffice('x.xlsx', f.data, { sheet: 'Notes', addRows: [['Who', 'What'], ['Sam', 'Pays']] });
    expect(readBook(g.data).sheets.map((s) => s.name)).toEqual(['Costs', 'Notes']);
    expect(cell(g.data, 'D4')?.f).toBe('SUM(D2:D3)');
  });

  it('Word and PDF: a part replaced, the rest as it was', async () => {
    for (const name of ['offer.docx', 'offer.pdf']) {
      const { data } = await makeOffice(name, MD);
      const f = await changeOffice(name, data, { find: 'Dear neighbour', replace: 'Dear Sam', add: '## Extra\n\nMore text' });
      const md = officeText(name, f.data)!;
      expect(md).toContain('Dear Sam, this is');
      // Only that text changed: the bold, the italics and the link of the rest of the line stay.
      expect(md).toContain('*the* offer. See [the shop](https://example.com/a_(b)?x=1&y=2)');
      expect(md).toContain('| Screws | € 15 |');
      expect(md.endsWith('## Extra\n\nMore text')).toBe(true);
      await expect(changeOffice(name, data, { find: 'not in it', replace: 'x' })).rejects.toThrow(/is not in offer.*This is in it now/s);
    }
  });
});

describe('in the chat', () => {
  let agent: typeof import('../src/agent/chatAgent.js');
  let toolsMod: typeof import('../src/agent/chatTools.js');
  let folder: typeof import('../src/services/chatFolder.js');
  let store: typeof import('../src/services/chatStore.js');
  let files: typeof import('../src/services/files.js');
  let base: ChatModelSettings;
  let app: Awaited<ReturnType<typeof testApp>>;
  type User = Parameters<typeof import('../src/agent/chatTools.js').chatTools>[0]['user'];
  let user: User;
  beforeAll(async () => {
    app = await testApp('r290', [['n1', 'user']]);
    agent = await import('../src/agent/chatAgent.js');
    toolsMod = await import('../src/agent/chatTools.js');
    folder = await import('../src/services/chatFolder.js');
    store = await import('../src/services/chatStore.js');
    files = await import('../src/services/files.js');
    base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
    user = app.db.prepare("SELECT * FROM users WHERE id = 'n1'").get() as unknown as User;
  });
  const sig = () => new AbortController().signal;
  const setup = (now = '', chat = store.createChat('n1', { title: 'Files', lock: 'locked' })) => {
    // The tools of a new turn.
    const list = () => toolsMod.chatTools({ user, chat, model: 'x', chatPictures: [], scope: { text: now, ids: [], now, said: now } as never });
    const run = (name: string, a: Record<string, unknown>) => list().find((t) => t.def.function.name === name)!.run(a, sig());
    const made = () => folder.listChatFolder(chat.id).map((f) => f.name).sort();
    const read = (name: string) => readFileSync(files.safePath(folder.findChatFile(chat.id, name).path));
    return { chat, list, run, made, read };
  };

  it('make, then change in a later turn: one file, and the model sees what is in it', async () => {
    const t = setup('Make an Excel file with rent 950, energy 140, internet 45, food 420 and the total');
    expect(t.list().some((x) => x.def.function.name === 'change_chat_file')).toBe(false);
    const one = await t.run('make_chat_file', { name: 'costs_table.csv', content: COSTS, total: true });
    expect(t.made()).toEqual(['costs_table.xlsx']);
    expect(one.text).toMatch(/a real xlsx file, opened again and checked/);
    const note = folder.chatFolderNote(t.chat.id)!;
    expect(note).toContain('What is in costs_table.xlsx now');
    expect(note).toContain('6 | Total | 1555 (=SUM(B2:B5))');
    const two = await t.run('change_chat_file', { file: 'costs_table.xlsx', add_rows: [['Water', 30]] });
    expect(two.link).toBe(one.link);
    expect(two.text).toContain('Total Cost = 1585');
    expect(t.made()).toEqual(['costs_table.xlsx']);
  });

  it('the whole table typed again goes into the same file and keeps its look; another table does not', async () => {
    const t = setup();
    await t.run('make_chat_file', { name: 'costs.xlsx', content: COSTS, total: true, header_color: 'blue' });
    expect((await t.run('make_chat_file', { name: 'costs.xlsx', content: COSTS, total: true, header_color: 'blue' })).again).toBe(true);
    const r = await t.run('make_chat_file', { name: 'costs.xlsx', content: `${COSTS.replace('Internet,45\n', '')}\nWater,30`, total: true });
    expect(t.made()).toEqual(['costs.xlsx']);
    expect(cell(t.read('costs.xlsx'), 'A1')?.fill).toBe('2F5597');
    expect(r.text).toContain('not in this version: Internet');
    await t.run('make_chat_file', { name: 'costs.xlsx', content: 'City,People\nParis,2100000' });
    expect(t.made()).toEqual(['costs (2).xlsx', 'costs.xlsx']);
  });

  it("the user's own workbook is never overwritten", async () => {
    const t = setup();
    const own = (await xlsx(COSTS)).data;
    folder.saveInChatFolder('n1', t.chat, 'mine.xlsx', own);
    const r = await t.run('change_chat_file', { file: 'mine.xlsx', add_rows: [['Water', 30]] });
    expect(r.text).toContain('own file is untouched');
    const all = folder.listChatFolder(t.chat.id).filter((f) => f.name === 'mine.xlsx').map((f) => f.path);
    expect(all).toHaveLength(2);
    expect(readFileSync(files.safePath(all.find((p) => p.includes('/files/'))!)).equals(own)).toBe(true);
    // The next change goes on with the copy, not with the old file again.
    const next = await t.run('change_chat_file', { file: 'mine.xlsx', add_rows: [['Gas', 20]] });
    expect(next.link).toBe(r.link);
    expect(readTable('x.xlsx', readFileSync(files.safePath(all.find((p) => p.includes('/made/'))!)))[0].rows.map((x) => x[0])).toEqual(['Item', 'Rent', 'Energy', 'Internet', 'Food', 'Water', 'Gas']);
  });

  it('a zip or slides: a failed call and no file; a text file is still a text file', async () => {
    const t = setup();
    await expect(t.run('make_chat_file', { name: 'all.zip', content: 'x' })).rejects.toThrow(/cannot make a \.zip/);
    await expect(t.run('make_chat_file', { name: 'talk.pptx', content: '# Hi' })).rejects.toThrow(/\.docx or \.pdf/);
    expect(t.made()).toEqual([]);
    await t.run('make_chat_file', { name: 'go.bat', content: 'echo hi\npause' });
    expect(t.read('go.bat').toString()).toBe('echo hi\r\npause');
  });

  it('a text file under an Excel name from before R290 breaks nothing', async () => {
    const t = setup();
    folder.saveInChatFolder('n1', t.chat, 'old.xlsx', 'Item  Cost\nRent  950', { sub: 'made' });
    expect(folder.chatFolderNote(t.chat.id)).not.toContain('What is in');
    await t.run('make_chat_file', { name: 'old.xlsx', content: COSTS });
    expect(t.made()).toEqual(['old (2).xlsx', 'old.xlsx']);
  });

  it('write_file in a project: the real file, and no text edits inside it', async () => {
    const t = setup('office-project');
    await t.run('create_project', { name: 'office-project' });
    const project = 'office-project';
    const r = await t.run('write_file', { project, path: 'docs/costs.xlsx', content: `${COSTS}\nTotal,` });
    expect(r.text).toContain('a real xlsx file');
    expect((await t.run('read_file', { project, path: 'docs/costs.xlsx' })).text).toMatch(/Rent \| 950/);
    await expect(t.run('write_file', { project, path: 'logo.png', content: 'x' })).rejects.toThrow(/cannot make a \.png/);
    await expect(t.run('append_file', { project, path: 'docs/costs.xlsx', content: 'Water,30' })).rejects.toThrow(/not a text file/);
    await expect(t.run('replace_in_file', { project, path: 'docs/costs.xlsx', find: 'Rent', replace: 'x' })).rejects.toThrow(/not a text file/);
    await expect(t.run('append_file', { project, path: 'a.zip', content: 'x' })).rejects.toThrow(/cannot make/);
  });

  it('5: the download has the type a phone needs', async () => {
    const t = setup();
    const { link } = await t.run('make_chat_file', { name: 'costs.xlsx', content: COSTS });
    const res = await app.app.inject({ url: link!, headers: bearer('n1') });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toBe("attachment; filename*=UTF-8''costs.xlsx");
    expect(readTable('x.xlsx', res.rawPayload)[0].rows).toHaveLength(5);
  });

  it('arguments a small model types in another shape are put right', () => {
    const def = { type: 'function', function: { name: 't', description: '', parameters: { type: 'object', properties: { content: { type: 'string' }, formulas: { type: 'object' }, add_rows: { type: 'array' } } } } } as never;
    const r = checkArgs(def, { content: [['Item', 'Cost'], ['Rent', 950]], formulas: '{"B3":"=B2"}', add_rows: '[["Water",30]]' });
    expect(r.error).toBeUndefined();
    expect(r.args.formulas).toEqual({ B3: '=B2' });
    expect(r.args.add_rows).toEqual([['Water', 30]]);
    expect(makeBook(String(r.args.content), 'x').book.sheets[0].rows[1][1]?.v).toBe(950);
  });

  /** One whole turn: the model does what `steps` says, the last step repeats. */
  async function play(chat: Chat, text: string, steps: { text?: string; call?: [string, Record<string, unknown>] }[]) {
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: false } } as ChatModelSettings;
    let n = 0;
    const seen: string[] = [];
    const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; json?: unknown; messages: { content: string }[] }) {
      if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer'] }) };
      else if (req.json) yield { type: 'token', text: '{"parts":[],"facts":[]}' };
      else {
        seen.push(req.messages.map((m) => m.content).join('\n'));
        const s = steps[Math.min(n++, steps.length - 1)];
        if (s.text) yield { type: 'token', text: s.text };
        if (s.call && req.tools?.length) yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.call[0], arguments: JSON.stringify(s.call[1]) };
      }
      yield { type: 'done', inputTokens: 10 };
    };
    const deps = { settings: () => settings, stream, tools: () => toolsMod.chatTools({ user, chat, model: 'x', chatPictures: [] }).filter((t) => /_chat_file$/.test(t.def.function.name)), pollMs: 5 } as never;
    const message = { id: 'u', role: 'user', text, createdAt: new Date().toISOString() } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'n1', chat, history: [], message, attachments: [], signal: sig() }, deps)) evs.push(e);
    return { evs, seen, answer: evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!.message.text };
  }

  it('whole turns: made, then "add water 30": said but not done is done for real', async () => {
    const { chat, read } = setup();
    const a = await play(chat, 'Make an Excel file with rent 950, energy 140, internet 45, food 420 and the total', [{ call: ['make_chat_file', { name: 'costs.xlsx', content: COSTS, total: true }] }, { text: 'I made costs.xlsx: the total is 1555.' }]);
    expect(a.answer).toContain('1555');
    expect(a.evs.some((e) => e.type === 'tool' && e.status === 'done' && /costs\.xlsx/.test(e.link ?? ''))).toBe(true);
    const b = await play(chat, 'add water 30 and update the total', [{ text: "I've added water and updated the total in the file." }, { call: ['change_chat_file', { file: 'costs.xlsx', add_rows: [['Water', 30]] }] }, { text: 'Water is in it; the total is now 1585.' }]);
    expect(b.answer).toContain('1585');
    expect(cell(read('costs.xlsx'), 'B7')).toMatchObject({ v: 1585, f: 'SUM(B2:B6)' });
  });

  it('sees that a workbook, PDF or Word file is asked for, not that one is talked about', () => {
    for (const t of ['make an excel of my costs', 'maak er een excel van', 'give me a pdf with that', 'create a Word document']) expect(agent.FILE_ASK.test(t), t).toBe(true);
    for (const t of ['give me a summary of this pdf', 'write what is in the excel', 'make a cake']) expect(agent.FILE_ASK.test(t), t).toBe(false);
    expect(agent.CHANGE_CLAIM.test("I've added water and updated the total in the file.")).toBe(true);
    expect(agent.CHANGE_CLAIM.test('You can add water to the file yourself.')).toBe(false);
  });

  it('6: the guide names it, short and full', async () => {
    const { chatRules } = await import('../src/agent/chatRules.js');
    for (const small of [true, false]) expect(chatRules(small)).toMatch(/\.xlsx, \.docx or \.pdf name.*change_chat_file/);
  });
});
