import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserAvailable, parseSteps, RISKY, runBrowser } from '../src/services/browser.js';

const PAGES: Record<string, string> = {
  '/index.html': `<html><head><title>Home</title></head><body><h1>Clicker</h1>
    <a href="/about.html">About</a> <a href="/missing.html">Gone</a>
    <button id="add" onclick="document.getElementById('n').textContent='1'">Add</button>
    <button>Nothing</button>
    <button onclick="document.body.dataset.ordered='yes'">Place order</button>
    <span id="n">0</span><input id="name">
    <script>window.boom()</script></body></html>`,
  '/about.html': '<html><head><title>About</title></head><body>About us <a href="/index.html">Home</a></body></html>',
};

let server: Server;
let base = '';
let ok = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    const page = PAGES[req.url ?? ''];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
    res.end(page ?? 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  ok = await browserAvailable();
});
afterAll(() => server.close());

describe('Browser block (H19)', () => {
  it('reads steps from a numbered list and knows the risky buttons', () => {
    expect(parseSteps('1. goto /index.html\n2) click Add\n# a note\n- type #name Jarvis')).toEqual([
      { op: 'goto', arg: '/index.html' },
      { op: 'click', arg: 'Add' },
      { op: 'type', arg: '#name Jarvis' },
    ]);
    // H26: a line that is not a step ("(+44 −93)" from Write files) is skipped, never a crash.
    expect(parseSteps('(+44 −93)\ngoto /index.html')).toEqual([{ op: 'goto', arg: '/index.html' }]);
    expect(RISKY.test('Place order')).toBe(true);
    expect(RISKY.test('Add to list')).toBe(false);
  });

  it('opens, clicks, types, reads the text, the console and the links, and takes a screenshot', async (t) => {
    if (!ok) return t.skip();
    const r = await runBrowser(parseSteps('goto /index.html\nclick Add\ntype #name Jarvis\ntext\nconsole\nlinks\nscreenshot home'), { base });
    expect(r.text).toContain('Opened /index.html (HTTP 200, "Home")');
    expect(r.text).toContain('Clicked "Add"');
    expect(r.text).toMatch(/Text of[\s\S]*Clicker/);
    expect(r.text).toMatch(/Console:[\s\S]*boom/);
    expect(r.text).toMatch(/ok\s+\/about\.html/);
    expect(r.text).toMatch(/BROKEN \/missing\.html \(404\)/);
    expect(r.screenshots).toHaveLength(1);
    expect(r.screenshots[0].data.length).toBeGreaterThan(1000);
  }, 60_000);

  it('refuses "Place order" without an approved Pause, and the internet unless allowed', async (t) => {
    if (!ok) return t.skip();
    await expect(runBrowser(parseSteps('goto /index.html\nclick Place order'), { base })).rejects.toThrow(/Pause/);
    await expect(runBrowser(parseSteps('goto https://example.com/'), { base })).rejects.toThrow(/internet/);
    const r = await runBrowser(parseSteps('goto /index.html\nclick Place order'), { base, allowRisky: true });
    expect(r.text).toContain('Clicked "Place order"');
  }, 60_000);

  it('test mode visits every page and reports console errors, dead buttons and broken links', async (t) => {
    if (!ok) return t.skip();
    const r = await runBrowser([{ op: 'test', arg: '/index.html' }], { base });
    expect(r.text).toContain('Test of 2 pages');
    expect(r.text).toMatch(/console: .*boom/);
    expect(r.text).toMatch(/buttons that seem to do nothing: .*Nothing/);
    expect(r.text).toMatch(/Broken links: .*missing\.html/);
    expect(r.screenshots.length).toBe(2);
  }, 90_000);
});

