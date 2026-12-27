// R244: files dropped in the chat: read them again in a later message, find a part of a long one, and add up a table.
import { readFileSync } from 'node:fs';
import type { AgentTool } from './chatAgent.js';
import { calculate } from './factWork.js';
import { listChatFolder } from '../services/chatFolder.js';
import { safePath } from '../services/files.js';
import { isDoc, isTable, docText, cellNumber, readTable, showNumber, tableOf } from '../services/docText.js';
import { isTextLike } from '../services/chatFiles.js';
import { partsWith } from '../services/pageText.js';

export interface ChatFileRef {
  name: string;
  read(): Buffer;
}
/** The files in this chat's own folder, no pictures. */
export const chatFileRefs = (chatId: string): ChatFileRef[] =>
  listChatFolder(chatId).filter((f) => !/\.(png|jpe?g|webp|gif|mp4|webm|glb|stl|blend)$/i.test(f.path)).map((f) => ({ name: f.path.split('/').pop()!, read: () => readFileSync(safePath(f.path)) }));

const pickFile = (files: ChatFileRef[], ref: unknown): ChatFileRef => {
  const want = String(ref ?? '').replace(/\\/g, '/').split('/').pop()!.trim().toLowerCase();
  const f = files.find((x) => x.name.toLowerCase() === want) ?? (want ? files.find((x) => x.name.toLowerCase().includes(want)) : undefined) ?? (files.length === 1 ? files[0] : undefined);
  if (!f) throw new Error(`No file "${String(ref ?? '')}" in this chat. The files are: ${files.map((x) => x.name).join(', ') || 'none'}`);
  return f;
};

