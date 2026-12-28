// R294: the fields of a PDF or Word form, and the form with them filled in. A PDF keeps everything it had (PDF.js adds the
// answers at the end of the file). In a Word file a field is a content control, {{a name}}, "Name: ......", "Name:" at the
// end of a line, a box ☐ or the empty cell next to a label; only the text of that place changes.
import { LIMITS, unxml } from './docText.js';
import { esc } from './workbook.js';
import { createZip, readZip } from './zip.js';

export interface FormField {
  name: string;
  kind: 'text' | 'box' | 'choice';
  value: string;
  options?: string[];
  /** The longest answer that fits. */
  max?: number;
}
export type Answers = Record<string, unknown>;

const norm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const yes = (v: unknown) => v === true || /^(?:true|yes|ja|x|on|1|checked|aan)$/i.test(String(v).trim());
const text = (v: unknown) => (typeof v === 'boolean' ? (v ? 'x' : '') : String(v ?? '')).slice(0, 5000);

/** The answers by field: an exact name first, else the same letters in another writing. Unknown names are an error. */
function match(fields: FormField[], answers: Answers): Map<FormField, unknown> {
  const out = new Map<FormField, unknown>();
  const missing: string[] = [];
  for (const [k, v] of Object.entries(answers)) {
    const f = fields.find((x) => x.name === k) ?? fields.find((x) => norm(x.name) === norm(k) && norm(k));
    if (f) out.set(f, v);
    else missing.push(k);
  }
  if (missing.length) throw new Error(`The form has no field ${missing.map((m) => `"${m}"`).join(', ')}. Its fields: ${fields.map((f) => f.name).slice(0, 80).join(' | ')}`);
  return out;
}
/** Two fields with one name get a number, so each can be named. */
const numbered = <T extends { name: string }>(list: T[]): T[] => {
  const n = new Map<string, number>();
  return list.map((f) => {
    const c = (n.get(f.name) ?? 0) + 1;
    n.set(f.name, c);
    return c > 1 ? { ...f, name: `${f.name} (${c})` } : f;
  });
};

// ---- PDF -------------------------------------------------------------------------------------------------------------
interface Widget {
  id: string;
  type: string;
  name: string;
  value?: unknown;
  exportValues?: string;
  items?: { exportValue?: string; displayValue?: string }[];
  charLimit?: number;
  editable?: boolean;
}
async function pdf(data: Buffer) {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(data)).catch((e: Error) => {
    throw new Error(/password/i.test(e.message) ? 'This PDF has a password: ask the user for one without' : 'This PDF cannot be opened (damaged)');
  });
  const raw = (await doc.getFieldObjects()) as unknown as Map<string, Widget[]> | Record<string, Widget[]> | null;
  const list = raw ? [...(raw instanceof Map ? raw.entries() : Object.entries(raw))] : [];
  const fields = list.flatMap(([name, w]) => {
    const all = w.filter((x) => x.id && /^(text|checkbox|radiobutton|combobox|listbox)$/.test(x.type) && x.editable !== false);
    if (!all.length) return [];
    const one = all[0];
    const kind = one.type === 'checkbox' ? 'box' : one.type === 'text' ? 'text' : 'choice';
    const options = one.type === 'radiobutton' ? all.map((x) => String(x.exportValues ?? '')).filter(Boolean) : one.items?.map((i) => String(i.displayValue ?? i.exportValue ?? ''));
    const value = one.type === 'radiobutton' ? String(all.map((x) => x.value).find((v) => v && v !== 'Off') ?? '') : one.value === 'Off' ? '' : [one.value ?? ''].flat().join(', ');
    return [{ name, kind, value, ...(options?.length && { options }), ...(one.charLimit && { max: one.charLimit }), widgets: all } as FormField & { widgets: Widget[] }];
  });
  return { doc, fields };
}

