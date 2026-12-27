// H19: the Browser block — headless Chromium (Playwright) inside the container. Steps like "goto", "click", "type",
// "screenshot", "text", "console", "links"; a test mode that opens every page of a project, clicks what can be
// clicked and reports console errors and broken links. It never presses pay / order / buy buttons unless the run
// passed a Pause the owner approved.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/**
 * Serves a folder as a plain static site on 127.0.0.1 for the headless browser only (round 5 fix 2): a separate origin
 * with no CSP sandbox and no HiveMind cookie, so the project's own JavaScript (localStorage etc.) works and it still
 * can't reach HiveMind. The owner's preview link stays sandboxed. Closed when the block is done.
 */
export async function serveDir(dir: string): Promise<{ url: string; close: () => void }> {
  const server = createServer((req, res) => {
    try {
      let rel = decodeURIComponent((req.url ?? '/').split('?')[0]).replace(/^\/+/, '');
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      let full = join(dir, normalize(rel));
      if (full !== dir && !full.startsWith(dir + sep)) {
        res.writeHead(403);
        return res.end();
      }
      let st;
      try {
        st = statSync(full);
      } catch {
        res.writeHead(404);
        return res.end('not found');
      }
      if (st.isDirectory()) {
        full = join(full, 'index.html');
        try {
          statSync(full);
        } catch {
          res.writeHead(404);
          return res.end('not found');
        }
      }
      res.writeHead(200, { 'content-type': STATIC_MIME[extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      createReadStream(full).pipe(res);
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

export interface BrowserStepResult {
  text: string;
  screenshots: { name: string; data: Buffer }[];
}

/**
 * Buttons that spend money, send or post something, delete something or accept terms: only after the owner approved
 * (a Pause in a workflow run; the question buttons in the chat, R175).
 */
export const RISKY =
  /\b(pay|payment|order|buy|purchase|checkout|check out|place order|confirm|bestel|betaal|afrekenen|koop|submit (?:order|payment|application|form)|send|post|publish|tweet|reply|comment|delete|remove|erase|cancel (?:my )?(?:account|subscription|order)|unsubscribe|subscribe|donate|transfer|book(?: now)?|reserve|accept(?: all)?(?: the)? terms|i accept|i agree|agree|sign up|register|create account|verstuur|verzend|versturen|plaatsen|verwijder|verwijderen|akkoord|aanmelden|registreren|reserveer|boek)\b/i;

/** The Chromium Playwright installed in the image (PLAYWRIGHT_BROWSERS_PATH), or a local Chrome/Edge. */
export function chromiumPath(): string | undefined {
  const candidates = [
    process.env.BROWSER_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter((p): p is string => !!p);
  return candidates.find((p) => existsSync(p));
}

export async function browserAvailable(): Promise<boolean> {
  try {
    const pw = await import('playwright-core');
    return existsSync(pw.chromium.executablePath()) || !!chromiumPath();
  } catch {
    return false;
  }
}

export interface Step {
  op: string;
  arg: string;
}

/** One step per line: "goto https://…", "click Shop", "type #name Jarvis", "wait 500", "screenshot home", "text". */
export function parseSteps(text: string): Step[] {
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim())
    .filter((l) => l && !l.startsWith('#'))
    // A line that isn't "<word> …" (e.g. "(+44 −93)" from a Write files block) is not a step: skipped (H26).
    .flatMap((l) => {
      const m = /^(\w+)\s*(.*)$/.exec(l);
      return m ? [{ op: m[1].toLowerCase(), arg: m[2].trim() }] : [];
    });
}

/**
 * Runs the steps in one fresh browser. base = where relative URLs ("/api/projects/preview/…") go (HiveMind itself).
 * allowRisky: a Pause before this block was approved. internet: may open sites outside HiveMind and this machine.
 */
export async function runBrowser(
  steps: Step[],
  o: { base: string; allowRisky?: boolean; internet?: boolean; timeoutMs?: number; signal?: AbortSignal; onStep?: (note: string) => void; /** R175: Chromium (default) or Obscura. */ engine?: 'chromium' | 'obscura' },
): Promise<BrowserStepResult> {
  const pw = await import('playwright-core').catch(() => {
    throw new Error('The browser is not installed in this HiveMind image');
  });
  const out: string[] = [];
  // R175: Obscura only for sites on the internet (it runs behind the chat browser's guard, which never opens this
  // machine); HiveMind's own pages, a project and localhost stay on Chromium. Its browser is shared: only the context closes.
  let shared: import('playwright-core').Browser | undefined;
  let release = () => {};
  if (o.engine === 'obscura') {
    const gotos = steps.filter((s) => s.op === 'goto' || s.op === 'open');
    const outside = o.internet && gotos.length > 0 && gotos.every((s) => /^https?:\/\//i.test(s.arg) && !s.arg.startsWith(o.base) && !/^https?:\/\/(localhost|127\.|\[::1\])/i.test(s.arg)) && !steps.some((s) => s.op === 'test' || s.op === 'links');
    if (!outside) out.push('Engine: Chromium (Obscura only opens sites on the internet, and this block opens pages here or tests a site)');
    else
      try {
        const { webBrowser } = await import('./webBrowser.js');
        const got = await webBrowser().obscuraBrowser();
        shared = got.browser;
        release = got.release;
        out.push('Engine: Obscura');
      } catch (e) {
        out.push(`Engine: Chromium (Obscura could not start: ${(e as Error).message.slice(0, 160)})`);
      }
  }
  const exe = existsSync(pw.chromium.executablePath()) ? undefined : chromiumPath();
  const browser = shared ?? (await pw.chromium.launch({ headless: true, ...(exe && { executablePath: exe }), args: ['--no-sandbox', '--disable-dev-shm-usage'] }));
  const screenshots: { name: string; data: Buffer }[] = [];
  const consoleLines: string[] = [];
  const deadline = Date.now() + (o.timeoutMs ?? 120_000);
  let context: import('playwright-core').BrowserContext | undefined;
  const closeAll = () => (shared ? context?.close() : browser.close())?.catch(() => {});
  const abort = () => void closeAll();
  o.signal?.addEventListener('abort', abort, { once: true });
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: !shared });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') consoleLines.push(`${m.type()}: ${m.text()}`.slice(0, 400));
    });
    page.on('pageerror', (e) => consoleLines.push(`error: ${e.message}`.slice(0, 400)));
    const url = (u: string) => {
      const full = /^https?:\/\//i.test(u) ? u : new URL(u.startsWith('/') ? u : `/${u}`, o.base).toString();
      if (!o.internet && !full.startsWith(o.base) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(full)) throw new Error(`This workflow may not open sites on the internet (${full.slice(0, 80)}): allow it on the block`);
      return full;
    };
    for (const s of steps) {
      if (Date.now() > deadline) throw new Error('The browser took too long');
      if (o.signal?.aborted) throw new Error('Cancelled');
      o.onStep?.(`${s.op} ${s.arg}`.trim().slice(0, 100));
      switch (s.op) {
        case 'goto':
        case 'open': {
          const res = await page.goto(url(s.arg), { waitUntil: 'load' });
          out.push(`Opened ${page.url().replace(o.base, '/')} (HTTP ${res?.status() ?? '?'}, "${(await page.title()).slice(0, 80)}")`);
          break;
        }
        case 'click': {
          const target = await locate(page, s.arg);
          const label = ((await target.innerText().catch(() => '')) || s.arg).trim().slice(0, 80);
          if (RISKY.test(label) && !o.allowRisky) throw new Error(`Not clicking "${label}": that could pay or order something. Put a Pause before this block and approve it first.`);
          await target.click();
          await page.waitForLoadState('load').catch(() => {});
          out.push(`Clicked "${label}"`);
          break;
        }
        case 'type':
        case 'fill': {
          const m = /^(\S+)\s+([\s\S]*)$/.exec(s.arg);
          if (!m) throw new Error(`type needs a field and text: "type #email me@example.com"`);
          await (await locate(page, m[1])).fill(m[2]);
          out.push(`Typed into ${m[1]}`);
          break;
        }
        case 'press':
          await page.keyboard.press(s.arg || 'Enter');
          out.push(`Pressed ${s.arg || 'Enter'}`);
          break;
        case 'wait':
          if (/^\d+$/.test(s.arg)) await page.waitForTimeout(Math.min(30_000, Number(s.arg)));
          else await (await locate(page, s.arg)).waitFor();
          break;
        case 'screenshot':
          screenshots.push({ name: s.arg || `page-${screenshots.length + 1}`, data: await page.screenshot({ fullPage: false }) });
          out.push(`Screenshot ${s.arg || screenshots.length}`);
          break;
        case 'text': {
          // "text" = the whole page; "text #sel" = one element's text (round 5 fix 3a).
          const sel = s.arg.trim();
          const got = sel ? await page.locator(sel).first().innerText().catch(() => '(no element matches, or it has no text)') : await page.innerText('body').catch(() => '');
          out.push(`Text of ${sel || page.url().replace(o.base, '/')}:\n${got.replace(/\n{3,}/g, '\n\n').slice(0, 6000)}`);
          break;
        }
        case 'eval': {
          // Run JS in the page and return the value, so the agent can read state (round 5 fix 3a), e.g. "eval document.querySelector('#dp-display').textContent".
          if (!s.arg) throw new Error('eval needs some JavaScript, e.g. eval document.title');
          try {
            const v = await page.evaluate(`(()=>{ try { return (${s.arg}); } catch(e){ return 'eval error: '+e.message; } })()`);
            out.push(`eval → ${typeof v === 'string' ? v.slice(0, 2000) : JSON.stringify(v)?.slice(0, 2000) ?? String(v)}`);
          } catch (e) {
            out.push(`eval error: ${(e as Error).message.slice(0, 200)}`);
          }
          break;
        }
        case 'console':
          out.push(consoleLines.length ? `Console:\n${consoleLines.join('\n')}` : 'Console: no errors');
          break;
        case 'links':
          out.push(await checkLinks(page, o.base));
          break;
        case 'test':
          out.push(await testSite(page, o.base, url(s.arg || '/'), consoleLines, screenshots, o.onStep));
          break;
        default:
          throw new Error(`Unknown browser step "${s.op}" (goto, click, type, press, wait, screenshot, text, eval, console, links, test)`);
      }
    }
    return { text: out.join('\n'), screenshots };
  } finally {
    o.signal?.removeEventListener('abort', abort);
    await closeAll();
    release();
  }
}

type Page = import('playwright-core').Page;

/** A CSS selector when it looks like one (#id, .class, [attr], tag>…), else visible text (button, link, label). */
async function locate(page: Page, what: string) {
  if (/^[#.[]|^[a-z]+[#.[>:]|^(input|button|a|select|textarea)$/i.test(what)) return page.locator(what).first();
  const role = page.getByRole('button', { name: what }).or(page.getByRole('link', { name: what }));
  if (await role.count()) return role.first();
  return page.getByText(what, { exact: false }).first();
}

/** Every link on the page with whether it opens (HTTP < 400). */
async function checkLinks(page: Page, base: string): Promise<string> {
  const hrefs = [...new Set(await page.$$eval('a[href]', (as) => as.map((a) => (a as unknown as { href: string }).href)))].filter((h) => /^https?:/i.test(h)).slice(0, 60);
  const lines: string[] = [];
  for (const h of hrefs) {
    const r = await page.request.get(h, { timeout: 10_000 }).catch(() => undefined);
    lines.push(`${r && r.status() < 400 ? 'ok    ' : 'BROKEN'} ${h.replace(base, '/')}${r ? ` (${r.status()})` : ' (no answer)'}`);
  }
  return hrefs.length ? `Links:\n${lines.join('\n')}` : 'Links: none on this page';
}

/**
 * Test mode: every page of the site reachable by links (same site, at most 15), one screenshot each, every button
 * clicked once (not risky ones), console errors and broken links collected → a report.
 */
async function testSite(page: Page, base: string, start: string, consoleLines: string[], shots: { name: string; data: Buffer }[], onStep?: (n: string) => void): Promise<string> {
  const origin = new URL(start);
  const prefix = start.replace(/[^/]*$/, '');
  const queue = [start];
  const seen = new Set<string>();
  const report: string[] = [];
  const broken: string[] = [];
  while (queue.length && seen.size < 15) {
    const u = queue.shift()!.split('#')[0];
    if (seen.has(u)) continue;
    seen.add(u);
    onStep?.(`test ${u.replace(base, '/')}`);
    const before = consoleLines.length;
    const res = await page.goto(u, { waitUntil: 'load' }).catch((e: Error) => {
      broken.push(`${u.replace(base, '/')} (${e.message.slice(0, 80)})`);
      return undefined;
    });
    if (!res) continue;
    if (res.status() >= 400) {
      broken.push(`${u.replace(base, '/')} (HTTP ${res.status()})`);
      continue;
    }
    shots.push({ name: `test-${seen.size}`, data: await page.screenshot() });
    const links = await page.$$eval('a[href]', (as) => as.map((a) => (a as unknown as { href: string }).href)).catch(() => [] as string[]);
    for (const l of links) {
      const clean = l.split('#')[0];
      if (clean.startsWith(prefix) && new URL(clean).origin === origin.origin && !seen.has(clean)) queue.push(clean);
      else if (/^https?:/i.test(clean) && !clean.startsWith(prefix)) {
        /* outside links are not followed */
      }
    }
    // Every button once: does it do something without an error?
    const buttons = await page.getByRole('button').all().catch(() => []);
    const dead: string[] = [];
    for (const b of buttons.slice(0, 20)) {
      const name = ((await b.innerText().catch(() => '')) || '').trim().slice(0, 40);
      if (!name || RISKY.test(name) || !(await b.isVisible().catch(() => false))) continue;
      await fillBoxes(page, 'Test one');
      const html = await page.content();
      const errs = consoleLines.length;
      await b.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
      if (page.url().split('#')[0] !== u) {
        await page.goto(u, { waitUntil: 'load' }).catch(() => {});
      } else if ((await page.content()) === html && consoleLines.length === errs) dead.push(name);
    }
    const errors = consoleLines.slice(before);
    report.push(
      `Page ${u.replace(base, '/')}: "${(await page.title().catch(() => '')).slice(0, 60)}"${errors.length ? `\n  console: ${errors.slice(0, 5).join(' | ')}` : ''}${dead.length ? `\n  buttons that seem to do nothing: ${dead.join(', ')}` : ''}`,
    );
  }
  // Links that point at files in the site that don't exist.
  for (const u of [...seen]) {
    const r = await page.request.get(u).catch(() => undefined);
    if (r && r.status() >= 400 && !broken.some((b) => b.startsWith(u.replace(base, '/')))) broken.push(`${u.replace(base, '/')} (HTTP ${r.status()})`);
  }
  return [`Test of ${report.length} page${report.length === 1 ? '' : 's'}:`, ...report, broken.length ? `Broken links: ${broken.join(', ')}` : 'Broken links: none'].join('\n');
}

// Code that runs inside the page (page.evaluate): the browser has these, the server build has no DOM types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const document: any, getComputedStyle: any, innerWidth: number;

export interface SiteInspection {
  /** Problems found, one short line each (empty = none found). */
  problems: string[];
  /** What was tested, for the report. */
  notes: string[];
  shots: { name: string; data: Buffer }[];
}

/**
 * The chat agent's site test (test_site): opens every page of a served project like a visitor would — desktop and
 * phone width — and checks what a person would notice: console errors, files that don't load, broken images, a top
 * bar that is too tall or covers a section after its menu link is clicked, sideways scrolling on a phone, buttons
 * that do nothing, and whether a canvas game really moves and reacts to keys / mouse. No model needed; the
 * screenshots go to a vision model afterwards.
 */
export async function inspectSite(start: string, o: { signal?: AbortSignal; onStep?: (n: string) => void; maxPages?: number } = {}): Promise<SiteInspection> {
  const pw = await import('playwright-core').catch(() => {
    throw new Error('The browser is not installed in this HiveMind image');
  });
  const exe = existsSync(pw.chromium.executablePath()) ? undefined : chromiumPath();
  const browser = await pw.chromium.launch({ headless: true, ...(exe && { executablePath: exe }), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const abort = () => void browser.close().catch(() => {});
  o.signal?.addEventListener('abort', abort, { once: true });
  const problems: string[] = [];
  const notes: string[] = [];
  const shots: { name: string; data: Buffer }[] = [];
  const prefix = start.replace(/[^/]*$/, '');
  const short = (u: string) => u.replace(prefix, '') || 'index.html';
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    let pageName = '';
    page.on('console', (m) => {
      const from = m.location()?.url ?? '';
      if (/\/favicon\.ico$/.test(from)) return; // the browser asks for it by itself: no mistake of the page
      if (m.type() === 'error') problems.push(`${pageName}: console error: ${m.text().slice(0, 200)}${/Failed to load resource/.test(m.text()) && from ? ` — ${from.replace(prefix, '')}` : ''}`);
    });
    // Its own page in its own throw-away browser: a question ("Delete this?") is answered with yes.
    let dialogs = 0;
    page.on('dialog', (d) => {
      dialogs++;
      void d.accept(d.type() === 'prompt' ? 'Test one' : undefined).catch(() => {});
    });
    // R256: where it went wrong (file, line and the code there): without that a coder guessed at timers for ten rounds.
    const places = new Map<string, { url: string; line: number } | undefined>();
    page.on('pageerror', (e) => {
      const said = `${pageName}: JavaScript error: ${e.message.slice(0, 200)}`;
      const at = (e.stack ?? '').split('\n').map((l) => /(https?:\/\/[^\s()]+?):(\d+):\d+/.exec(l)).find((m) => m?.[1].startsWith(prefix));
      if (!places.has(said)) places.set(said, at ? { url: at[1], line: Number(at[2]) } : undefined);
      problems.push(said);
    });
    const scripts = new Set<string>();
    page.on('response', (r) => {
      if (r.status() < 400 && r.url().startsWith(prefix) && /\.m?js(?:\?|$)/.test(r.url())) scripts.add(r.url());
      if (r.status() >= 400 && r.url().startsWith(prefix)) problems.push(`${pageName}: ${short(r.url())} does not load (HTTP ${r.status()})`);
    });
    const queue = [start];
    const seen = new Set<string>();
    while (queue.length && seen.size < (o.maxPages ?? 6)) {
      if (o.signal?.aborted) throw new Error('Cancelled');
      const u = queue.shift()!.split('#')[0];
      if (seen.has(u)) continue;
      seen.add(u);
      pageName = short(u);
      o.onStep?.(`Testing ${pageName}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      const res = await page.goto(u, { waitUntil: 'load' }).catch(() => undefined);
      if (!res || res.status() >= 400) {
        problems.push(`${pageName}: the page does not open${res ? ` (HTTP ${res.status()})` : ''}`);
        continue;
      }
      await page.waitForTimeout(400);
      shots.push({ name: `${pageName} (desktop)`, data: await page.screenshot() });
      for (const l of await page.$$eval('a[href]', (as) => as.map((a) => (a as any).href)).catch(() => [] as string[])) {
        const clean = l.split('#')[0];
        if (clean.startsWith(prefix) && /\.html?$|\/$/.test(clean) && !seen.has(clean)) queue.push(clean);
      }
      for (const name of scriptPages(await page.content().catch(() => ''))) {
        const clean = new URL(name, u).href.split('#')[0];
        if (clean.startsWith(prefix) && !seen.has(clean) && !queue.includes(clean)) queue.push(clean);
      }
      // A white page: no text, no pictures and no canvas with anything drawn on it.
      const look = await looks(page);
      if (look.text < 3 && !look.media && !look.drawn) problems.push(`${pageName}: the page shows nothing — a blank (white) screen${look.canvases ? ': its canvas stays empty' : ''}. Look at the console errors and the script that should draw it`);
      // Broken images.
      const badImgs = await page.$$eval('img', (is) => is.filter((i) => (i as any).complete && (i as any).naturalWidth === 0).map((i) => (i as any).getAttribute('src') || '(no src)')).catch(() => [] as string[]);
      for (const b of badImgs) problems.push(`${pageName}: image ${b} does not show`);
      // A fixed / sticky top bar: how tall is it?
      const bar = await page.evaluate(() => {
        for (const el of Array.from(document.querySelectorAll('body *')) as any[]) {
          const cs = getComputedStyle(el);
          if ((cs.position === 'fixed' || cs.position === 'sticky') && el.getBoundingClientRect().top <= 1 && el.getBoundingClientRect().width > innerWidth * 0.6) return { h: Math.round(el.getBoundingClientRect().height), tag: el.tagName.toLowerCase() };
        }
        return null;
      }).catch(() => null);
      if (bar && bar.h > 800 * 0.16) problems.push(`${pageName}: the top bar (${bar.tag}, stays on screen) is ${bar.h}px tall — ${Math.round((bar.h / 800) * 100)}% of the screen; make it slimmer`);
      // Menu links to a part of the page (#fun-facts): after the jump, is the heading hidden under the top bar?
      const anchors = await page.$$eval('a[href^="#"]', (as) => as.map((a) => ({ href: a.getAttribute('href') || '', text: (a.textContent || '').trim().slice(0, 30) })).filter((a) => a.href.length > 1)).catch(() => [] as { href: string; text: string }[]);
      for (const a of anchors.slice(0, 8)) {
        const target = await page.$(a.href).catch(() => null);
        if (!target) {
          problems.push(`${pageName}: menu link "${a.text}" points to ${a.href}, but there is no element with that id`);
          continue;
        }
        await page.click(`a[href="${a.href}"]`, { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(700);
        const hidden = await page.evaluate((sel) => {
          const t = document.querySelector(sel);
          if (!t) return 0;
          const top = t.getBoundingClientRect().top;
          let cover = 0;
          for (const el of Array.from(document.querySelectorAll('body *')) as any[]) {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if ((cs.position === 'fixed' || cs.position === 'sticky') && r.top <= 1 && r.width > innerWidth * 0.6) cover = Math.max(cover, r.bottom);
          }
          return cover > top + 8 ? Math.round(cover - top) : 0;
        }, a.href).catch(() => 0);
        if (hidden) {
          problems.push(`${pageName}: after clicking "${a.text}" the top of ${a.href} is hidden ${hidden}px under the top bar (fix: scroll-margin-top on the sections, or a slimmer bar)`);
          shots.push({ name: `${pageName} after clicking ${a.text}`, data: await page.screenshot() });
        }
      }
      await page.goto(u, { waitUntil: 'load' }).catch(() => {});
      // Buttons: does each one do something?
      const dead: string[] = [];
      for (const b of (await page.getByRole('button').all().catch(() => [])).slice(0, 12)) {
        const name = ((await b.innerText().catch(() => '')) || (await b.getAttribute('aria-label').catch(() => '')) || '').trim().slice(0, 30);
        if (!name || RISKY.test(name) || !(await b.isVisible().catch(() => false))) continue;
        // R252: empty boxes are filled in first. "Add" with nothing typed rightly does nothing, and that was reported as a
        // dead button, so the coder kept repairing code that worked.
        await fillBoxes(page, 'Test one');
        const before = await snapshot(page);
        dialogs = 0;
        await b.click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(500);
        const now = page.url().split('#')[0];
        if (now !== u) {
          // The button opened another page of the site (a "Play" button to game.html): test that page too.
          if (now.startsWith(prefix) && !seen.has(now) && !queue.includes(now)) queue.push(now);
          await page.goto(u, { waitUntil: 'load' }).catch(() => {});
        } else if ((await snapshot(page)) === before && !dialogs) dead.push(name);
      }
      const list = await tryList(page, u).catch(() => undefined);
      if (list?.note) notes.push(`${pageName}: ${list.note}`);
      if (list?.problem) problems.push(`${pageName}: ${list.problem}`);
      if (dead.length) problems.push(`${pageName}: these buttons seem to do nothing: ${dead.join(', ')}`);
      // A canvas game: does it move, and does it react to the player?
      if (await page.$('canvas')) {
        await page.goto(u, { waitUntil: 'load' }).catch(() => {});
        const game = await playCanvas(page);
        notes.push(`${pageName}: game — ${game.note}`);
        if (game.problem) problems.push(`${pageName}: ${game.problem}`);
        const after = await looks(page);
        if (after.canvases && !after.drawn) problems.push(`${pageName}: the game canvas stays empty (one flat colour) even after start, keys and the mouse — nothing is drawn`);
        shots.push({ name: `${pageName} while playing`, data: await page.screenshot() });
      }
      // Phone width: sideways scrolling, and a screenshot.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(u, { waitUntil: 'load' }).catch(() => {});
      await page.waitForTimeout(300);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth).catch(() => 0);
      if (wide > 8) {
        // Which parts stick out: without that a coder guesses at paddings.
        const parts = await page.evaluate(() => {
          const out = (Array.from(document.querySelectorAll('body *')) as any[]).filter((e) => e.getBoundingClientRect().right > innerWidth + 8);
          return out.filter((e) => !out.some((x) => x !== e && e.contains(x))).slice(0, 4).map((e) => `<${e.tagName.toLowerCase()}${e.id ? ` id="${e.id}"` : ''}${typeof e.className === 'string' && e.className ? ` class="${e.className}"` : ''}> is ${Math.round(e.getBoundingClientRect().width)}px wide`);
        }).catch(() => [] as string[]);
        problems.push(`${pageName}: on a phone (390px) the page is ${wide}px too wide (it scrolls sideways)${parts.length ? `. What sticks out: ${parts.join(', ')}. Usual fix: "* { box-sizing: border-box }", min-width: 0 on inputs in a flex row, and flex-wrap: wrap on that row` : ''}`);
      }
      shots.push({ name: `${pageName} (phone)`, data: await page.screenshot() });
    }
    notes.unshift(`Tested ${seen.size} page${seen.size === 1 ? '' : 's'} (${[...seen].map(short).join(', ')}) at desktop and phone width`);
    const told: string[] = [];
    for (const p of [...new Set(problems)].slice(0, 25)) {
      const where = places.has(p) ? await errorPlace(places.get(p), [...scripts]).catch(() => '') : '';
      told.push(`${p}${where ? ` — ${where.replaceAll(prefix, '')}` : ''}`);
    }
    return { problems: told, notes, shots: shots.slice(0, 8) };
  } finally {
    o.signal?.removeEventListener('abort', abort);
    await browser.close().catch(() => {});
  }
}

/** The line of code an error came from; for a script that does not even start, the line it cannot be read at. */
async function errorPlace(at: { url: string; line: number } | undefined, scripts: string[]): Promise<string> {
  const lines = async (u: string) => (await (await fetch(u, { signal: AbortSignal.timeout(3000) })).text()).split('\n');
  const show = (u: string, all: string[], n: number) => {
    const code = (all[n - 1] ?? '').trim().slice(0, 160);
    const el = /getElementById\(\s*['"`]([^'"`]+)|querySelector\(\s*['"`]([^'"`]+)/.exec(code);
    return `at ${u} line ${n}: \`${code}\`${el ? ` (is there an element "${el[1] ?? el[2]}" on the page at that moment? Setting textContent or innerHTML on a parent removes what is inside it)` : ''}`;
  };
  if (at) return show(at.url, await lines(at.url), at.line);
  const { Script } = await import('node:vm');
  for (const u of scripts) {
    const all = await lines(u);
    try {
      new Script(all.join('\n'), { filename: 'x.js' });
    } catch (e) {
      const n = Number(/^x\.js:(\d+)/.exec((e as Error).stack ?? '')?.[1]);
      if (n) return show(u, all, n);
    }
  }
  return '';
}

/** Page names a script or an onclick opens ("game.html" in location.href = 'game.html'). */
export function scriptPages(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/(?:location(?:\.href)?\s*=|location\.(?:assign|replace)\(|window\.open\()\s*['"`]([\w./-]+\.html?)['"`]/g)) if (!/^\w+:/.test(m[1])) out.add(m[1]);
  return [...out];
}

/** What a visitor sees: visible text, pictures, and canvases with something drawn (one flat colour = nothing). */
async function looks(page: Page): Promise<{ text: number; media: number; canvases: number; drawn: number }> {
  return page
    .evaluate(() => {
      const visible = (el: any) => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 20;
      };
      const text = ((document.body && document.body.innerText) || '').trim().length;
      const media = (Array.from(document.querySelectorAll('img, video, svg')) as any[]).filter((el) => visible(el) && (el.tagName !== 'IMG' || el.naturalWidth > 0)).length;
      const canvases = (Array.from(document.querySelectorAll('canvas')) as any[]).filter((c) => c.width > 0 && c.height > 0 && visible(c));
      let drawn = 0;
      for (const cv of canvases) {
        try {
          // A WebGL canvas has no 2d context: it can't be read here, so it counts as drawn.
          const ctx = cv.getContext('2d');
          if (!ctx) {
            drawn++;
            continue;
          }
          const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
          const step = Math.max(1, Math.floor(d.length / 4 / 5000)) * 4;
          for (let i = step; i < d.length; i += step)
            if (Math.abs(d[i] - d[0]) > 8 || Math.abs(d[i + 1] - d[1]) > 8 || Math.abs(d[i + 2] - d[2]) > 8 || Math.abs(d[i + 3] - d[3]) > 8) {
              drawn++;
              break;
            }
        } catch {
          drawn++; // tainted by a picture from elsewhere: something was drawn
        }
      }
      return { text, media, canvases: canvases.length, drawn };
    })
    .catch(() => ({ text: 1000, media: 0, canvases: 0, drawn: 0 }));
}

/** The visible state of a page: its HTML plus a small fingerprint of every canvas (a game draws, the HTML stays). */
/** Fills the empty boxes a visitor would fill: words with `word`, numbers with 5, dates with a date. */
async function fillBoxes(page: Page, word: string, again = false): Promise<number> {
  let n = 0;
  for (const f of (await page.locator('input:visible, textarea:visible').all().catch(() => [])).slice(0, 12)) {
    const type = ((await f.getAttribute('type').catch(() => '')) || 'text').toLowerCase();
    if (!/^(?:text|search|number|email|url|tel|date|password|text ?area)$/.test(type) || (!again && (await f.inputValue().catch(() => 'x')))) continue;
    const v = type === 'number' ? '5' : type === 'email' ? 'test@example.com' : type === 'url' ? 'https://example.com' : type === 'tel' ? '0123456789' : type === 'date' ? '2030-01-15' : word;
    if (await f.fill(v, { timeout: 1000 }).then(() => true, () => false)) n++;
  }
  return n;
}

const ADD = /\b(?:add|save|create|new|insert|toevoegen|voeg|opslaan|maak|nieuw)\b|^\+$/i;

/** R252: a list the visitor fills himself: is an entry still there after a reload, and does its delete button take away the
 *  right one? Undefined when the page has no such list. */
async function tryList(page: Page, url: string): Promise<{ note?: string; problem?: string } | undefined> {
  const has = (t: string) => page.evaluate((x) => ((document.body as any).innerText || '').toLowerCase().includes(x), t.toLowerCase());
  let lost = false;
  const add = async (word: string) => {
    if (!(await fillBoxes(page, word, true))) return false;
    for (const b of (await page.getByRole('button').all()).slice(0, 12)) {
      if (!ADD.test(((await b.innerText().catch(() => '')) || '').trim()) || !(await b.isVisible().catch(() => false))) continue;
      const [rows, before] = [() => page.evaluate(() => document.querySelectorAll('li, tr, [class*="item"], [class*="entry"], [class*="card"]').length), await snapshot(page)];
      const had = await rows();
      await b.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(250);
      if (await has(word)) return true;
      if ((await rows()) > had && (await snapshot(page)) !== before) lost = true;
    }
    return false;
  };
  await page.goto(url, { waitUntil: 'load' });
  // What the button round before this left behind goes first.
  await page.evaluate(() => (globalThis as any).localStorage.clear()).catch(() => {});
  await page.goto(url, { waitUntil: 'load' });
  if (!(await add('Entry Alpha'))) return lost ? { problem: 'the text typed in the name box does not show up in the entry that is added (is the box emptied before it is read?)' } : undefined;
  if (!(await add('Entry Beta')) || !(await has('Entry Alpha'))) return undefined;
  // Two entries of 5: a total that glues text gives 55 or 055; NaN and undefined are never right.
  const total = await page.evaluate(() => (((document.body as any).innerText || '') as string).split('\n').map((l) => l.trim()).filter((l) => /total|totaal|saldo|balance|\bsum\b/i.test(l) && l.length < 120));
  const wrong = total.find((l) => /NaN|undefined|(?<![\d.,])0?55+(?![\d])/.test(l));
  if (wrong) return { problem: `after two entries of 5 each the page shows "${wrong}": the amounts are glued together as text instead of added up as numbers (use Number() on what comes out of an input)` };
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const kept = (await has('Entry Alpha')) && (await has('Entry Beta'));
  if (!kept && (!(await add('Entry Alpha')) || !(await add('Entry Beta')))) return { note: 'entries typed in are gone after a reload' };
  const saved = kept ? 'two entries typed in were still there after a reload' : 'entries typed in are GONE after a reload (a mistake when the list must be kept)';
  const pressed = await page.evaluate(() => {
    const row = (Array.from(document.querySelectorAll('body *')) as any[]).filter((e) => (e.textContent || '').includes('Entry Alpha') && !/^(?:SCRIPT|STYLE)$/.test(e.tagName) && !(e.textContent || '').includes('Entry Beta') && e.querySelector('button')).pop();
    const b = row && (Array.from(row.querySelectorAll('button')) as any[]).filter((x) => /\bdel|remove|verwijder|\bwis\b|trash|🗑|❌/iu.test(`${x.textContent} ${x.className} ${x.getAttribute('aria-label') || ''}`) || /^\s*[x×✕✖]\s*$/i.test(x.textContent || '')).pop();
    if (b) b.click();
    return Boolean(b);
  });
  if (!pressed) return { note: saved };
  await page.waitForTimeout(400);
  const [a, b] = [await has('Entry Alpha'), await has('Entry Beta')];
  if (!a && b) return { note: `${saved}; its delete button took away the right entry` };
  return { note: saved, problem: a && !b ? 'the delete button of one entry takes away ANOTHER entry' : a ? 'the delete button of an entry does not take it away' : 'the delete button of one entry takes away more than that entry' };
}

async function snapshot(page: Page): Promise<string> {
  return page
    .evaluate(() => {
      const c = Array.from(document.querySelectorAll('canvas')).map((cv) => {
        try {
          const d = (cv as any).toDataURL('image/png');
          let h = 0;
          for (let i = 0; i < d.length; i += 7) h = (h * 31 + d.charCodeAt(i)) | 0;
          return h;
        } catch {
          return 0;
        }
      });
      return document.body.innerHTML.length + ':' + document.body.innerText + ':' + c.join(',');
    })
    .catch(() => '');
}

/** Plays a canvas game for a few seconds: start buttons, arrow keys, space, the mouse. Did it move, did the score change? */
async function playCanvas(page: Page): Promise<{ note: string; problem?: string }> {
  const score = () => page.evaluate(() => (document.body.innerText.match(/(score|punten|points)\s*[:=]?\s*\d+/i) || [''])[0]).catch(() => '');
  const s0 = await score();
  const a = await snapshot(page);
  await page.waitForTimeout(1200);
  const idleMoves = (await snapshot(page)) !== a;
  const start = page.getByRole('button', { name: /start|play|begin|speel|go\b/i }).first();
  const started = (await start.count().catch(() => 0)) > 0 && (await start.isVisible().catch(() => false));
  if (started) await start.click({ timeout: 2000 }).catch(() => {});
  const canvas = page.locator('canvas').first();
  await canvas.click({ timeout: 2000 }).catch(() => {});
  const b = await snapshot(page);
  const box = await canvas.boundingBox().catch(() => null);
  for (let i = 0; i < 6; i++) {
    for (const k of ['ArrowLeft', 'ArrowRight']) {
      await page.keyboard.down(k);
      await page.waitForTimeout(220);
      await page.keyboard.up(k);
    }
    await page.keyboard.press('Space');
    if (box) await page.mouse.move(box.x + (box.width * ((i % 3) + 1)) / 4, box.y + box.height * 0.8);
  }
  await page.waitForTimeout(800);
  const playing = (await snapshot(page)) !== b;
  const s1 = await score();
  const note = `${started ? 'clicked its start button, ' : ''}moves by itself: ${idleMoves ? 'yes' : 'no'}; reacts to keys/mouse: ${playing ? 'yes' : 'no'}${s0 || s1 ? `; score "${s0 || '?'}" → "${s1 || '?'}"` : ''}`;
  if (!idleMoves && !playing) return { note, problem: 'the game does not move or react at all (nothing changes on the canvas after start, arrow keys, space and the mouse)' };
  return { note };
}