describe('test_site inspection', () => {
  it('finds a tall top bar that hides a section, a dead button, a missing image and a frozen game; a moving game passes', async () => {
    if (!ok) return;
    const { inspectSite } = await import('../src/services/browser.js');
    PAGES['/site/index.html'] = `<html><body style="margin:0"><header style="position:sticky;top:0;height:220px;background:#0aa"><nav><a href="#facts">Fun Facts</a></nav></header>
      <div style="height:1500px"></div><section id="facts"><h2>Facts</h2></section><div style="height:1500px"></div>
      <img src="/site/nope.png"><button>Dead</button><a href="/site/game.html">Game</a></body></html>`;
    PAGES['/site/game.html'] = `<html><body><canvas width="200" height="100"></canvas><button>Start</button></body></html>`;
    PAGES['/site2/index.html'] = `<html><body><p>Score: <span id="s">0</span></p><canvas width="200" height="100"></canvas><script>
      const c=document.querySelector('canvas').getContext('2d');let x=0,s=0;
      addEventListener('keydown',e=>{if(e.key==='ArrowRight'){x+=10;s++;document.getElementById('s').textContent=s}});
      (function f(){c.clearRect(0,0,200,100);c.fillRect((x+=1)%200,40,20,20);requestAnimationFrame(f)})();</script></body></html>`;
    const r = await inspectSite(`${base}site/index.html`);
    const all = r.problems.join('\n');
    expect(all).toMatch(/top bar .* 220px tall/);
    expect(all).toMatch(/after clicking "Fun Facts" the top of #facts is hidden/);
    expect(all).toMatch(/nope\.png/);
    expect(all).toMatch(/buttons seem to do nothing: Dead/);
    expect(all).toMatch(/game\.html: the game does not move or react/);
    expect(r.shots.length).toBeGreaterThan(2);
    const g = await inspectSite(`${base}site2/index.html`);
    expect(g.problems.filter((p) => /game/.test(p))).toEqual([]);
    expect(g.notes.join('\n')).toMatch(/reacts to keys\/mouse: yes/);
  }, 90_000);

  it('a game opened by a Play button (no link) is tested too, and a white page with a broken script is never a pass', async () => {
    if (!ok) return;
    const { inspectSite } = await import('../src/services/browser.js');
    PAGES['/snack/index.html'] = `<html><body><h1>Snack catcher</h1><button onclick="location.href='game.html'">Play</button></body></html>`;
    // The real failure: a colour built from an undefined variable ("undefinedaa") throws in addColorStop and nothing draws.
    PAGES['/snack/game.html'] = `<html><body style="margin:0"><canvas id="c" width="400" height="300"></canvas><script>
      const ctx=document.getElementById('c').getContext('2d');const pal={};
      function frame(){const g=ctx.createLinearGradient(0,0,0,300);g.addColorStop(0,pal.sky+'aa');ctx.fillStyle=g;ctx.fillRect(0,0,400,300);requestAnimationFrame(frame)}
      frame();</script></body></html>`;
    const r = await inspectSite(`${base}snack/index.html`);
    const all = r.problems.join('\n');
    expect(r.notes[0]).toMatch(/game\.html/);
    expect(all).toMatch(/game\.html: .*(JavaScript error|console error)/);
    expect(all).toMatch(/game\.html: the page shows nothing — a blank \(white\) screen/);
  }, 90_000);

  it('fills the boxes before it calls a button dead, and tries a list: kept after a reload, the right entry deleted', async () => {
    if (!ok) return;
    const { inspectSite } = await import('../src/services/browser.js');
    const app = (key: string, off: number) => `<html><body><form id="f"><input id="n"><input id="p" type="number"><button>Add</button></form><ul id="l"></ul><script>
      let items=JSON.parse(localStorage.getItem('${key}')||'[]');const l=document.getElementById('l');
      function save(){localStorage.setItem('list',JSON.stringify(items))}
      function render(){l.innerHTML='';items.forEach((it,i)=>{const li=document.createElement('li');li.textContent=it.name+' '+it.price+' ';const b=document.createElement('button');b.textContent='Remove';b.onclick=()=>{items.splice(i+${off},1);save();render()};li.append(b);l.append(li)})}
      document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();const n=document.getElementById('n'),p=document.getElementById('p');if(!n.value)return;items.push({name:n.value,price:p.value});n.value='';save();render()});render();</script></body></html>`;
    PAGES['/good/index.html'] = app('list', 0);
    PAGES['/bad/index.html'] = app('lost', 1);
    PAGES['/err/index.html'] = `<html><body><p>Hello there</p><script>\nconst a = 1;\ndocument.getElementById('bar').style.width = '5px';</script></body></html>`;
    expect((await inspectSite(`${base}err/index.html`)).problems.join('\n')).toMatch(/at index\.html line 3: `document\.getElementById\('bar'\)\.style.*element "bar"/);
    PAGES['/glue/index.html'] = app('list', 0).replace('render()});render();', "render();document.getElementById('t').textContent='Total: '+Number(items.reduce((s,i)=>s+i.price,0)).toFixed(2)});render();").replace('<ul', '<p id="t"></p><ul');
    PAGES['/empty/index.html'] = app('list', 0).replace('if(!n.value)return;', "n.value='';");
    const [glue, empty] = await Promise.all([inspectSite(`${base}glue/index.html`), inspectSite(`${base}empty/index.html`)]);
    expect(glue.problems.join('\n')).toMatch(/"Total: 55\.00": the amounts are glued/);
    expect(empty.problems.join('\n')).toMatch(/does not show up in the entry/);
    const [good, bad] = await Promise.all([inspectSite(`${base}good/index.html`), inspectSite(`${base}bad/index.html`)]);
    expect(good.problems).toEqual([]);
    expect(good.notes.join('\n')).toMatch(/still there after a reload; its delete button took away the right entry/);
    expect(bad.notes.join('\n')).toMatch(/GONE after a reload/);
    expect(bad.problems.join('\n')).toMatch(/takes away ANOTHER entry/);
  }, 90_000);
});

describe('scriptPages', () => {
  it('finds the pages a script opens', async () => {
    const { scriptPages } = await import('../src/services/browser.js');
    expect(scriptPages(`<button onclick="location.href='game.html'">Play</button><script>window.open("help.html");location = 'https://x.y/a.html'</script>`)).toEqual(['game.html', 'help.html']);
  });
});