async function fillPdf(data: Buffer, answers: Answers): Promise<Buffer> {
  const { doc, fields } = await pdf(data);
  if (!fields.length) throw new Error('This PDF has no fields to fill in: it is only a picture of a form. Read it with read_chat_file and make a new document with the answers, or ask for the Word file');
  for (const [f, v] of match(fields, answers)) {
    const { widgets } = f as FormField & { widgets: Widget[] };
    const set = (id: string, value: unknown) => doc.annotationStorage.setValue(id, { value } as never);
    if (f.kind === 'text') {
      const t = text(v);
      if (f.max && t.length > f.max) throw new Error(`"${f.name}" holds at most ${f.max} characters, this is ${t.length}`);
      widgets.forEach((w) => set(w.id, t));
    } else if (f.kind === 'box') widgets.forEach((w) => set(w.id, yes(v)));
    else {
      const at = f.options?.findIndex((o) => norm(o) === norm(String(v))) ?? -1;
      if (at < 0) throw new Error(`"${f.name}" can only be: ${f.options?.join(' | ')}`);
      if (widgets[0].type === 'radiobutton') widgets.filter((w) => w.exportValues).forEach((w, i) => set(w.id, i === at));
      else widgets.forEach((w) => set(w.id, w.items?.[at]?.exportValue ?? f.options![at]));
    }
  }
  return Buffer.from(await doc.saveDocument());
}

// ---- Word ------------------------------------------------------------------------------------------------------------
/** A field and the change of the XML that fills it: [from, to, new]. */
interface Place extends FormField {
  put: (v: unknown) => [number, number, string][];
}
const T = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
const tag = (t: string) => `<w:t xml:space="preserve">${esc(t).replace(/\r?\n/g, '</w:t><w:br/><w:t xml:space="preserve">')}</w:t>`;

/** The pieces of text in a part of the XML, with where each one stands. */
function pieces(xml: string, from: number, to: number) {
  let at = 0;
  return [...xml.slice(from, to).matchAll(T)].map((m) => {
    const t = unxml(m[1]);
    const p = { from: from + m.index, to: from + m.index + m[0].length, t, at };
    at += t.length;
    return p;
  });
}
/** Characters a to b of those pieces become `v`; the look of the first piece stays. */
function swap(list: ReturnType<typeof pieces>, a: number, b: number, v: string): [number, number, string][] {
  const out: [number, number, string][] = [];
  let first = true;
  for (const p of list) {
    const [x, y] = [Math.max(a, p.at) - p.at, Math.min(b, p.at + p.t.length) - p.at];
    const inside = a === b ? first && p.at + p.t.length >= a : x < y;
    if (!inside) continue;
    out.push([p.from, p.to, tag(p.t.slice(0, x) + (first ? v : '') + p.t.slice(y))]);
    first = false;
    if (a === b) break;
  }
  return out;
}

