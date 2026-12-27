// R155: how an answer's Markdown becomes the HTML of the chat — GitHub callouts, code blocks with a language label, a
// copy button and syntax colours (closed blocks only, highlighter loaded on first use), tidy task lists, tables that
// scroll on a phone, and a strict sanitiser: no style attributes, and no classes but our own fixed set.
//
// Our own elements carry a random per-render mark (data-hm); the sanitiser keeps our classes only on marked elements
// and drops every data- attribute, so nothing the model writes as raw HTML can borrow our look or our buttons.
import DOMPurify from 'dompurify';
import { Marked, Renderer, type Tokens } from 'marked';

type Pending = { lang: string; code: string };

/** The five GitHub callout types: title and icon (16×16, drawn in currentColor). */
export const CALLOUTS: Record<string, { title: string; icon: string }> = {
  note: { title: 'Note', icon: '<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.25v4M8 4.6v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
  tip: { title: 'Tip', icon: '<path d="M8 1.75a4.25 4.25 0 0 0-2.6 7.6c.5.4.85.95.85 1.6v.3h3.5v-.3c0-.65.35-1.2.85-1.6A4.25 4.25 0 0 0 8 1.75z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6.25 13.5h3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' },
  important: { title: 'Important', icon: '<path d="M2.5 2.75h11v8h-6l-3 2.5v-2.5h-2z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 4.75v2.75M8 9.3v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
  warning: { title: 'Warning', icon: '<path d="M8 2 1.75 13.25h12.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.5v3M8 11.4v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
  caution: { title: 'Caution', icon: '<path d="M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4L1.75 10.6V5.4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 4.75v3.5M8 10.6v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
};

const LANG_NAMES: Record<string, string> = {
  js: 'JavaScript', javascript: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX',
  py: 'Python', python: 'Python', sh: 'Shell', shell: 'Shell', bash: 'Bash', zsh: 'Zsh', console: 'Console', ps1: 'PowerShell', powershell: 'PowerShell', pwsh: 'PowerShell',
  json: 'JSON', jsonc: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI', html: 'HTML', xml: 'XML', svg: 'SVG', css: 'CSS', sql: 'SQL',
  go: 'Go', golang: 'Go', rust: 'Rust', rs: 'Rust', java: 'Java', kotlin: 'Kotlin', kt: 'Kotlin', c: 'C', h: 'C', cpp: 'C++', 'c++': 'C++', cs: 'C#', csharp: 'C#',
  php: 'PHP', ruby: 'Ruby', rb: 'Ruby', swift: 'Swift', md: 'Markdown', markdown: 'Markdown', diff: 'Diff', patch: 'Diff', dockerfile: 'Dockerfile', docker: 'Dockerfile',
  prompt: 'Prompt', text: 'Text', txt: 'Text', plaintext: 'Text',
};
/** Blocks that are prose, never coloured (picture prompts wrap like text). */
const PLAIN = new Set(['', 'prompt', 'text', 'txt', 'plain', 'plaintext']);
/** Longer blocks stay plain: colouring them costs more than it gives. */
const MAX_HIGHLIGHT = 20_000;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** The language word of a fence ("```Python title=x" → "python"), only safe characters. */
export const cleanLang = (lang?: string) => (lang ?? '').trim().split(/\s+/)[0].toLowerCase().replace(/[^\w+#.-]/g, '').slice(0, 24);

// ---- the highlighter: loaded once, results cached by (language, code) ----

let highlight: ((lang: string, code: string) => string | undefined) | undefined;
let loading: Promise<void> | undefined;
const coloured = new Map<string, string>();
const keyOf = (lang: string, code: string) => `${lang}\u0000${code}`;

export function loadHighlighter(): Promise<void> {
  return (loading ??= import('./hljsBundle').then((m) => {
    highlight = m.highlightCode;
  }));
}

/** Colours the closed code blocks a render found (once each); the next render shows them. */
export async function highlightPending(items: Pending[]): Promise<void> {
  if (!items.length) return;
  await loadHighlighter();
  for (const { lang, code } of items) {
    const k = keyOf(lang, code);
    if (coloured.has(k)) continue;
    let out: string | undefined;
    try {
      out = highlight?.(lang, code);
    } catch {
      out = undefined;
    }
    coloured.set(k, out ?? ''); // '' = this language is unknown: stays plain, never asked again
    if (coloured.size > 400) coloured.delete(coloured.keys().next().value!);
  }
}

// ---- the renderer ----

let cur: { mark: string; pending: Pending[] } = { mark: '', pending: [] };
const own = () => ` data-hm="${cur.mark}"`;

/** A fenced block is closed when its raw text ends with a fence line (an indented block is always whole). */
const isClosed = (t: Tokens.Code) => t.codeBlockStyle === 'indented' || /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*$/.test(t.raw.replace(/\s+$/, ''));

/**
 * R222: "<d>" and other words between < > that are no HTML ("<lora:x>", "<speaker>") are text the user wants to read and
 * copy (only bare ones: anything with attributes is left to the sanitiser): the sanitiser threw them away without a word, so a prompt lost its marks on the screen.
 */
const REAL_TAG = new Set(
  ('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption center cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure font footer form frame frameset g circle ellipse line path polygon polyline rect svg defs lineargradient radialgradient stop text tspan use symbol mask clippath filter marker pattern title desc h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark math menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span strike strong style sub summary sup table tbody td template textarea tfoot th thead time tr track tt u ul var video wbr math mi mn mo ms mtext mrow mfrac msqrt mroot msub msup msubsup munder mover munderover mtable mtr mtd mspace mstyle semantics annotation').split(' '),
);
export const keepOddTags = (html: string) => html.replace(/<\/?([a-z][\w-]*)(?::[\w.:-]*)?\s*>/gi, (t, name: string) => (REAL_TAG.has(name.toLowerCase()) ? t : esc(t)));

const md = new Marked({ gfm: true, breaks: true });
md.use({
  renderer: {
    html(token) {
      return keepOddTags(token.text);
    },
    code(token) {
      const lang = cleanLang(token.lang);
      const closed = isClosed(token);
      let body = esc(token.text);
      let hl = false;
      if (closed && !PLAIN.has(lang) && token.text.length <= MAX_HIGHLIGHT) {
        const done = coloured.get(keyOf(lang, token.text));
        if (done) [body, hl] = [done, true];
        else if (done === undefined) cur.pending.push({ lang, code: token.text });
      }
      const name = LANG_NAMES[lang] ?? lang;
      const cls = lang ? ` class="language-${lang}${hl ? ' hljs' : ''}"` : '';
      return `<div${own()} class="hm-code${closed ? '' : ' hm-code-open'}"><div${own()} class="hm-code-bar"><span${own()} class="hm-code-lang">${esc(name || 'Code')}</span><button${own()} type="button" class="hm-copy" aria-label="Copy code">Copy</button></div><pre${own()}><code${own()}${cls}>${body}\n</code></pre></div>\n`;
    },
    blockquote(token) {
      const m = /^\[!([a-z]+)\][^\S\n]*([^\n]*)(?:\n|$)/i.exec(token.text);
      const type = m?.[1].toLowerCase();
      const kind = type ? CALLOUTS[type] : undefined;
      if (!m || !kind) return false; // an unknown type stays a normal quote
      const rest = token.text.slice(m[0].length);
      const body = rest.trim() ? this.parser.parse(md.lexer(rest)) : '';
      const title = m[2].trim() ? esc(m[2].trim()) : kind.title;
      return `<div${own()} class="hm-callout hm-callout-${type}" role="note"><p${own()} class="hm-callout-title"><svg${own()} class="hm-callout-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">${kind.icon}</svg>${title}</p>${body}</div>\n`;
    },
    checkbox({ checked }) {
      return `<span${own()} class="hm-check${checked ? ' hm-check-on' : ''}" role="img" aria-label="${checked ? 'done' : 'not done'}"></span>`;
    },
    table(token) {
      return `<div${own()} class="hm-table">${Renderer.prototype.table.call(this, token)}</div>\n`;
    },
  },
});

// ---- the sanitiser ----

/** Our classes (only on our own marked elements). */
const OUR_CLASS = /^(?:hm-[a-z0-9-]+|language-[\w+#.-]{1,24}|hljs)$/;
/** The highlighter's colour classes: only a colour, allowed anywhere. */
const HLJS_CLASS = /^(?:hljs-[a-z0-9_-]+|[a-z]+_{1,2})$/;

const SANITIZE = {
  ADD_ATTR: ['target'],
  FORBID_ATTR: ['style', 'action', 'formaction'],
  FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'option', 'dialog', 'template'],
  SANITIZE_NAMED_PROPS: true,
};

let purifier: ReturnType<typeof DOMPurify> | undefined;
function purify() {
  if (purifier) return purifier;
  const p = DOMPurify(window);
  p.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element;
    if (typeof el.getAttribute !== 'function') return;
    const mine = !!cur.mark && el.getAttribute('data-hm') === cur.mark;
    for (const a of [...el.attributes]) if (a.name.startsWith('data-')) el.removeAttribute(a.name);
    const cls = el.getAttribute('class');
    if (cls !== null) {
      const keep = cls.split(/\s+/).filter((c) => (mine && OUR_CLASS.test(c)) || HLJS_CLASS.test(c));
      if (keep.length) el.setAttribute('class', keep.join(' '));
      else el.removeAttribute('class');
    }
    // A button the model wrote does nothing (only our copy button is wired up).
    if (el.tagName === 'BUTTON' && !mine) {
      el.setAttribute('type', 'button');
      el.setAttribute('disabled', '');
    }
  });
  return (purifier = p);
}

const mark = () => {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
};

// ---- streaming ----

/** The text ends inside a code block that has not closed yet. */
export function openFence(text: string): boolean {
  let fence = '';
  for (const l of text.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
    if (!f) continue;
    if (!fence) fence = f;
    else if (f[0] === fence[0] && f.length >= fence.length && /^\s*[`~]+\s*$/.test(l)) fence = '';
  }
  return !!fence;
}

/**
 * While an answer streams, what would jump waits a moment: a callout marker still being typed ("> [!WAR") and table
 * rows whose --- row has not come yet (they would show as text first). Inside an open code block nothing waits.
 */
export function streamSafe(text: string): string {
  if (openFence(text)) return text;
  const lines = text.split('\n');
  let end = lines.length;
  if (end && /^\s*(?:>\s*)+\[(?:!\w*)?$/.test(lines[end - 1])) end--;
  let k = end;
  while (k > 0 && /^\s*\|/.test(lines[k - 1])) k--;
  if (k < end) {
    const rows = lines.slice(k, end);
    const cells = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|');
    // The --- row is there and has a --- for every column of the header ("|---" alone is still being typed).
    const sep = rows.length >= 2 && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(rows[1]) && cells(rows[1]).length >= cells(rows[0]).length;
    if (!sep) end = k;
  }
  return lines.slice(0, end).join('\n');
}

/**
 * Markdown → sanitised HTML for the chat. `live`: the answer is still streaming (see streamSafe). `before` works on
 * the HTML before it is sanitised (HiveMind's file links). `pending`: closed code blocks still to colour.
 */
export function renderMarkdown(text: string, o: { live?: boolean; before?: (html: string) => string } = {}): { html: string; pending: Pending[] } {
  const pending: Pending[] = [];
  cur = { mark: mark(), pending };
  try {
    const raw = md.parse(o.live ? streamSafe(text) : text, { async: false }) as string;
    const html = purify().sanitize(o.before ? o.before(raw) : raw, SANITIZE) as unknown as string;
    return { html, pending };
  } finally {
    cur = { mark: '', pending: [] };
  }
}
