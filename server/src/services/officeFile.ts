// R290: "Make an Excel file" gave a text file named .xlsx that Excel refuses. Here a name decides what is really written:
// .xlsx, .docx and .pdf become real files (and are opened again to check them), other binary types are refused.
import { extname } from 'node:path';
import { docText } from './docText.js';
import { blockText, parseMarkdown, plain, readDocx, toMarkdown, writeDocx, type Block } from './docxFile.js';
import { pdfSource, writePdf } from './pdfFile.js';
import { aboutBook, bookText, changeBook, checkBook, legal, makeBook, readBook, sameTable, typed, writeBook, wrongSums, type BookChange, type BookOptions } from './workbook.js';

const OLD_NAMES: Record<string, string> = { '.xls': '.xlsx', '.xlsm': '.xlsx', '.xlsb': '.xlsx', '.ods': '.xlsx', '.doc': '.docx', '.docm': '.docx', '.odt': '.docx' };
const BINARY = new Set(
  '.pptx .ppt .pptm .odp .zip .gz .tgz .7z .rar .tar .bz2 .xz .exe .dll .msi .bin .so .dylib .apk .ipa .jar .class .iso .dmg .deb .rpm .png .jpg .jpeg .gif .webp .bmp .ico .avif .heic .tif .tiff .psd .ai .mp3 .mp4 .m4a .wav .ogg .opus .flac .aac .mov .mkv .avi .webm .epub .mobi .sqlite .db .mdb .accdb .parquet .safetensors .gguf .ckpt .pt .onnx .glb .blend .woff .woff2 .ttf .otf .wasm .pyc'.split(' '),
);
export const isOffice = (name: string) => /\.(xlsx|docx|pdf)$/i.test(name);

/** The name the file really gets (.xls → .xlsx). Throws for a type that is not text and cannot be made here. */
export function realName(name: string): string {
  const ext = extname(name.trim()).toLowerCase();
  if (OLD_NAMES[ext]) return `${name.trim().slice(0, -ext.length)}${OLD_NAMES[ext]}`;
  if (!BINARY.has(ext)) return name;
  if (/^\.(ppt|odp)/.test(ext)) throw new Error(`I cannot make a ${ext} file (slides). I can make a real .docx or .pdf with one heading per slide: tell the user, or make one of those. For PowerPoint in a chat there is the tool make_presentation.`);
  throw new Error(`I cannot make a ${ext} file: it is not text, and text under that name would not open. I can make .xlsx, .docx, .pdf and text files (.csv, .md, .txt, .html, code). Tell the user plainly.`);
}

/** The user asks for Excel and the model names a .csv (or nothing): it becomes the workbook they asked for. */
export function excelName(name: string, said: string): string {
  const ext = extname(name).toLowerCase();
  if (!/\b(?:excel|xlsx|spreadsheet|rekenblad)\b/i.test(said) || /\b(?:csv|tsv)\b/i.test(said)) return name;
  if (ext === '.csv' || ext === '.tsv') return `${name.slice(0, -ext.length)}.xlsx`;
  return ext || !/\b(?:excel|xlsx|spreadsheet)\b/i.test(name) ? name : `${name}.xlsx`;
}

export interface Made {
  data: Buffer;
  /** What is in it, to compare two versions. */
  text: string;
  /** What the model must know: rows, totals, what is wrong or was left out. */
  said: string;
}

/** Totals in the tables of a document that are not the sum of their rows. */
function documentSums(blocks: Block[]): string[] {
  const tables = blocks.filter((b) => b.k === 'table');
  return wrongSums({ sheets: tables.map((t, i) => ({ name: `Table ${i + 1}`, rows: t.rows.map((r) => r.map((c) => (plain(c).trim() ? typed(plain(c)) : undefined))) })) });
}
const warn = (wrong: string[]) => (wrong.length ? [`CHECK, this total is not the sum of its rows:\n${wrong.slice(0, 6).map((w) => `- ${w}`).join('\n')}\nPut it right, or tell the user why it is so.`] : []);
const failed = (name: string, e: unknown) => new Error(`${name} was not made: opened again, ${(e as Error).message}. Try once more with simpler content.`);

