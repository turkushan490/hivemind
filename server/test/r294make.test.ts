// R294 block C: edit_picture, make_presentation, fill_form, draw_diagram: each really runs, and says what is wrong.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MakeOpts } from '../src/agent/makeTools.js';
import { testApp } from './helpers.js';

// Windows has "python", the image "python3".
if (process.platform === 'win32') process.env.PYTHON_BIN ??= 'python';
const PY = process.env.PYTHON_BIN || 'python3';
const py = (code: string, input = '') => spawnSync(PY, ['-c', code], { input, maxBuffer: 1e8 });
const pil = py('import PIL').status === 0;
const cv = py('import cv2,PIL').status === 0;
const sig = () => new AbortController().signal;

let make: typeof import('../src/agent/makeTools.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let files: typeof import('../src/services/files.js');
let user: MakeOpts['user'];
beforeAll(async () => {
  const { db } = await testApp('r294make', [['m1', 'user']]);
  [make, store, folder, files] = await Promise.all([import('../src/agent/makeTools.js'), import('../src/services/chatStore.js'), import('../src/services/chatFolder.js'), import('../src/services/files.js')]);
  user = db.prepare("SELECT * FROM users WHERE id = 'm1'").get() as unknown as MakeOpts['user'];
}, 60_000);
const setup = (o: Partial<MakeOpts> = {}) => {
  const chat = store.createChat('m1', { title: 'R294', lock: 'locked' });
  const list = make.makeTools({ user, chat, chatPictures: [], ...o });
  const go = (name: string, a: Record<string, unknown>) => list.find((t) => t.def.function.name === name)!.run(a, sig());
  const put = (name: string, data: Buffer | string) => folder.saveInChatFolder('m1', chat, name, data);
  const made = (name: string) => readFileSync(files.safePath(folder.listChatFolder(chat.id).find((f) => f.name === name)!.path));
  return { chat, go, put, made, list };
};
/** A picture as PNG: a plain or busy background with a red disc in the middle. */
const disc = (busy = false) =>
  py(`
import sys,random
from PIL import Image,ImageDraw,ImageFilter
random.seed(1)
im=Image.new("RGB",(300,200),(240,240,235))
if ${busy ? 'True' : 'False'}:
    im=Image.effect_noise((300,200),60).convert("L");im=Image.merge("RGB",(im.point(lambda v:v//3),im,im.point(lambda v:v//2))).filter(ImageFilter.GaussianBlur(1))
ImageDraw.Draw(im).ellipse((100,50,200,150),fill=(220,20,20))
im.save(sys.stdout.buffer,"PNG")`).stdout;
const pixels = (png: Buffer, at: [number, number][]) => JSON.parse(spawnSync(PY, ['-c', `import sys,json,io;from PIL import Image;im=Image.open(io.BytesIO(sys.stdin.buffer.read()));print(json.dumps({"mode":im.mode,"size":im.size,"p":[im.getpixel(tuple(p)) for p in ${JSON.stringify(at)}]}))`], { input: png }).stdout.toString()) as { mode: string; size: number[]; p: number[][] };

describe('edit_picture', () => {
  it.skipIf(!pil)('takes a plain background away, and gives another colour', async () => {
    const { go, put, made } = setup();
    put('ball.png', disc());
    const r = await go('edit_picture', { picture: 'ball.png', background: 'away' });
    expect(r.shots).toHaveLength(1);
    const a = pixels(made('ball-edited.png'), [[150, 100], [5, 5], [290, 190]]);
    expect(a.mode).toBe('RGBA');
    expect(a.p[0]).toEqual([220, 20, 20, 255]);
    expect(a.p[1][3]).toBe(0);
    expect(a.p[2][3]).toBe(0);
    await go('edit_picture', { picture: 'ball.png', background: 'blue' });
    expect(pixels(made('ball-edited (2).png'), [[5, 5]]).p[0]).toEqual([0, 0, 255]);
  });
  it.skipIf(!cv)('a busy background is cut out by a guess, and it says so', async () => {
    const { go, put, made } = setup();
    put('b.png', disc(true));
    expect((await go('edit_picture', { picture: 'b.png', background: 'away' })).text).toMatch(/guess of code/);
    const a = pixels(made('b-edited.png'), [[150, 100], [8, 8]]);
    expect(a.p[0][3]).toBeGreaterThan(200);
    expect(a.p[1][3]).toBeLessThan(60);
  });
  it.skipIf(!pil)('uses ComfyUI for it when that can; a failing ComfyUI is no dead end', async () => {
    const mask = py('import sys;from PIL import Image,ImageDraw;m=Image.new("L",(300,200),0);ImageDraw.Draw(m).rectangle((0,0,149,199),fill=255);m.save(sys.stdout.buffer,"PNG")').stdout;
    const a = setup({ comfy: async (w) => (w === 'mask' ? mask : undefined) });
    a.put('b.png', disc(true));
    expect((await a.go('edit_picture', { picture: 'b.png', background: 'away' })).text).not.toMatch(/guess/);
    expect(pixels(a.made('b-edited.png'), [[20, 100], [280, 100]]).p.map((x) => x[3])).toEqual([255, 0]);
    const b = setup({ comfy: async () => { throw new Error('out of memory'); } });
    b.put('b.png', disc());
    expect((await b.go('edit_picture', { picture: 'b.png', bigger: 2 })).text).toMatch(/600 x 400[^]*out of memory[^]*plain method/);
  });
  it.skipIf(!pil)('bigger, sharper and words on it in one call', async () => {
    const { go, put, made } = setup();
    put('b.png', disc());
    await go('edit_picture', { picture: 'b.png', bigger: 3, sharper: true, text: 'Très grote ballen te koop vandaag', place: 'top', color: 'yellow', size: 'big' });
    const a = pixels(made('b-edited.png'), [[5, 590]]);
    expect(a.size).toEqual([900, 600]);
    const n = Number(spawnSync(PY, ['-c', 'import sys,io;from PIL import Image;im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert("RGB");print(sum(1 for p in im.getdata() if p[0]>240 and p[1]>240 and p[2]<60))'], { input: made('b-edited.png') }).stdout.toString());
    expect(n).toBeGreaterThan(2000);
  });
  it('says what is wrong', async () => {
    const { go, put } = setup();
    put('b.png', 'no picture');
    await expect(go('edit_picture', { picture: 'b.png' })).rejects.toThrow(/Say what changes/);
    await expect(go('edit_picture', { picture: 'b.png', bigger: 9 })).rejects.toThrow(/2 to 4/);
    await expect(go('edit_picture', { picture: 'b.png', text: 'x', color: 'a;b' })).rejects.toThrow(/no colour/);
    await expect(go('edit_picture', { picture: '../../x.png', sharper: true })).rejects.toThrow(/no file/);
    if (pil) await expect(go('edit_picture', { picture: 'b.png', sharper: true })).rejects.toThrow(/no picture that can be read/);
  });
});

describe('ComfyUI for a picture edit', () => {
  it('finds the models, runs the job and only ever takes out its own', async () => {
    const { runEdit } = await import('../src/services/comfyEdit.js');
    const calls: string[] = [];
    const comfy = (bad = false) => (async (u: string, i?: RequestInit) => {
      const p = new URL(u).pathname;
      calls.push(`${i?.method ?? 'GET'} ${p}${p === '/queue' && i?.body ? ` ${String(i.body)}` : ''}`);
      const j = (x: unknown) => new Response(JSON.stringify(x));
      if (p.includes('LoadBackgroundRemovalModel')) return j({ LoadBackgroundRemovalModel: { input: { required: { bg_removal_name: [['birefnet.safetensors']] } } } });
      if (p.includes('UpscaleModelLoader')) return j({ UpscaleModelLoader: { input: { required: { model_name: [[]] } } } });
      if (p === '/upload/image') return j({ name: 'up.png' });
      if (p === '/prompt') return j({ prompt_id: 'mine' });
      if (p === '/history/mine') return j({ mine: bad ? { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'broken' }]] } } : { outputs: { out: { images: [{ filename: 'o.png', subfolder: '', type: 'temp' }] } } } });
      if (p === '/queue') return j({ queue_running: [[0, 'other']] });
      if (p === '/view') return new Response('MASK');
      return j({});
    }) as unknown as typeof fetch;
    const o = { base: 'http://comfy.test', png: Buffer.from('x'), signal: sig(), pollMs: 1 };
    expect((await runEdit({ ...o, want: 'mask', fetchImpl: comfy() }))?.toString()).toBe('MASK');
    expect(await runEdit({ ...o, want: 'bigger', fetchImpl: comfy() })).toBeUndefined();
    await expect(runEdit({ ...o, want: 'mask', fetchImpl: comfy(true) })).rejects.toThrow(/broken/);
    expect(calls).toContain('POST /queue {"delete":["mine"]}');
    expect(calls).not.toContain('POST /interrupt');
  });
});

