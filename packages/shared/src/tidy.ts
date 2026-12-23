/**
 * R50 (generic): lists and tables a model writes, made tidy in code — a small model numbers "1. 1. 1.", writes picture
 * numbers out of order (6, 7, 8, 12, 10), repeats the same long recipe name on every line, and gives table rows a
 * different number of cells. Code blocks are left alone. Safe to run twice (the server saves it, the page shows it).
 */

const NUMBERED = /^(\s*)(\d+)([.)])\s+(.*)$/;
const BULLET = /^(\s*)([-*•])\s+(.*)$/;

/** A repeated long part of every item ("(illustrious checkpoint + LoRA XLBlastoiseV2 + …)"), or undefined. */
export function sharedPart(items: string[]): string | undefined {
  if (items.length < 3) return undefined;
  const [first, ...rest] = items;
  // The longest run of words (16+ characters) that every item has: "waiIllustriousSDXL_v170 (illustrious … + LoRA …)".
  const words = first.split(/\s+/).filter(Boolean);
  for (let len = words.length; len >= 1; len--) {
    for (let i = 0; i + len <= words.length; i++) {
      // Dashes and commas at its ends belong to the items ("… — good"), not to the name.
      const part = words.slice(i, i + len).join(' ').replace(/^[—–,;:-]+\s*|\s*[—–,;:-]+$/g, '');
      // Only a name-like part (a model or LoRA name: digits, _ or +, camelCase), never plain prose words.
      if (part.length < 16 || !/[a-z]/i.test(part) || !/[_+]|\d|[a-z][A-Z]/.test(part)) continue;
      if (part.length > first.length * 0.9) continue; // the whole item: they are the same line, not a repeated name
      if (rest.every((it) => it.includes(part))) return part;
    }
  }
  // A shared parenthetical inside differing words.
  for (const m of first.matchAll(/_?\([^()]{16,}\)_?/g)) if (rest.every((it) => it.includes(m[0]))) return m[0];
  return undefined;
}

const clean = (s: string) =>
  s
    .replace(/\s*[—–-]\s*$/, '')
    .replace(/\(\s*\)|_\s*_/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/^[,;:\s—–-]+/, '')
    .trim();

