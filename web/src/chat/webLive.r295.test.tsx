// R295: the website the AI is on, live in the chat: the dot where it clicks, the user's turn, what is sent and what never
// is; where the reference pictures come from; the film of a model made from a picture.
import type { ChatEvent } from '@hivemind/shared';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const page = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true }).window;
Object.assign(globalThis, { window: page, document: page.document, localStorage: page.localStorage, HTMLElement: page.HTMLElement, HTMLImageElement: page.HTMLImageElement, Node: page.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { WebLive, webOf } = await import('./WebLive');
const { ReferencesCard, siteOf } = await import('./ReferencesCard');
const { TurnView } = await import('./TurnView');
const { FADE_S, FILM_S, meshAt, meshWords, PICTURE_S } = await import('./meshFilm');

const LOOK = {
  pages: [{ n: 1, host: 'monsters.test', title: 'Monsters' }],
  page: 1, url: 'https://monsters.test/', canTake: true, no: 5, frame: 'AAAA',
  steps: [{ at: 1, page: 1, host: 'monsters.test', text: 'opened Monsters' }, { at: 2, page: 1, host: 'monsters.test', text: 'clicks "Download"', x: 0.25, y: 0.5 }],
};
let sent: { url: string; body?: Record<string, unknown> }[] = [];
let look: Record<string, unknown> | undefined;
function serve() {
  sent = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const ok = !!look;
    return new Response(JSON.stringify(String(url).includes('/web?') ? (look ?? { error: 'closed' }) : { ok: true }), { status: ok ? 200 : 404, headers: { 'content-type': 'application/json' } });
  });
}
const gone: (() => void)[] = [];
afterEach(() => {
  gone.splice(0).forEach((f) => f());
  vi.unstubAllGlobals();
});
async function show(el: React.ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  gone.push(() => act(() => root.unmount()));
  await act(async () => root.render(el));
  await wait();
  return host;
}
const wait = (ms = 30) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const button = (h: HTMLElement, text: RegExp) => [...h.querySelectorAll('button')].find((b) => text.test(b.textContent ?? '') || text.test(b.getAttribute('aria-label') ?? ''))!;
const click = (el: Element, o: MouseEventInit = {}) => act(async () => void el.dispatchEvent(new page.MouseEvent('click', { bubbles: true, ...o })));
const web = (yours = false): ChatEvent => ({ type: 'web', chat: 'c1', ...(yours && { yours: true as const }) }) as ChatEvent;
const typed = async (f: HTMLInputElement, value: string, inputType?: string) => {
  Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value')!.set!.call(f, value);
  await act(async () => void f.dispatchEvent(inputType ? new page.InputEvent('input', { bubbles: true, inputType }) : new page.Event('input', { bubbles: true })));
  await wait();
};
const input = () => sent.filter((s) => s.url.endsWith('/web/input')).flatMap((s) => s.body!.events as Record<string, unknown>[]);

describe('when it shows', () => {
  it('while the answer runs; after it only the newest answer whose page is the user\'s', () => {
    expect(webOf([web()], true, true)).toBeTruthy();
    expect(webOf([web()], false, true)).toBeUndefined();
    expect(webOf([web(true), web()], false, true)?.yours).toBe(true);
    expect(webOf([web(true)], false, false)).toBeUndefined();
    expect(webOf([], true, true)).toBeUndefined();
  });
  it('sits in the answer itself', async () => {
    look = LOOK;
    serve();
    const h = await show(<TurnView own live newest events={[web()]} />);
    expect(h.querySelector('[data-testid="web-live"]')).toBeTruthy();
  });
});

describe('looking on', () => {
  it('shows the page, the dot where it clicks and the step; a click here goes nowhere until taken over', async () => {
    look = LOOK;
    serve();
    const h = await show(<WebLive events={[web()]} live newest />);
    expect(h.textContent).toContain('LIVE');
    expect(h.querySelector('[data-testid="web-step"]')!.textContent).toContain('clicks "Download"');
    const dot = h.querySelector<HTMLElement>('[data-testid="web-dot"]')!;
    expect([dot.style.left, dot.style.top]).toEqual(['25%', '50%']);
    await click(h.querySelector('img')!);
    expect(input()).toEqual([]);
    await click(button(h, /Take over/));
    expect(sent.find((s) => s.url.endsWith('/web/control'))!.body).toEqual({ on: true });
  });
  it('says so when the browser is closed', async () => {
    look = undefined;
    serve();
    const h = await show(<WebLive events={[web()]} live newest />);
    expect(h.textContent).toContain('Opening the website');
    expect(h.querySelector('img')).toBeNull();
  });
});