/** One row's value of "Pieces * Price each": the column names replaced by the row's numbers, then worked out. */
function rowValue(expr: string, head: string[], row: string[]): number | undefined {
  let missing = false;
  let out = expr;
  for (const [i, h] of [...head.entries()].filter(([, h]) => h).sort((a, b) => b[1].length - a[1].length)) {
    const name = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\[${name}\\]|(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])`, 'giu'), () => {
      const n = cellNumber(row[i]);
      if (n === undefined) missing = true;
      return `(${n ?? 0})`;
    });
  }
  return missing ? undefined : calculate(out);
}

function rowTest(where: string, head: string[]): (row: string[]) => boolean {
  const tests = where.split(/\s+and\s+/i).filter((x) => x.trim()).map((w) => {
    const m = /^\s*\[?(.+?)\]?\s*(>=|<=|!=|<>|=|>|<|contains)\s*["']?(.*?)["']?\s*$/i.exec(w);
    const i = m ? head.findIndex((h) => h.toLowerCase() === m[1].trim().toLowerCase()) : -1;
    if (!m || i < 0) throw new Error(`Cannot read the filter "${w}". Write e.g. "Month = Jan and Pieces > 10". The columns are: ${head.join(', ')}`);
    const want = m[3];
    return (r: string[]) => {
      const v = r[i] ?? '';
      const [a, b] = [cellNumber(v), cellNumber(want)];
      const cmp = a !== undefined && b !== undefined ? a - b : v.toLowerCase().localeCompare(want.toLowerCase());
      switch (m[2].toLowerCase()) {
        case '=': return cmp === 0;
        case '!=': case '<>': return cmp !== 0;
        case '>': return cmp > 0;
        case '<': return cmp < 0;
        case '>=': return cmp >= 0;
        case '<=': return cmp <= 0;
        default: return v.toLowerCase().includes(want.toLowerCase());
      }
    };
  });
  return (r) => tests.every((t) => t(r));
}

/** Exported for the tests. */
export function tableMath(name: string, data: Buffer, a: Record<string, unknown>): string {
  const sheets = readTable(name, data);
  const wanted = String(a.sheet ?? '').trim().toLowerCase();
  const sheet = sheets.find((s) => s.name.toLowerCase() === wanted) ?? sheets.find((s) => s.rows.length > 1);
  if (!sheet) throw new Error('That file has no rows');
  const { head, body } = tableOf(sheet);
  const value = String(a.value ?? '').trim();
  const op = String(a.op ?? 'sum').toLowerCase();
  const by = String(a.by ?? '').trim();
  const at = by ? head.findIndex((h) => h.toLowerCase() === by.toLowerCase()) : -1;
  if (by && at < 0) throw new Error(`There is no column "${by}". The columns are: ${head.join(', ')}`);
  const rows = a.where ? body.filter(rowTest(String(a.where), head)) : body;
  const work = (rs: string[][]): string => {
    if (op === 'count') return String(rs.length);
    const v = rs.map((r) => rowValue(value, head, r)).filter((x): x is number => x !== undefined);
    if (!v.length) return 'no numbers';
    const sum = v.reduce((x, y) => x + y, 0);
    return showNumber(op === 'average' ? sum / v.length : op === 'min' ? v.reduce((x, y) => Math.min(x, y)) : op === 'max' ? v.reduce((x, y) => Math.max(x, y)) : sum);
  };
  if (op !== 'count' && !value) throw new Error(`Give value: a column or a sum of columns, e.g. "Pieces * Price". The columns are: ${head.join(', ')}`);
  const what = `${op}${value ? ` of ${value}` : ''}${a.where ? ` where ${String(a.where)}` : ''} (sheet ${sheet.name}, ${rows.length} rows)`;
  if (at < 0) return `${what}: ${work(rows)}`;
  const groups = new Map<string, string[][]>();
  for (const r of rows) {
    const k = r[at] || '(empty)';
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return `${what} per ${head[at]}:\n${[...groups].slice(0, 200).map(([k, rs]) => `- ${k}: ${work(rs)}`).join('\n')}\nAll together: ${work(rows)}`;
}

/** Offered only when the chat has files to read. */
export function fileReadTools(files: () => ChatFileRef[]): AgentTool[] {
  const now = files();
  if (!now.length) return [];
  const file = { type: 'string', description: `The file name, e.g. ${now[0].name}` };
  const tools: AgentTool[] = [
    {
      def: {
        type: 'function',
        function: {
          name: 'read_chat_file',
          description: 'Read a file the user put in this chat: Excel, CSV, Word, PowerPoint, PDF or text. With find: only the parts of a long file with those words. Not for project files (read_file).',
          parameters: { type: 'object', properties: { file, find: { type: 'string', description: 'Words to look for in a long file (optional)' } }, required: ['file'] },
        },
      },
      label: (a) => `Reading ${String(a.file ?? 'the file').split('/').pop()}${a.find ? `: ${String(a.find).slice(0, 60)}` : ''}`,
      run: async (a) => {
        const f = pickFile(files(), a.file);
        const data = f.read();
        const text = isTextLike(f.name, data) && !isTable(f.name) ? data.toString('utf8') : isDoc(f.name) || isTable(f.name) ? await docText(f.name, data, 400_000) : undefined;
        if (text === undefined) throw new Error(`${f.name} cannot be read as text`);
        const find = String(a.find ?? '').trim();
        if (find) return { text: partsWith(text, find, 6) ?? `Nothing in ${f.name} matches "${find}". Its start:\n${text.slice(0, 3000)}` };
        return { text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n(cut off: ${text.length.toLocaleString('en')} characters in all; use find for the rest)` : text };
      },
    },
  ];
  if (now.some((f) => isTable(f.name)))
    tools.push({
      def: {
        type: 'function',
        function: {
          name: 'table_math',
          description: 'Exact sums over ALL rows of an Excel or CSV file in this chat. Never add up rows yourself. Example: {"file":"sales.xlsx","value":"Pieces * Price each","op":"sum","by":"Product","where":"Month = Jan"}',
          parameters: {
            type: 'object',
            properties: {
              file,
              sheet: { type: 'string', description: 'Sheet name (default the first with rows)' },
              value: { type: 'string', description: 'A column, or a sum with columns' },
              op: { type: 'string', enum: ['sum', 'average', 'min', 'max', 'count'] },
              by: { type: 'string', description: 'A column to group by (optional)' },
              where: { type: 'string', description: 'Filter, e.g. Month = Jan and Pieces > 10 (optional)' },
            },
            required: ['file', 'op'],
          },
        },
      },
      label: (a) => `Adding up ${String(a.value ?? 'rows')}${a.by ? ` per ${String(a.by)}` : ''}`,
      run: async (a) => {
        const f = pickFile(files().filter((x) => isTable(x.name)), a.file);
        return { text: tableMath(f.name, f.read(), a) };
      },
    });
  return tools;
}
