import { readFileSync } from 'node:fs';
import { tidyMarkdown } from '@hivemind/shared';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

// A browser page for DOMPurify and the checks (jsdom lives in the web workspace, so it is set up here by hand).
const page = new JSDOM('<!doctype html><html><body></body></html>').window;
Object.assign(globalThis, { window: page, document: page.document });
const { render } = await import('../components/AnswerView');
const { CALLOUTS, highlightPending, openFence, renderMarkdown, streamSafe } = await import('../components/markdown');
const { speakable } = await import('../voice');

/** R155: answers in the chat use layout, colour and type — and stay safe while doing it. */
const dom = (html: string) => {
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
};
const html = (md: string, live = false) => renderMarkdown(md, { live }).html;

/** A long answer that uses everything (the eye-check sample has the same parts). */
const LONG = [
  '## Setting up the build',
  'Start with **Node 20**. Then:',
  '1. Install\n2. Build\n3. Test',
  '> [!TIP]\n> Use `npm ci` on a build server.',
  '| tool | speed | size |\n|---|---:|---|\n| esbuild | fast | 9 MB |\n| tsc | slow | 20 MB |',
  '```ts\nexport function add(a: number, b: number) {\n  return a + b; // sum\n}\n```',
  '- [x] lint\n- [ ] deploy',
  '> [!WARNING]\n> Never commit `.env`.',
  'Press <kbd>Ctrl</kbd>+<kbd>S</kbd>.\n\n---\n\nDone.',
]
  .join('\n\n')
  .repeat(6);

describe('R155 callouts', () => {
  it('each GitHub type gets its own class, icon and title; the marker line is gone', () => {
    for (const type of Object.keys(CALLOUTS)) {
      const d = dom(html(`> [!${type.toUpperCase()}]\n> Mind the **gap**.`));
      const box = d.querySelector(`div.hm-callout.hm-callout-${type}`)!;
      expect(box, type).toBeTruthy();
      expect(box.querySelector('.hm-callout-title')!.textContent).toBe(CALLOUTS[type].title);
      expect(box.querySelector('svg.hm-callout-icon')).toBeTruthy();
      expect(box.querySelector('strong')!.textContent).toBe('gap');
      expect(box.textContent).not.toContain('[!');
    }
  });
  it('lower case, a title of its own, and lists inside', () => {
    const d = dom(html('> [!tip] Faster builds\n> - one\n> - two'));
    expect(d.querySelector('.hm-callout-tip .hm-callout-title')!.textContent).toBe('Faster builds');
    expect(d.querySelectorAll('.hm-callout-tip li')).toHaveLength(2);
  });
  it('an unknown type and a plain quote stay normal quotes', () => {
    for (const md of ['> [!FOO]\n> text', '> just a quote']) {
      const d = dom(html(md));
      expect(d.querySelector('blockquote')).toBeTruthy();
      expect(d.querySelector('.hm-callout')).toBeNull();
    }
  });
  it('a callout title cannot carry HTML', () => {
    const d = dom(html('> [!NOTE] <img src=x onerror=alert(1)>\n> body'));
    expect(d.querySelector('img')).toBeNull();
    expect(d.querySelector('.hm-callout-title')!.textContent).toContain('<img');
  });
});

