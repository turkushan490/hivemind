// R244: files dropped in the chat are really read, and tables are added up by code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cellNumber, docText, readTable } from '../src/services/docText.js';
import { fileReadTools, tableMath } from '../src/agent/fileReadTools.js';
import { fileForModel } from '../src/services/chatFiles.js';
import { createZip } from '../src/services/zip.js';

const file = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));

describe('office files and PDF', () => {
  it('Excel: rows, and the totals per product and month worked out', async () => {
    const t = await fileForModel('test-sales.xlsx', 'chats/c/files/test-sales.xlsx', file('test-sales.xlsx'));
    expect(t).toContain('Pieces × Price each: total 20446.8');
    expect(t).toMatch(/per Product: .*Lamp 877\.8.*Chair 3960.*Desk 15609/);
    expect(t).toMatch(/per Month: .*Mar 6626\.55/);
  });
  it('PDF: its words', async () => {
    const t = await docText('test-contract.pdf', file('test-contract.pdf'), 60_000);
    expect(t).toContain('640');
    expect(t).toMatch(/## Page 2[\s\S]*Subletting is not allowed/);
  });
  it('Word, with a table; a broken file says so', async () => {
    const zip = createZip([{ name: 'word/document.xml', data: Buffer.from('<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Rent</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>640</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>') }]);
    expect(await docText('a.docx', zip, 1000)).toBe('Hello & welcome\nRent | 640');
    expect(await fileForModel('a.pdf', 'p', Buffer.from('%PDF-1.7'))).toMatch(/could not be read/);
  });
});

describe('table_math', () => {
  const csv = Buffer.from('Date;Shop;Pieces;Price\n2026-01-03;Noord;2;1.234,50\n2026-01-09;Zuid;1;10,00\n2026-02-01;Noord;3;5,00\nTotaal;;6;\n');
  it('reads Dutch numbers, groups, filters, and leaves the total line out', () => {
    expect(readTable('a.csv', csv)[0].rows[1]).toEqual(['2026-01-03', 'Noord', '2', '1.234,50']);
    expect(tableMath('a.csv', csv, { value: 'Pieces * Price', op: 'sum', by: 'Shop' })).toMatch(/Noord: 2484\n- Zuid: 10\nAll together: 2494/);
    expect(tableMath('a.csv', csv, { op: 'count', where: 'Pieces > 1' })).toMatch(/: 2$/);
    expect(() => tableMath('a.csv', csv, { value: 'Price', op: 'sum', by: 'Colour' })).toThrow(/columns are: Date, Shop/);
  });
  it('numbers', () => {
    expect(['€ 1,234.50', '1.234', '(12)', '0612345678', '2026-01-03', 'abc', '12%'].map(cellNumber)).toEqual([1234.5, 1.234, -12, undefined, undefined, undefined, 12]);
  });
  it('no files, no tools; only a text file: no table tool', () => {
    expect(fileReadTools(() => [])).toEqual([]);
    expect(fileReadTools(() => [{ name: 'a.txt', read: () => Buffer.from('x') }]).map((t) => t.def.function.name)).toEqual(['read_chat_file']);
  });
});