const squeeze = (t: string) => t.replace(/[\s\u00a0]+/g, '');
async function buildDocument(name: string, md: string): Promise<Made> {
  if (/^\s*<(?:!doctype|html|body|h1|div|p)\b/i.test(md)) throw new Error('Give the content as Markdown (# heading, **bold**, - list, | table |), not as HTML');
  const blocks = parseMarkdown(legal(md));
  const words = blocks.map(blockText).join('\n').split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error('The file content is empty');
  const pdf = /\.pdf$/i.test(name);
  const first = blocks.find((b) => b.k === 'h');
  const title = first?.k === 'h' ? plain(first.runs) : name.replace(/\.\w+$/, '');
  const made = pdf ? writePdf(blocks, toMarkdown(blocks), title) : { data: writeDocx(blocks), lost: [] as string[], split: [] as string[] };
  try {
    const back = squeeze(pdf ? await pdfText(made.data) : await docText(name, made.data, Infinity));
    // What a PDF writes differently ("→" as "->"), leaves out or cuts in two is not looked for.
    const odd = new Set(made.split);
    const plainWord = pdf ? /^[\p{Script=Latin}\d.,:;!?%€$£()'"/+=@#&*-]+$/u : /./;
    const gone = words.filter((w) => plainWord.test(w) && !odd.has(w) && !back.includes(squeeze(w.normalize('NFC'))));
    if (gone.length) throw new Error(`these words are missing: ${gone.slice(0, 5).join(', ')}`);
  } catch (e) {
    throw failed(name, e);
  }
  const count = (k: Block['k']) => blocks.filter((b) => b.k === k).length;
  const parts = [`${words.length} words`, ...([['h', 'heading'], ['table', 'table']] as const).flatMap(([k, w]) => (count(k) ? [`${count(k)} ${w}${count(k) > 1 ? 's' : ''}`] : []))];
  const notes = [
    ...(made.lost.length ? [`Left out, because a PDF font does not have them: ${made.lost.slice(0, 10).join(' ')}`] : []),
    ...(/!\[[^\]]*\]\(/.test(md) ? ['Pictures are not in the file: only their text.'] : []),
    ...warn(documentSums(blocks)),
  ];
  return { data: made.data, text: toMarkdown(blocks), said: [`In it: ${parts.join(', ')}.`, ...notes].join('\n') };
}
async function pdfText(data: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  return (await extractText(await getDocumentProxy(new Uint8Array(data)), { mergePages: false })).text.join('\n');
}

function closeBook(name: string, book: ReturnType<typeof readBook>, notes: string[]): Made {
  const data = writeBook(book);
  try {
    checkBook(data, book);
  } catch (e) {
    throw failed(name, e);
  }
  return { data, text: bookText(book), said: [aboutBook(book), ...notes, ...warn(wrongSums(book))].join('\n') };
}

const titleOf = (name: string) => {
  const t = name.split(/[\\/]/).pop()!.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
/** A real .xlsx, .docx or .pdf, opened again and compared. `old`: the version it replaces (a workbook keeps its look). */
export async function makeOffice(name: string, content: string, o: BookOptions = {}, old?: Buffer): Promise<Made> {
  if (!/\.xlsx$/i.test(name)) return buildDocument(name, content);
  const { book, notes } = makeBook(content, titleOf(name), o, old && readBook(old));
  return closeBook(name, book, notes);
}

/** What is in the file now, in the form a change needs: cells with their names, or the Markdown. */
export function officeText(name: string, data: Buffer, max = Infinity): string | undefined {
  if (/\.xlsx$/i.test(name)) return bookText(readBook(data), max);
  const md = /\.docx$/i.test(name) ? toMarkdown(readDocx(data)) : pdfSource(data);
  return md && md.length > max ? `${md.slice(0, max)}\n(cut off: ${md.length} characters in all; read_chat_file shows the rest)` : md;
}

/** Is the new content another version of this file, not another file with the same name? */
export async function isVersionOf(name: string, old: Buffer, content: string): Promise<boolean> {
  try {
    if (/\.xlsx$/i.test(name)) return sameTable(readBook(old), makeBook(content, titleOf(name)).book);
    const lines = (t: string) => new Set(t.split('\n').map((l) => squeeze(l).toLowerCase()).filter((l) => l.length > 3));
    const [a, b] = [lines(officeText(name, old) ?? ''), lines(toMarkdown(parseMarkdown(content)))];
    return a.size > 0 && [...a].filter((l) => b.has(l)).length >= a.size / 2;
  } catch {
    return false;
  }
}

export interface OfficeChange extends BookChange {
  find?: string;
  replace?: string;
  add?: string;
}
/** Another version of the file: only what is named changes. */
export async function changeOffice(name: string, data: Buffer, o: OfficeChange): Promise<Made & { did: string[] }> {
  if (/\.xlsx$/i.test(name)) {
    if (o.find !== undefined || o.add !== undefined) throw new Error('This is a workbook: use set, add_rows, remove_rows, formulas, formats, header_color or chart (find and add are for .docx and .pdf)');
    const book = readBook(data);
    const { did, notes } = changeBook(book, o);
    return { ...closeBook(name, book, notes), did };
  }
  let md = officeText(name, data);
  if (md === undefined) throw new Error(`${name} was not made here: a PDF from elsewhere cannot be changed. Read it with read_chat_file and make a new file.`);
  const did: string[] = [];
  if (o.find?.trim()) {
    const find = o.find.trim();
    let n = md.split(find).length - 1;
    if (n) md = md.split(find).join((o.replace ?? '').trim());
    else {
      // A model leaves out the bold marks ("Dear neighbour" for "Dear **neighbour**"): they may stand around each word.
      const words = find.replace(/[*`\\]/g, '').split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const loose = words.length ? new RegExp(`[*\`\\\\]*${words.join('[*`\\\\]*\\s+[*`\\\\]*')}[*\`]*`, 'g') : /(?!)/g;
      // Half of a bold part would leave a lonely mark behind.
      md = md.replace(loose, (m) => ((m.match(/\*/g) ?? []).length % 2 || (m.match(/\*\*/g) ?? []).length % 2 ? m : (n++, (o.replace ?? '').trim())));
      if (!n) throw new Error(`"${find.slice(0, 120)}" is not in ${name} like that. This is in it now, copy the text from here:\n${md.slice(0, 6000)}`);
    }
    did.push(`${o.replace?.trim() ? 'replaced' : 'removed'} "${find.replace(/\s+/g, ' ').slice(0, 60)}"${n > 1 ? ` (${n} times)` : ''}`);
  }
  if (o.add?.trim()) {
    md = `${md.trimEnd()}\n\n${o.add.trim()}`;
    did.push(`added at the end: "${o.add.trim().replace(/\s+/g, ' ').slice(0, 60)}"`);
  }
  if (!did.length) throw new Error('Nothing to change was given. Use find and replace, or add (text for the end).');
  return { ...(await buildDocument(name, md)), did };
}