describe('R155 code, task lists, tables', () => {
  it('a code block has a language label and a copy button; prompt blocks keep their wrapping class', () => {
    const d = dom(html('```py\nprint(1)\n```\n\n```prompt\na cat on a sofa\n```'));
    const [py, prompt] = [...d.querySelectorAll('.hm-code')];
    expect(py.querySelector('.hm-code-lang')!.textContent).toBe('Python');
    expect(py.querySelector('button.hm-copy')!.textContent).toBe('Copy');
    expect(py.querySelector('pre > code.language-py')!.textContent).toBe('print(1)\n');
    expect(prompt.querySelector('pre > code.language-prompt')).toBeTruthy();
  });
  it('closed blocks are coloured once the highlighter is loaded; prompt/text blocks never', async () => {
    const md = '```ts\nconst a: number = 1; // one\n```\n\n```text\nconst b = 2\n```';
    const first = renderMarkdown(md);
    expect(first.pending).toEqual([{ lang: 'ts', code: 'const a: number = 1; // one' }]);
    await highlightPending(first.pending);
    const again = renderMarkdown(md);
    expect(again.pending).toEqual([]);
    const d = dom(again.html);
    expect(d.querySelector('code.language-ts.hljs .hljs-keyword')!.textContent).toBe('const');
    expect(d.querySelector('code.language-ts .hljs-comment')).toBeTruthy();
    expect(d.querySelector('code.language-text')!.innerHTML).toBe('const b = 2\n');
  });
  it('an unknown language is labelled but stays plain, and is asked only once', async () => {
    const md = '```klingon\nqapla\n```';
    await highlightPending(renderMarkdown(md).pending);
    const r = renderMarkdown(md);
    expect(r.pending).toEqual([]);
    expect(dom(r.html).querySelector('.hm-code-lang')!.textContent).toBe('klingon');
  });
  it('task lists become check marks, no form inputs', () => {
    const d = dom(html('- [x] install\n- [ ] test'));
    expect(d.querySelector('input')).toBeNull();
    expect(d.querySelectorAll('.hm-check')).toHaveLength(2);
    expect(d.querySelectorAll('.hm-check-on')).toHaveLength(1);
    expect(d.querySelector('.hm-check-on')!.getAttribute('aria-label')).toBe('done');
  });
  it('a table sits in a scroll box with a header row', () => {
    const d = dom(html('| a | b |\n|---|--:|\n| 1 | 2 |'));
    expect(d.querySelector('div.hm-table > table > thead th')!.textContent).toBe('a');
    expect(d.querySelector('td[align="right"]')!.textContent).toBe('2');
  });
  it('kbd, inline code, links and lines survive', () => {
    const d = dom(html('Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, run `npm test`, see [docs](https://example.com).\n\n---\n\nend'));
    expect(d.querySelectorAll('kbd')).toHaveLength(2);
    expect(d.querySelector('p code')!.textContent).toBe('npm test');
    expect(d.querySelector('hr')).toBeTruthy();
    expect(render('[docs](https://example.com)').html).toContain('target="_blank" rel="noopener noreferrer"');
  });
  it('file addresses still become download links', () => {
    expect(render('File: `/api/files/raw?path=chats%2Fa%2Fb.md`').html).toMatch(/<a href="\/api\/files\/raw\?path=chats%2Fa%2Fb\.md">📄 b\.md<\/a>/);
  });
});

