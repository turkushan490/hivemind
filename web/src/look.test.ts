import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { lookOf, motionOf } from './look';
import { BATCH_MAX, SWAP_MS, pickEntering } from './components/enterOnce';
import { countAt } from './components/Motion';

/** R198: the New look, with Classic as the way back, and Motion full / calm / off. */
const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('R198 look and motion choice', () => {
  it('New is the default look; only "classic" picks the old one', () => {
    expect(lookOf(undefined)).toBe('new');
    expect(lookOf('nonsense')).toBe('new');
    expect(lookOf('classic')).toBe('classic');
  });
  it('Motion starts Full, or Off when the system asks for less motion; a stored choice wins', () => {
    expect(motionOf(undefined, false)).toBe('full');
    expect(motionOf(undefined, true)).toBe('off');
    expect(motionOf('calm', true)).toBe('calm');
    expect(motionOf('full', true)).toBe('full');
    expect(motionOf('weird', false)).toBe('full');
  });

  /** Runs the little script in index.html (before the first paint) with this storage and system setting. */
  const firstPaint = (stored: Record<string, string>, less: boolean) => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only', url: 'http://localhost/' });
    for (const [k, v] of Object.entries(stored)) dom.window.localStorage.setItem(k, v);
    (dom.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = () => ({ matches: less });
    dom.window.eval(script);
    const d = dom.window.document.documentElement;
    return [d.getAttribute('data-look'), d.getAttribute('data-motion')];
  };
  it('index.html puts the same choice on <html> before the first paint', () => {
    expect(firstPaint({}, false)).toEqual(['new', 'full']);
    expect(firstPaint({}, true)).toEqual(['new', 'off']);
    expect(firstPaint({ 'hm.look': '"classic"', 'hm.motion': '"calm"' }, true)).toEqual(['classic', 'calm']);
    expect(firstPaint({ 'hm.look': 'not json' }, false)).toEqual(['new', 'full']);
  });
});

describe('R198 Classic stays exactly as it was', () => {
  const marker = css.lastIndexOf('/*', css.indexOf('R198: the New look'));
  const added = css.slice(marker);
  // Selectors of the added part (inside @layer / @media too), without the keyframes' steps.
  const selectors = [...added.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(^|[}{;])\s*([^{};@]+?)\s*\{/g)]
    .map((m) => m[2].trim())
    .filter((s) => s && !/^(from|to|\d+%)(\s*,\s*(from|to|\d+%))*$/.test(s));
  /** Base rules that change nothing on their own (they only hide New-only parts, or size a count-up the same way). */
  const NEUTRAL = /^\.(hm-tabmark|hm-skel-lines|hm-new-only|hm-orb|hm-count|hm-count > \*|hm-count-room|hm-working|hm-scrolldown-dock)$/;
  it('the old styles come first and are untouched by the new block', () => {
    expect(marker).toBeGreaterThan(0);
    expect(css.slice(0, marker)).toContain('.card {');
  });
  it('every new rule hangs under html[data-look="new"] (or is Motion Off, or only hides a New-only part)', () => {
    expect(selectors.length).toBeGreaterThan(40);
    const loose = selectors.flatMap((s) => s.split(/,(?![^(]*\))/).map((x) => x.trim())).filter((s) => !s.startsWith("html[data-look='new']") && !s.startsWith("html[data-motion='off']") && !NEUTRAL.test(s));
    expect(loose).toEqual([]);
  });
  it('New-only parts are hidden in Classic', () => {
    for (const c of ['.hm-skel-lines', '.hm-new-only', '.hm-orb', '.hm-tabmark', '.hm-scrolldown-dock']) expect(added).toMatch(new RegExp(`\\${c}[^{]*\\{\\s*display: none;`));
  });
  it('animations only move transform and opacity (no layout work)', () => {
    const frames = [...added.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)].map((m) => m[1]);
    expect(frames.length).toBeGreaterThan(10);
    for (const f of frames) for (const prop of f.matchAll(/([a-z-]+)\s*:/g)) expect(['transform', 'opacity']).toContain(prop[1]);
  });
  it('Motion Off stops every animation and transition', () => {
    expect(added).toMatch(/html\[data-motion='off'\] \*,[\s\S]*?animation-iteration-count: 1 !important;[\s\S]*?transition-duration: 0ms !important;/);
  });
});

/** WCAG contrast of two #rrggbb colours. */
const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe('R198 text stays readable on the new surfaces', () => {
  const token = (name: string) => css.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))![1];
  const surfaces = ['hm-s0', 'hm-s1', 'hm-s2', 'hm-s3'].map(token);
  it('answer text, body text and muted text have at least 4.5:1 on every surface', () => {
    // .hm-md body text, slate-200 (most of the app), slate-400 (hints), indigo-300 (links/accents).
    for (const text of ['#d1d9e0', '#e2e8f0', '#94a3b8', '#a5b4fc']) for (const bg of surfaces) expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5);
  });
  it('your own message bubble keeps its text readable', () => {
    const bubble = css.match(/\.hm-user-bubble \{[\s\S]*?background-color: (#[0-9a-f]{6});/)![1];
    expect(contrast('#f1f5f9', bubble)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('R198 a chat message moves once', () => {
  it('one or two new messages slide in; a whole chat being opened does not move', () => {
    expect(pickEntering([{ kind: 'user' }], 10_000, {})).toEqual([true]);
    expect(pickEntering([{ kind: 'user' }, { kind: 'turn' }], 10_000, {})).toEqual([true, true]);
    expect(pickEntering(Array.from({ length: BATCH_MAX + 1 }, () => ({ kind: 'turn' as const })), 10_000, {})).toEqual([false, false, false]);
  });
  it('the saved answer that replaces the live one does not move again', () => {
    expect(pickEntering([{ kind: 'turn' }], 10_000, { turn: 10_000 - 50 })).toEqual([false]);
    expect(pickEntering([{ kind: 'turn' }], 10_000, { turn: 10_000 - SWAP_MS - 1 })).toEqual([true]);
    expect(pickEntering([{ kind: 'user' }], 10_000, { turn: 10_000 - 50 })).toEqual([true]);
  });
});

describe('R198 count-up', () => {
  it('starts at the old number, ends exactly at the new one, never overshoots', () => {
    expect(countAt(0, 100, 0)).toBe(0);
    expect(countAt(0, 100, 1)).toBe(100);
    expect(countAt(0, 100, 2)).toBe(100);
    const mid = countAt(0, 100, 0.5);
    expect(mid).toBeGreaterThan(50);
    expect(mid).toBeLessThan(100);
  });
});