describe('make_presentation', () => {
  it('a real .pptx: every part it names is in it, with text, table, picture and link', async () => {
    const { go, put, made } = setup();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 2, 0, 0, 0, 1, 0, 8, 2, 0, 0, 0])]);
    put('p.png', png);
    const r = await go('make_presentation', { title: 'Plan 2027', look: 'green', slides: [{ title: 'Plan & doel', points: ['Voor iedereen'] }, { title: 'Why <now>', points: ['**Cheap**', '  - deeper', 'See [the site](https://example.com/a?b=1&c=2)'] }, { title: 'Costs', table: [['What', '€'], ['Rent', 950]] }, { title: 'Photo', points: ['nice'], picture: 'p.png' }] });
    expect(r.text).toMatch(/Plan-2027\.pptx.*4 slides/s);
    const { readZip } = await import('../src/services/zip.js');
    const zip = new Map(readZip(made('Plan-2027.pptx')).map((e) => [e.name, e.data.toString()]));
    for (const [name, xml] of zip) {
      if (!name.endsWith('.rels')) continue;
      const base = name.replace('_rels/', '').split('/').slice(0, -1);
      for (const m of xml.matchAll(/Target="([^"]*)"( TargetMode)?/g)) {
        if (m[2]) continue;
        const path = m[1].split('/').reduce((p, x) => (x === '..' ? p.slice(0, -1) : [...p, x]), base).join('/');
        expect(zip.has(path), `${name} → ${path}`).toBe(true);
      }
    }
    // Well-formed: every tag that opens also closes.
    for (const [name, xml] of zip) {
      if (!/\.(xml|rels)$/.test(name)) continue;
      const open: string[] = [];
      for (const m of xml.replace(/<\?.*?\?>/g, '').matchAll(/<(\/?)([\w:]+)(?:\s[^<>]*?)?(\/?)>/g)) {
        if (m[1]) expect(open.pop(), name).toBe(m[2]);
        else if (!m[3]) open.push(m[2]);
      }
      expect(open, name).toEqual([]);
      expect(xml).not.toMatch(/undefined|NaN/);
    }
    expect(zip.get('ppt/slides/slide2.xml')).toMatch(/Why &lt;now&gt;.*lvl="1".*link1/s);
    expect(zip.get('ppt/slides/slide1.xml')).toContain('ctrTitle');
    expect(zip.get('ppt/slides/_rels/slide2.xml.rels')).toContain('b=1&amp;c=2');
  });
  it('says what is wrong', async () => {
    const { go } = setup();
    await expect(go('make_presentation', { title: 'x', slides: [] })).rejects.toThrow(/1 to 60 slides/);
    await expect(go('make_presentation', { title: 'x', slides: [{ points: ['a'] }] })).rejects.toThrow(/slide 1 a title/);
    await expect(go('make_presentation', { title: 'x', slides: [{ title: 'a', picture: 'no.png' }] })).rejects.toThrow(/no file/);
  });
});