describe('the user has the page', () => {
  it('YOUR TURN, no dot; clicks, typing and keys go to the page', async () => {
    look = { ...LOOK, owner: { asked: true, why: 'Please log in.' } };
    serve();
    const h = await show(<WebLive events={[web(true)]} live={false} newest />);
    expect(h.textContent).toContain('YOUR TURN');
    expect(h.textContent).toContain('Please log in.');
    expect(h.querySelector('[data-testid="web-dot"]')).toBeNull();
    const img = h.querySelector('img')!;
    img.getBoundingClientRect = () => ({ left: 10, top: 20, width: 640, height: 400 }) as DOMRect;
    await click(img, { clientX: 170, clientY: 120 });
    const f = h.querySelector<HTMLInputElement>('input[aria-label="Type in the website"]')!;
    expect(document.activeElement).toBe(f);
    expect(f.type).toBe('password');
    await typed(f, '\u200bh', 'insertText');
    await typed(f, '', 'deleteContentBackward');
    await act(async () => void f.dispatchEvent(new page.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await click(button(h, /Scroll the website down/));
    await wait();
    expect(input()).toEqual([{ k: 'click', x: 0.25, y: 0.25 }, { k: 'text', text: 'h' }, { k: 'key', key: 'Backspace' }, { k: 'key', key: 'Enter' }, { k: 'wheel', x: 0.5, y: 0.5, dy: 500 }]);
    expect(JSON.stringify(localStorage)).not.toContain('"h"');
  });
  it('a password manager that fills the field in sends nothing', async () => {
    look = { ...LOOK, owner: { asked: true } };
    serve();
    const h = await show(<WebLive events={[web(true)]} live={false} newest />);
    const f = h.querySelector<HTMLInputElement>('input[aria-label="Type in the website"]')!;
    await typed(f, 'made-up-password');
    await typed(f, 'made-up-password', 'insertReplacementText');
    expect(input()).toEqual([]);
    expect(f.value).not.toContain('made-up');
  });
  it('every button is big enough for a thumb', async () => {
    look = { ...LOOK, owner: { asked: false }, pages: [...LOOK.pages, { n: 2, host: 'trolls.test', title: '' }] };
    serve();
    const h = await show(<WebLive events={[web()]} live newest />);
    for (const b of h.querySelectorAll('button, input')) expect(b.className, b.outerHTML.slice(0, 80)).toContain('min-h-11');
  });
});

describe('where the reference pictures come from', () => {
  it('the site as a link under each picture; only a real web address becomes one', async () => {
    const h = await show(<ReferencesCard set={{ subject: 'horned monster', paths: ['a.png', 'b.png', 'c.png'], from: ['https://www.monsters.test/grumbor?x=1', 'javascript:alert(1)', ''] }} onSay={() => {}} onOpen={() => {}} />);
    const links = [...h.querySelectorAll('a')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href'), a.target, a.rel])).toEqual([['monsters.test', 'https://www.monsters.test/grumbor?x=1', '_blank', 'noreferrer noopener']]);
    expect(h.querySelectorAll('button[aria-label^="Open reference"]')).toHaveLength(3);
    expect(siteOf('file:///etc/x')).toBeUndefined();
    expect(siteOf(undefined)).toBeUndefined();
  });
});

describe('the film of a model made from a picture', () => {
  it('two seconds of the picture, then one full round', () => {
    expect(meshAt(0)).toMatchObject({ picture: 1 });
    expect(meshAt(PICTURE_S - 0.01).picture).toBe(1);
    expect(meshAt(PICTURE_S + FADE_S).picture).toBe(0);
    expect(meshAt(FILM_S).angle - meshAt(PICTURE_S).angle).toBeCloseTo(360);
    expect(meshAt(FILM_S + 5)).toEqual(meshAt(FILM_S));
    expect(meshWords('reference picture 7 of horned monster', 'Grumbor', 1)).toBe('Made from reference picture 7 of horned monster');
    expect(meshWords(undefined, 'Grumbor', 5)).toBe('Grumbor');
  });
});