function tidyList(lines: string[], numbered: boolean): string[] {
  const rx = numbered ? NUMBERED : BULLET;
  const parts = lines.map((l) => l.match(rx)!);
  const indent = parts[0][1];
  let items = parts.map((m) => (numbered ? m[4] : m[3]));
  const out: string[] = [];
  const shared = sharedPart(items);
  if (shared) {
    // Said once above the list (a blank line after it, or markdown reads the list as part of that line).
    out.push(`${indent}All: ${/^_?\([^()]*\)_?$/.test(shared) ? shared.replace(/^_?\(|\)_?$/g, '').trim() : shared}`, '');
    items = items.map((it) => clean(it.split(shared).join(' ')));
  }
  if (numbered) {
    const nums = parts.map((m) => Number(m[2]));
    const distinct = new Set(nums).size === nums.length;
    const order = items.map((it, i) => ({ it, n: nums[i], i }));
    // Distinct numbers (picture numbers) are kept and put in order; "1. 1. 1." from a model is numbered again from
    // its first number (a list split by a paragraph goes on at 2, never back to 1).
    if (distinct) order.sort((a, b) => a.n - b.n || a.i - b.i);
    const sequential = order.every((o, i) => o.n === order[0].n + i);
    // Markdown numbers a list from its first number on (6, 10, 12 shows as 6, 7, 8): numbers with gaps (picture
    // numbers) become bullets that say the real number.
    if (distinct && !sequential) order.forEach((o) => out.push(`${indent}- **#${o.n}** ${o.it}`));
    else order.forEach((o, i) => out.push(`${indent}${distinct ? o.n : nums[0] + i}${parts[o.i][3]} ${o.it}`));
  } else items.forEach((it, i) => out.push(`${indent}${parts[i][2]} ${it}`));
  return out;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
const SEP_CELL = /^:?-{1,}:?$/;

function tidyTable(lines: string[]): string[] {
  // The header says how many columns there are; extra cells of a row go into its last cell (nothing is dropped).
  const width = cells(lines[0]).length;
  const rows = lines.map(cells).map((r) => (r.length > width ? [...r.slice(0, width - 1), r.slice(width - 1).filter(Boolean).join(' ')] : r));
  const hasSep = rows.length > 1 && rows[1].every((c) => SEP_CELL.test(c) || c === '');
  const body = hasSep ? [rows[0], ...rows.slice(2)] : rows;
  const full = body.map((r) => [...r, ...Array(Math.max(0, width - r.length)).fill('')].slice(0, width));
  const sep = hasSep ? [...rows[1], ...Array(Math.max(0, width - rows[1].length)).fill('---')].slice(0, width).map((c) => (SEP_CELL.test(c) ? c : '---')) : Array(width).fill('---');
  const len = (s: string) => [...s].length;
  const w = Array.from({ length: width }, (_, i) => Math.min(40, Math.max(3, ...full.map((r) => len(r[i])))));
  const pad = (s: string, i: number) => s + ' '.repeat(Math.max(0, w[i] - len(s)));
  const line = (r: string[]) => `| ${r.map(pad).join(' | ')} |`;
  return [line(full[0]), `| ${sep.map((c, i) => (c.startsWith(':') && c.endsWith(':') ? `:${'-'.repeat(Math.max(1, w[i] - 2))}:` : c.endsWith(':') ? `${'-'.repeat(Math.max(1, w[i] - 1))}:` : '-'.repeat(w[i]))).join(' | ')} |`, ...full.slice(1).map(line)];
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

/**
 * R155: an answer a small model put in bold as a whole ("**Sure! Here is … done.**", or every line on its own) is
 * plain text again. Only when ALL prose is bold from its start to its end; code blocks are never touched.
 */
function unboldAll(lines: string[], inCode: boolean[]): string[] {
  const prose = lines.map((l, i) => (inCode[i] || !l.trim() ? -1 : i)).filter((i) => i >= 0);
  if (!prose.length) return lines;
  const first = prose[0];
  const last = prose[prose.length - 1];
  const joined = prose.map((i) => lines[i].trim()).join('\n');
  const marks = joined.split('**').length - 1;
  // One bold span over the whole answer (bold cannot cross paragraphs, so the ** even show as stars there).
  if (marks === 2 && /^\*\*(?!\*)/.test(joined) && /[^*]\*\*$/.test(joined) && (prose.length > 1 || joined.length >= 60)) {
    return lines.map((l, i) => (i === first && i === last ? l.replace('**', '').replace(/\*\*(\s*)$/, '$1') : i === first ? l.replace('**', '') : i === last ? l.replace(/\*\*(\s*)$/, '$1') : l));
  }
  // Every prose line bold on its own (three or more lines).
  const bold = (l: string) => /^\*\*(?!\*)[\s\S]*[^*\s]\*\*$/.test(l.trim()) && l.split('**').length === 3;
  if (prose.length >= 3 && prose.every((i) => bold(lines[i]))) return lines.map((l, i) => (prose.includes(i) ? l.replace(/^(\s*)\*\*/, '$1').replace(/\*\*(\s*)$/, '$1') : l));
  return lines;
}

/**
 * Tidy lists and tables in markdown text (outside code blocks). R155 also mends the layout mistakes small models make:
 * "##Title" (a heading without its space), a table glued to the line above (it then shows as plain text), an answer
 * that is bold as a whole, and — when the text is final (`closeFences`, the default; off while it streams) — a code
 * block that never closes. Text inside code is never changed. Callouts ("> [!NOTE]") and task lists pass unchanged.
 */
export function tidyMarkdown(text: string, opts: { closeFences?: boolean } = {}): string {
  const lines = text.split('\n');
  const out: string[] = [];
  const inCode: boolean[] = [];
  const push = (l: string, code: boolean) => {
    out.push(l);
    inCode.push(code);
  };
  let fence = '';
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    const f = FENCE.exec(l)?.[1];
    // A fence closes only with the same character, at least as long, and nothing after it.
    if (f && (!fence || (f[0] === fence[0] && f.length >= fence.length && /^\s*[`~]+\s*$/.test(l)))) {
      fence = fence ? '' : f;
      push(l, true);
      i++;
      continue;
    }
    if (fence) {
      push(l, true);
      i++;
      continue;
    }
    // "##Title" → "## Title" (two to six #, then a letter or digit; "#1" and "#hashtag" are no headings).
    if (/^#{2,6}[\p{L}\p{N}]/u.test(l)) {
      push(l.replace(/^(#{2,6})/, '$1 '), false);
      i++;
      continue;
    }
    const kind = NUMBERED.test(l) ? 'n' : BULLET.test(l) ? 'b' : TABLE_ROW.test(l) ? 't' : '';
    if (!kind) {
      push(l, false);
      i++;
      continue;
    }
    const indent = (l.match(/^\s*/) ?? [''])[0];
    let j = i;
    const block: string[] = [];
    while (j < lines.length) {
      const x = lines[j];
      const same = kind === 'n' ? NUMBERED.test(x) : kind === 'b' ? BULLET.test(x) : TABLE_ROW.test(x);
      if (!same || (kind !== 't' && (x.match(/^\s*/) ?? [''])[0] !== indent)) break;
      block.push(x);
      j++;
    }
    // A real table (its second row is the --- row) right under a line of text: an empty line first, or it is text.
    const prev = out[out.length - 1];
    if (kind === 't' && block.length >= 2 && !indent && cells(block[1]).every((c) => SEP_CELL.test(c)) && prev !== undefined && prev.trim() && !TABLE_ROW.test(prev) && !inCode[inCode.length - 1]) push('', false);
    for (const x of kind === 't' ? (block.length >= 2 ? tidyTable(block) : block) : tidyList(block, kind === 'n')) push(x, false);
    i = j;
  }
  // A code block still open at the end of a final answer: closed, so the text after it is not swallowed next time.
  if (fence && opts.closeFences !== false) push(fence[0].repeat(fence.length), true);
  return unboldAll(out, inCode).join('\n');
}