/** A small PDF with a form: text, box, list and two radio buttons. */
function formPdf(fields = true): Buffer {
  const look = (id: string) => `<</Type/XObject/Subtype/Form/BBox[0 0 12 12]/Length ${id.length}>>\nstream\n${id}\nendstream`;
  const box = (y: number) => `/Type/Annot/Subtype/Widget/F 4/P 3 0 R/Rect[100 ${y} 300 ${y + 18}]`;
  const objects = [
    `<</Type/Catalog/Pages 2 0 R${fields ? '/AcroForm<</Fields[5 0 R 6 0 R 7 0 R 8 0 R]/DR<</Font<</Helv 4 0 R>>>>/DA(/Helv 11 Tf 0 g)>>' : ''}>>`,
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Resources<</Font<</Helv 4 0 R>>>>/Contents 13 0 R${fields ? '/Annots[5 0 R 6 0 R 7 0 R 9 0 R 10 0 R]' : ''}>>`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>',
    `<<${box(300)}/FT/Tx/T(Full name)/DA(/Helv 11 Tf 0 g)/MaxLen 20>>`,
    `<<${box(270)}/FT/Btn/T(Agree)/V/Off/AS/Off/AP<</N<</Yes 11 0 R/Off 12 0 R>>>>>>`,
    `<<${box(240)}/FT/Ch/Ff 131072/T(Country)/Opt[(Netherlands)(Belgium)]/DA(/Helv 11 Tf 0 g)>>`,
    '<</FT/Btn/Ff 49152/T(Size)/V/Off/Kids[9 0 R 10 0 R]>>',
    `<<${box(210)}/Parent 8 0 R/AS/Off/AP<</N<</Small 11 0 R/Off 12 0 R>>>>>>`,
    `<<${box(180)}/Parent 8 0 R/AS/Off/AP<</N<</Large 11 0 R/Off 12 0 R>>>>>>`,
    look('0 g 2 2 8 8 re f'),
    look('0 g'),
    '<</Length 41>>\nstream\nBT /Helv 12 Tf 20 360 Td (A form) Tj ET   \nendstream',
  ];
  let out = '%PDF-1.7\n';
  const at = objects.map((o, i) => {
    const here = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return here;
  });
  const x = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe('fill_form', () => {
  it('a PDF: lists the fields, fills them in, keeps the rest', async () => {
    const { go, put, made } = setup();
    put('form.pdf', formPdf());
    expect((await go('fill_form', { file: 'form.pdf' })).text).toMatch(/4 fields:\n- Full name \(at most 20 characters\)\n- Agree \(box: true or false\)\n- Country \(one of: Netherlands \| Belgium\)\n- Size \(one of: Small \| Large\)/);
    const r = await go('fill_form', { file: 'form.pdf', answers: { 'full name': 'Zoë Jansen', Agree: true, Country: 'belgium', Size: 'Large' } });
    expect(r.text).toMatch(/form-filled\.pdf.*Filled in: full name, Agree, Country, Size/s);
    const { extractFormFields, extractText } = await import('unpdf');
    const data = made('form-filled.pdf');
    expect((await extractFormFields(new Uint8Array(data))).map((f) => [f.name, f.value])).toEqual(expect.arrayContaining([['Full name', 'Zoë Jansen'], ['Agree', 'Yes'], ['Country', 'Belgium'], ['Size', 'Large']]));
    expect((await extractText(new Uint8Array(data), { mergePages: true })).text).toContain('A form');
  });
  it('a Word file: tables, dots, boxes, {{names}} and content controls', async () => {
    const { writeDocx, readDocx, parseMarkdown, toMarkdown } = await import('../src/services/docxFile.js');
    const { readZip, createZip } = await import('../src/services/zip.js');
    const base = writeDocx(parseMarkdown('# Form\n\nName: ............ Date: ............\n\nDear {{first name}}, welcome.\n\n☐ Newsletter ☐ Phone\n\n| Street | |\n|---|---|\n| City | |\n\nRemarks:'));
    const sdt = '<w:p><w:sdt><w:sdtPr><w:alias w:val="Team"/><w:showingPlcHdr/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Click here</w:t></w:r></w:sdtContent></w:sdt></w:p>';
    const docx = createZip(readZip(base).map((e) => (e.name === 'word/document.xml' ? { name: e.name, data: e.data.toString().replace('<w:sectPr>', `${sdt}<w:sectPr>`) } : e)));
    const { go, put, made } = setup();
    put('form.docx', docx);
    expect((await go('fill_form', { file: 'form.docx' })).text).toMatch(/9 fields:\n- Name\n- Date\n- first name\n- Newsletter \(box.*\n- Phone \(box.*\n- Street\n- City\n- Remarks\n- Team/);
    const r = await go('fill_form', { file: 'form.docx', answers: { Name: 'A. <B>', Date: '1.1.2027', 'first name': 'Sam', Phone: true, City: 'Utrecht', Remarks: 'none', Team: 'Blue' } });
    expect(r.text).toMatch(/Still empty: Street\./);
    const md = toMarkdown(readDocx(made('form-filled.docx')));
    expect(md).toContain('Name: A. <B> Date: 1.1.2027');
    expect(md).toContain('Dear Sam, welcome.');
    expect(md).toContain('☐ Newsletter ☒ Phone');
    expect(md).toMatch(/\| City \| Utrecht \|/);
    expect(md).toContain('Remarks: none');
    expect(md).toContain('Blue');
    expect(md).not.toContain('Click here');
  });
  it('says what is wrong', async () => {
    const { go, put } = setup();
    put('flat.pdf', formPdf(false));
    put('form.pdf', formPdf());
    put('bad.pdf', 'x');
    await expect(go('fill_form', { file: 'flat.pdf' })).rejects.toThrow(/no fields.*flat PDF/);
    await expect(go('fill_form', { file: 'bad.pdf' })).rejects.toThrow(/cannot be opened/);
    await expect(go('fill_form', { file: 'form.pdf', answers: { Street: 'x' } })).rejects.toThrow(/no field "Street"\. Its fields: Full name/);
    await expect(go('fill_form', { file: 'form.pdf', answers: { Country: 'Mars' } })).rejects.toThrow(/only be: Netherlands/);
    await expect(go('fill_form', { file: 'form.pdf', answers: { 'Full name': 'x'.repeat(30) } })).rejects.toThrow(/at most 20/);
  });
});

describe('draw_diagram', () => {
  const FLOW = ['Order in -> Paid?', 'Paid? -> Send it: yes', 'Paid? -> Remind: no', 'Remind -> Paid?', 'Send it -> Done', 'Order in -> Done: cancelled'];
  it('boxes do not lie over each other and no arrow runs through a box, also with a loop', async () => {
    const { flowchart } = await import('../src/services/diagram.js');
    const many = Array.from({ length: 24 }, (_, i) => `Step ${i} -> Step ${(i * 7 + 3) % 25}`);
    for (const lines of [FLOW, many]) for (const right of [false, true]) {
      const d = flowchart(lines, { right, title: 'T' });
      const boxes = d.shapes.flatMap((s) => (s.k === 'box' && s.line ? [[s.x, s.y, s.x + s.w, s.y + s.h]] : s.k === 'poly' && s.line ? [[Math.min(...s.pts.map((p) => p[0])), Math.min(...s.pts.map((p) => p[1])), Math.max(...s.pts.map((p) => p[0])), Math.max(...s.pts.map((p) => p[1]))]] : []));
      // A question is a diamond: an arrow ends on its slanted side, inside the square around it.
      const asks = new Set(d.shapes.flatMap((s) => (s.k === 'poly' && s.line ? [String(Math.min(...s.pts.map((p) => p[0])))] : [])));
      boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => expect(a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]).toBe(false)));
      for (const [x1, y1, x2, y2] of boxes) expect(x1 >= 0 && y1 >= 0 && x2 <= d.w && y2 <= d.h).toBe(true);
      for (const s of d.shapes) if (s.k === 'path') s.pts.slice(1).forEach((q, i) => {
        const p = s.pts[i];
        for (let k = 1; k < 20; k++) {
          const [x, y] = [p[0] + ((q[0] - p[0]) * k) / 20, p[1] + ((q[1] - p[1]) * k) / 20];
          expect(boxes.some((b) => x > b[0] + 14 && x < b[2] - 14 && y > b[1] + 14 && y < b[3] - 14 && !asks.has(String(b[0])))).toBe(false);
          expect(boxes.some((b) => asks.has(String(b[0])) && Math.abs(x - (b[0] + b[2]) / 2) / (b[2] - b[0]) + Math.abs(y - (b[1] + b[3]) / 2) / (b[3] - b[1]) < 0.4)).toBe(false);
        }
      });
    }
  });
  it.skipIf(!pil)('makes the picture and the .svg', async () => {
    const { go, made } = setup();
    const r = await go('draw_diagram', { kind: 'flow', title: 'Bestelling', lines: FLOW });
    expect(r.shots).toHaveLength(1);
    expect(made('Bestelling.png').subarray(1, 4).toString()).toBe('PNG');
    expect(made('Bestelling.svg').toString()).toMatch(/^<svg .*Paid\?.*cancelled.*<\/svg>$/s);
    expect((await go('draw_diagram', { kind: 'schedule', title: 'Bouw', lines: ['Design: 2027-01-04 to 2027-01-08', 'Build: 2027-01-11 - 2027-02-05', 'Ready: 2027-02-08'] })).shots).toHaveLength(1);
  });
  it('a schedule of dates or hours, and what is wrong', async () => {
    const { schedule } = await import('../src/services/diagram.js');
    const d = schedule(['Coffee: 09:00 to 09:30', 'Talk: 09:30 tot 11:00']);
    const [a, b] = d.shapes.filter((s) => s.k === 'box');
    expect(b.k === 'box' && a.k === 'box' && Math.abs(b.w / a.w - 3) < 0.01 && Math.abs(a.x + a.w - b.x) < 0.01).toBe(true);
    const { go } = setup();
    await expect(go('draw_diagram', { kind: 'schedule', lines: ['Design next week'] })).rejects.toThrow(/cannot read "Design next week"/);
    await expect(go('draw_diagram', { kind: 'schedule', lines: ['A: 2027-02-30 to 2027-03-01'] })).rejects.toThrow(/cannot read/);
    await expect(go('draw_diagram', { kind: 'schedule', lines: ['A: 2027-02-03 to 2027-02-01'] })).rejects.toThrow(/ends before/);
    await expect(go('draw_diagram', { kind: 'flow', lines: ['alone'] })).rejects.toThrow(/at least two steps/);
  });
});