function wordPlaces(xml: string): Place[] {
  const out: (Place & { at: number })[] = [];
  const taken: [number, number][] = [];
  const free = (at: number) => !taken.some(([a, b]) => at >= a && at < b);

  // Content controls: Word's own fields.
  for (const m of xml.matchAll(/<w:sdt>(?:(?!<w:sdt>)[\s\S])*?<\/w:sdt>/g)) {
    const props = /<w:sdtPr>([\s\S]*?)<\/w:sdtPr>/.exec(m[0])?.[1] ?? '';
    const val = (n: string) => unxml(new RegExp(`<w:${n}\\s+w:val="([^"]*)"`).exec(props)?.[1] ?? '').trim();
    if (/<w:(?:docPartObj|docPartList|picture|group)\b/.test(props)) continue;
    const start = m.index + m[0].indexOf('<w:sdtContent>');
    const end = m.index + m[0].length;
    const list = pieces(xml, start, end);
    const now = list.map((p) => p.t).join('');
    const empty = /<w:showingPlcHdr\b/.test(props);
    const name = val('alias') || val('tag') || (empty ? now : '');
    if (!name || !list.length) continue;
    taken.push([m.index, end]);
    // A filled field is no hint any more.
    const plain: [number, number, string][] = empty ? [[m.index, m.index + m[0].indexOf('<w:sdtContent>'), xml.slice(m.index, start).replace(/<w:showingPlcHdr\s*\/>/, '')]] : [];
    if (/<w14:checkbox>/.test(props)) {
      const on = /<w14:checked\s+w14:val="(?:1|true)"/.test(props);
      out.push({ at: m.index, name, kind: 'box', value: on ? 'yes' : '', put: (v) => [[m.index, start, xml.slice(m.index, start).replace(/(<w14:checked\s+w14:val=")[^"]*"/, `$1${yes(v) ? 1 : 0}"`)], ...swap(list, 0, now.length, yes(v) ? '☒' : '☐')] });
      continue;
    }
    const options = [...props.matchAll(/<w:listItem\s[^>]*?>/g)].map((x) => unxml(/w:displayText="([^"]*)"/.exec(x[0])?.[1] ?? /w:value="([^"]*)"/.exec(x[0])?.[1] ?? '')).filter(Boolean);
    out.push({ at: m.index, name, kind: options.length ? 'choice' : 'text', value: empty ? '' : now, ...(options.length && { options }), put: (v) => [...plain, ...swap(list, 0, now.length, text(v))] });
  }

  // The empty cell right of a label in a table.
  const cells = new Set<number>();
  for (const row of xml.matchAll(/<w:tr[\s>](?:(?!<w:tbl>)[\s\S])*?<\/w:tr>/g)) {
    const list = [...row[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map((c) => ({ from: row.index + c.index, to: row.index + c.index + c[0].length, xml: c[0], t: pieces(c[0], 0, c[0].length).map((p) => p.t).join('').trim() }));
    list.forEach((c, i) => {
      const next = list[i + 1];
      if (!c.t || c.t.length > 90 || !next || next.t || /<w:(?:sdt|drawing|pict)\b/.test(next.xml) || !free(c.from) || !free(next.from)) return;
      cells.add(c.from);
      out.push({
        at: c.from,
        name: c.t.replace(/[\s:.…_]+$/, ''),
        kind: 'text',
        value: '',
        put: (v) => {
          // Into the first line of the cell, after what says how that line looks.
          const m = /<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*[^/])?>(?:\s*<w:pPr>[\s\S]*?<\/w:pPr>|\s*<w:pPr\s*\/>)?/.exec(next.xml);
          if (!m) return [];
          const at = next.from + m.index;
          const run = `<w:r>${tag(text(v))}</w:r>`;
          return [[at, at + m[0].length, /^<w:p(?:\s[^>]*)?\/>$/.test(m[0]) ? `${m[0].replace(/\s*\/>$/, '>')}${run}</w:p>` : m[0] + run]];
        },
      });
    });
    for (const c of list) if (cells.has(c.from)) taken.push([c.from, c.to]);
  }

  // Lines: {{name}}, "Name: ______", "☐ choice", "Name:" and nothing after it.
  for (const p of xml.matchAll(/<w:p(?:\s[^>]*[^/])?>(?:(?!<w:p[\s>])[\s\S])*?<\/w:p>/g)) {
    if (!free(p.index)) continue;
    const list = pieces(xml, p.index, p.index + p[0].length);
    const line = list.map((x) => x.t).join('');
    if (!line.trim()) continue;
    const add = (name: string, a: number, b: number, o: Partial<Place> = {}, pad = '') => name.trim() && out.push({ at: p.index + a / 1e6, name: name.trim().slice(0, 90), kind: 'text', value: '', put: (v) => swap(list, a, b, pad + text(v)), ...o });
    let found = false;
    for (const m of line.matchAll(/\{\{\s*([^{}]{1,80}?)\s*\}\}|«([^«»]{1,80})»/g)) (add(m[1] ?? m[2], m.index, m.index + m[0].length), (found = true));
    for (const m of line.matchAll(/((?:[^_.…:\t☐☒☑]|\.(?!\.)){2,80}?)\s*:?\s*(_{3,}|\.{4,}|…{2,})/g)) (add(m[1], m.index + m[0].length - m[2].length, m.index + m[0].length, {}, /\s$/.test(m[0].slice(0, -m[2].length)) ? '' : ' '), (found = true));
    for (const m of line.matchAll(/([☐☒☑])\s*([^☐☒☑\t]{1,80})/g)) {
      add(m[2], m.index, m.index + 1, { kind: 'box', value: m[1] === '☐' ? '' : 'yes', put: (v) => swap(list, m.index, m.index + 1, yes(v) ? '☒' : '☐') });
      found = true;
    }
    if (!found && /^[^:]{2,60}:\s*$/.test(line)) add(line.replace(/:\s*$/, ''), line.length, line.length, {}, line.endsWith(' ') ? '' : ' ');
  }
  return numbered(out.sort((a, b) => a.at - b.at));
}

const DOC = 'word/document.xml';
function word(data: Buffer) {
  const zip = readZip(data, LIMITS);
  const main = zip.find((e) => e.name === DOC);
  if (!main) throw new Error('This is no Word file (.docx) that can be opened');
  const xml = main.data.toString('utf8');
  return { zip, xml, places: wordPlaces(xml) };
}
function fillWord(data: Buffer, answers: Answers): Buffer {
  const { zip, xml, places } = word(data);
  if (!places.length) throw new Error('No empty places were found in this document. Use change_chat_file with find and replace to put the answers in');
  const edits = [...match(places, answers)].flatMap(([f, v]) => {
    if (f.kind === 'choice' && !f.options!.some((o) => norm(o) === norm(String(v)))) throw new Error(`"${f.name}" can only be: ${f.options!.join(' | ')}`);
    return (f as Place).put(v);
  });
  // Two places in one piece of text ("Name: .... Date: ....") are put together first, from the end to the start.
  let out = xml;
  const spans = new Map<number, [number, number, string][]>();
  for (const e of edits) spans.set(e[0], [...(spans.get(e[0]) ?? []), e]);
  for (const [, list] of [...spans].sort((a, b) => b[0] - a[0])) {
    const old = xml.slice(list[0][0], list[0][1]);
    const now = list.length === 1 ? list[0][2] : merge(old, list.map((e) => e[2]));
    out = out.slice(0, list[0][0]) + now + out.slice(list[0][1]);
  }
  return createZip(zip.map((e) => (e.name === DOC ? { name: e.name, data: out } : e)));
}
/** Several changes of one piece of text: each only touched its own part. */
function merge(old: string, news: string[]): string {
  const parts = news
    .map((n) => {
      const base = old.replace(/^<w:t(?:\s[^>]*)?>/, '<w:t xml:space="preserve">');
      let a = 0;
      while (a < base.length && a < n.length && base[a] === n[a]) a++;
      let z = 0;
      while (z < base.length - a && z < n.length - a && base[base.length - 1 - z] === n[n.length - 1 - z]) z++;
      return { base, a, b: base.length - z, t: n.slice(a, n.length - z) };
    })
    .sort((x, y) => y.a - x.a);
  return parts.reduce((s, p) => s.slice(0, p.a) + p.t + s.slice(p.b), parts[0].base);
}

// ---- Both ------------------------------------------------------------------------------------------------------------
export async function readForm(name: string, data: Buffer): Promise<FormField[]> {
  const list = /\.pdf$/i.test(name) ? (await pdf(data)).fields : word(data).places;
  return list.map(({ name: n, kind, value, options, max }) => ({ name: n, kind, value, ...(options && { options }), ...(max && { max }) }));
}
export const fillForm = async (name: string, data: Buffer, answers: Answers): Promise<Buffer> => (/\.pdf$/i.test(name) ? fillPdf(data, answers) : fillWord(data, answers));