describe('R155 while the answer streams', () => {
  it('a callout marker being typed waits; once whole it is a callout with its title, before any text comes', () => {
    expect(dom(html('Intro\n\n> [!WAR', true)).textContent).not.toContain('[!');
    expect(dom(html('Intro\n\n> [!', true)).textContent).not.toContain('[');
    const d = dom(html('Intro\n\n> [!WARNING]', true));
    expect(d.querySelector('.hm-callout-warning .hm-callout-title')!.textContent).toBe('Warning');
    expect(dom(html('Intro\n\n> [!WARNING]\n> Do not unplug the dr', true)).querySelector('.hm-callout-warning')!.textContent).toContain('unplug the dr');
  });
  it('table rows wait for their --- row instead of flashing as text', () => {
    expect(streamSafe('Prices:\n\n| item | price |')).toBe('Prices:\n');
    // Half a --- row: still waiting (no "| item | price |" text), then the table.
    expect(dom(html('Prices:\n\n| item | price |\n|---', true)).textContent).not.toContain('item');
    expect(dom(html('Prices:\n\n| item | price |\n|---|--', true)).querySelector('table')).toBeTruthy();
    const d = dom(html('Prices:\n\n| item | price |\n|---|---|\n| tea | 2 |\n| cof', true));
    expect(d.querySelectorAll('tbody tr')).toHaveLength(2);
    // Done (not live): whatever the model wrote is shown.
    expect(html('| not | a table |')).toContain('| not | a table |');
  });
  it('an open code block is shown as code without colours; nothing after it is lost', () => {
    const md = 'Here:\n\n```js\nconst a = 1;\nconst b = [';
    expect(openFence(md)).toBe(true);
    const r = renderMarkdown(md, { live: true });
    expect(r.pending).toEqual([]);
    const d = dom(r.html);
    expect(d.querySelector('.hm-code.hm-code-open code')!.textContent).toBe('const a = 1;\nconst b = [\n');
    // Inside the block nothing is held back: a "|" line is code, not a table.
    expect(streamSafe('```md\n| a | b |')).toBe('```md\n| a | b |');
    // A block that ends with its fence is closed and gets coloured.
    expect(renderMarkdown(`${md}\n\`\`\``, { live: true }).pending).toHaveLength(1);
  });
  it('the shared tidy step keeps a streaming block open and closes it when the answer is final', () => {
    const md = 'Run:\n\n```bash\nnpm i';
    expect(tidyMarkdown(md, { closeFences: false })).toBe(md);
    expect(tidyMarkdown(md)).toBe(`${md}\n\`\`\``);
  });
  it('every prefix of a long answer renders without throwing, the structure only grows, and it stays cheap', () => {
    const t0 = performance.now();
    let n = 0;
    let lastCallouts = 0;
    for (let i = 1; i <= LONG.length; i += 23, n++) {
      const part = tidyMarkdown(LONG.slice(0, i), { closeFences: false });
      let out = '';
      expect(() => (out = renderMarkdown(part, { live: true }).html)).not.toThrow();
      // A callout once shown never turns back into a plain quote.
      const callouts = (out.match(/class="hm-callout /g) ?? []).length;
      expect(callouts).toBeGreaterThanOrEqual(lastCallouts);
      lastCallouts = callouts;
      expect(out).not.toMatch(/\[!(TIP|WARNING)/);
    }
    expect((performance.now() - t0) / n).toBeLessThan(30);
  });
});

describe('R155 sanitising: the model chooses no styles or classes', () => {
  const hostile = [
    '<img src=x onerror="alert(1)">',
    '<script>alert(1)</script>',
    '<a href="javascript:alert(1)">x</a> [y](javascript:alert(2))',
    '<div style="position:fixed;inset:0;background:red">cover</div>',
    '<span class="hm-callout hm-callout-caution text-red-500">fake</span>',
    '<p class="hm-callout" data-hm="0000000000000000">guess</p>',
    '<button class="hm-copy" onclick="alert(1)">Copy</button>',
    '<form action="https://evil.example"><input name="pw" type="password"><textarea></textarea></form>',
    '<svg><script>alert(1)</script><foreignObject><img src=x onerror=alert(1)></foreignObject></svg>',
    '<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="x">',
    '<style>.hm-md{display:none}</style><link rel="stylesheet" href="https://evil.example/x.css">',
    '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
    '```js" onmouseover="alert(1)\ncode\n```',
    '```html\n</code></pre><img src=x onerror=alert(1)>\n```',
    '<img src="https://tracker.example/p.png" id="location" name="cookie">',
  ];
  const OURS = /^(hm-(code|code-open|code-bar|code-lang|copy|callout|callout-[a-z]+|check|check-on|table)|language-[\w+#.-]+|hljs(-[\w-]+)?|[a-z]+_{1,2})$/;
  it('nothing hostile survives', () => {
    for (const md of hostile) {
      const out = render(md).html;
      expect(out, md).not.toMatch(/onerror="|onclick|onmouseover="|javascript:|<script|<style|<iframe|<object|<embed|<form|<input|<textarea|<link/i);
      for (const el of dom(out).querySelectorAll('*')) {
        expect(el.hasAttribute('style'), md).toBe(false);
        for (const a of el.attributes) expect(a.name.startsWith('data-'), md).toBe(false);
        for (const c of el.classList) expect(c, md).toMatch(OURS);
      }
    }
  });
  it('raw HTML cannot borrow our look or our button', () => {
    const d = dom(render(`${hostile[4]}\n\n${hostile[5]}\n\n${hostile[6]}`).html);
    expect(d.querySelector('.hm-callout')).toBeNull();
    expect(d.querySelector('[class]')).toBeNull();
    const b = d.querySelector('button')!;
    expect(b.hasAttribute('disabled')).toBe(true);
    expect(b.classList.contains('hm-copy')).toBe(false);
  });
  it('code text is escaped, never markup', () => {
    const d = dom(render(hostile[13]).html);
    expect(d.querySelector('img')).toBeNull();
    expect(d.querySelector('code')!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(dom(render(hostile[12]).html).querySelector('code')!.className).toBe('language-js');
  });
  it('named elements cannot clobber the page', () => {
    const img = dom(render(hostile[14]).html).querySelector('img')!;
    expect(img.id).not.toBe('location');
    expect(img.getAttribute('name')).not.toBe('cookie');
  });
});

describe('R155 colours: text contrast is at least 4.5:1', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const v: Record<string, string> = {};
  for (const m of css.matchAll(/--(hm-[a-z0-9-]+):\s*(#[0-9a-f]{6})\b/gi)) v[m[1]] = m[2].toLowerCase();
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  it('the dark theme is the base', () => {
    expect([v['hm-page'], v['hm-bg'], v['hm-border']]).toEqual(['#0d1117', '#161b22', '#30363d']);
  });
  const pairs: [string, string][] = [];
  for (const fg of ['hm-text', 'hm-strong', 'hm-muted', 'hm-heading', 'hm-h4', 'hm-link'])
    for (const bg of ['hm-bg', 'hm-page', 'hm-th-bg', 'hm-row-hover', 'hm-note-bg', 'hm-tip-bg', 'hm-important-bg', 'hm-warning-bg', 'hm-caution-bg']) pairs.push([fg, bg]);
  pairs.push(['hm-info', 'hm-note-bg'], ['hm-good', 'hm-tip-bg'], ['hm-accent', 'hm-important-bg'], ['hm-careful', 'hm-warning-bg'], ['hm-wrong', 'hm-caution-bg']);
  pairs.push(['hm-code-text', 'hm-code-inline-bg'], ['hm-muted', 'hm-code-inline-bg']);
  for (const fg of Object.keys(v).filter((k) => k.startsWith('hm-syn-') || k === 'hm-code-text' || k === 'hm-code-bar')) pairs.push([fg, 'hm-code-bg']);
  it.each(pairs)('%s on %s', (fg, bg) => {
    expect(v[fg], fg).toMatch(/^#/);
    expect(v[bg], bg).toMatch(/^#/);
    expect(ratio(v[fg], v[bg])).toBeGreaterThanOrEqual(4.5);
  });
  it('the meanings are told apart: info blue, good green, careful amber, wrong red', () => {
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      const max = Math.max(r, g, b);
      const d = max - Math.min(r, g, b);
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    expect(hue(v['hm-info'])).toBeGreaterThan(195);
    expect(hue(v['hm-info'])).toBeLessThan(230);
    expect(hue(v['hm-good'])).toBeGreaterThan(100);
    expect(hue(v['hm-good'])).toBeLessThan(150);
    expect(hue(v['hm-careful'])).toBeGreaterThan(30);
    expect(hue(v['hm-careful'])).toBeLessThan(50);
    expect(hue(v['hm-wrong']) < 15 || hue(v['hm-wrong']) > 345).toBe(true);
  });
  it('no font or style comes from an outside address', () => {
    expect(css).not.toMatch(/@import\s+url\(|@font-face|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
  });
});

describe('R155 read aloud', () => {
  it('a callout is read as its word, a task without its box', () => {
    const said = speakable('> [!WARNING]\n> Hot.\n\n- [x] done');
    expect(said).toMatch(/^Warning: \s*Hot\.\s*done$/);
    expect(said).not.toMatch(/\[/);
  });
});
