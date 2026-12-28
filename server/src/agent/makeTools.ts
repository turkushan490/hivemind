// R294: tools that make or change one file for the user: edit_picture, make_presentation, fill_form, draw_diagram. All in
// the tool box; only files of this chat; a new file is saved, the old one stays.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '../api/auth.js';
import { DRAW_PNG, flowchart, PY_FONT, schedule, toSvg } from '../services/diagram.js';
import { docText } from '../services/docText.js';
import { fillForm, readForm } from '../services/formFill.js';
import { LOOK_NAMES, pictureSize, type Slide, writePptx } from '../services/pptxFile.js';
import { B, boxTool as t, fileKit, inTmp, type Json, type KitOpts, list, N, nameFrom, oneOf, run, S, str } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';

export interface MakeOpts extends KitOpts {
  /** ComfyUI, when it can do it: the mask of what stands in front, or a real enlargement (tests pass a stand-in). */
  comfy?: (want: 'mask' | 'bigger', png: Buffer, signal: AbortSignal) => Promise<Buffer | undefined>;
}

/** Python with Pillow (OpenCV when it is there). */
export const PIC_PYTHON = () => [process.env.PYTHON_BIN, '/opt/unsloth-venv/bin/python'].find((p) => p && (p === process.env.PYTHON_BIN || existsSync(p))) ?? 'python3';

const PIC = `${PY_FONT}
import json,sys
from PIL import Image,ImageDraw,ImageFilter,ImageOps,ImageColor,ImageStat
Image.MAX_IMAGE_PIXELS=60_000_000
def stop(m): sys.stderr.write(m);sys.exit(2)
j=json.loads(sys.stdin.buffer.read().decode("utf-8"));out={}
try: im=ImageOps.exif_transpose(Image.open(j["src"]))
except Image.DecompressionBombError: stop("This picture is too large (over 120 million pixels)")
except Exception: stop("This is no picture that can be read")
if j["do"]=="open":
    im.convert("RGBA" if im.mode in("RGBA","LA","PA") or "transparency" in im.info else "RGB").save(j["out"]);print(json.dumps({"w":im.width,"h":im.height}));sys.exit()
alpha=im.getchannel("A") if im.mode=="RGBA" else None
im=im.convert("RGB")
if j.get("bg"):
    if j.get("mask"): m=Image.open(j["mask"]).convert("L").resize(im.size,Image.LANCZOS);out["how"]="model"
    else:
        s=im.copy();s.thumbnail((900,900));w,h=s.size;e=max(2,min(w,h)//60)
        rim=[s.crop(b) for b in((0,0,w,e),(0,h-e,w,h),(0,0,e,h),(w-e,0,w,h))]
        plain=max(max(ImageStat.Stat(r).stddev) for r in rim)<14 and max(max(c)-min(c) for c in zip(*[ImageStat.Stat(r).mean for r in rim]))<24
        if plain:
            p=s.filter(ImageFilter.MedianFilter(3));key=(255,0,254)
            for x in range(0,w,max(1,w//12)):
                for y in(0,h-1):
                    if p.getpixel((x,y))!=key: ImageDraw.floodfill(p,(x,y),key,thresh=48)
            for y in range(0,h,max(1,h//12)):
                for x in(0,w-1):
                    if p.getpixel((x,y))!=key: ImageDraw.floodfill(p,(x,y),key,thresh=48)
            m=Image.new("L",s.size);m.putdata([0 if q==key else 255 for q in p.getdata()]);out["how"]="plain"
        else:
            try: import cv2,numpy as np
            except ImportError: stop("The background of this picture is too busy to take away here: that needs a background remover (birefnet) in ComfyUI")
            a=np.array(s)[:,:,::-1].copy();g=np.zeros(a.shape[:2],np.uint8);x,y=max(2,int(w*.04)),max(2,int(h*.04))
            cv2.grabCut(a,g,(x,y,w-2*x,h-2*y),np.zeros((1,65)),np.zeros((1,65)),6,cv2.GC_INIT_WITH_RECT)
            g=np.where((g==1)|(g==3),255,0).astype(np.uint8);g=cv2.morphologyEx(g,cv2.MORPH_OPEN,np.ones((3,3),np.uint8));m=Image.fromarray(g);out["how"]="guess"
        m=m.filter(ImageFilter.MinFilter(3)).resize(im.size,Image.LANCZOS).filter(ImageFilter.GaussianBlur(max(.6,max(im.size)/1600)))
    kept=ImageStat.Stat(m).mean[0]/255
    if kept<.01 or kept>.985: stop("The thing in front could not be told apart from the background in this picture. Nothing was changed")
    out["kept"]=round(kept*100);alpha=m
if j.get("size"):
    if j.get("big"): im=Image.open(j["big"]).convert("RGB")
    im=im.resize(j["size"],Image.LANCZOS)
    if not j.get("big"): im=im.filter(ImageFilter.UnsharpMask(1.6,70,2))
    if alpha: alpha=alpha.resize(im.size,Image.LANCZOS)
if j.get("sharper"): im=im.filter(ImageFilter.UnsharpMask(max(1.2,max(im.size)/900),110,2))
if j.get("bg") and j["bg"]!="away":
    back=Image.new("RGB",im.size,j["bg"]);back.paste(im,(0,0),alpha);im=back;alpha=None
if alpha: im=im.convert("RGBA");im.putalpha(alpha)
if j.get("text"):
    d=ImageDraw.Draw(im);W,H=im.size;z=max(10,round(min(W,H*1.6)*{"small":.045,"normal":.075,"big":.13}[j["tsize"]]))
    while True:
        f=font(z,True);lines=[]
        for part in j["text"].split("\\n"):
            cur=""
            for w in part.split():
                n=(cur+" "+w).strip()
                if cur and d.textlength(n,font=f)>W*.92: lines.append(cur);cur=w
                else: cur=n
            lines.append(cur)
        lh=z*1.22
        if (max(d.textlength(l,font=f) for l in lines)<=W*.94 and lh*len(lines)<=H*.9) or z<=10: break
        z=max(10,int(z*.9))
    c=ImageColor.getrgb(j["color"])[:3];edge=(0,0,0) if sum(c)>380 else (255,255,255)
    pad=max(z*.5,H*.04);tall=lh*len(lines);y={"top":pad,"middle":(H-tall)/2,"bottom":H-pad-tall}[j["place"]]
    for l in lines: d.text((W/2,y+z*.95),l,font=f,fill=c,anchor="ms",stroke_width=max(1,z//14),stroke_fill=edge);y+=lh
im.save(j["out"]);out["w"],out["h"]=im.size;print(json.dumps(out))
`;

const COLOR = /^(?:#[\da-f]{3}|#[\da-f]{6}|[a-z]{3,20})$/i;
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? Object.values(x as Json).slice(0, 2).join(' -> ') : String(x))) : String(v ?? '').split('\n')).map((x) => x.trim()).filter(Boolean);

export function makeTools(o: MakeOpts): AgentTool[] {
  const { file, save, picture } = fileKit(o);
  /** One Pillow job; the answer it printed. */
  const pic = async (job: Json, signal: AbortSignal) => JSON.parse(await run(PIC_PYTHON(), ['-c', PIC], signal, { ms: 180_000, input: JSON.stringify(job) })) as Json;

  return [
    t(
      'edit_picture',
      'take the background away, make a picture bigger or sharper, put text on it',
      'Changes a picture of this chat and saves a NEW picture; everything else in it stays. background: "away" (see-through) or a colour. bigger: 2, 3 or 4 times. To cut, turn or convert use change_media.',
      { picture: { type: 'string', description: 'Its number in this chat, or the file name' }, background: S, bigger: N, sharper: B, text: { type: 'string', description: 'Words to put on it' }, place: oneOf('top', 'middle', 'bottom'), color: { type: 'string', description: 'Colour of the words, e.g. white' }, size: oneOf('small', 'normal', 'big') },
      ['picture'],
      () => 'Changing a picture',
      async (a, signal) => {
        const bg = a.background === undefined || a.background === '' || a.background === false ? '' : a.background === true || /^(?:away|remove[d]?|none|transparent|see-?through|weg)$/i.test(String(a.background).trim()) ? 'away' : String(a.background).trim().toLowerCase();
        const color = String(a.color || 'white').trim().toLowerCase();
        for (const c of [bg, color]) if (c && !COLOR.test(c)) throw new Error(`"${c}" is no colour: use a name (white, red) or #rrggbb`);
        const times = a.bigger === undefined || a.bigger === '' || a.bigger === false ? 1 : a.bigger === true ? 2 : Number(String(a.bigger).replace(/x$/i, ''));
        if (!(times >= 1 && times <= 4)) throw new Error('bigger goes from 2 to 4 (times)');
        const words = String(a.text ?? '').trim().slice(0, 300);
        if (!bg && times === 1 && !a.sharper && !words) throw new Error('Say what changes: background, bigger, sharper or text');
        const place = ['top', 'middle', 'bottom'].includes(String(a.place)) ? String(a.place) : 'bottom';
        const size = ['small', 'normal', 'big'].includes(String(a.size)) ? String(a.size) : 'normal';
        const data = picture(a.picture);
        return inTmp(async (dir) => {
          const at = (n: string) => join(dir, n);
          writeFileSync(at('in'), data);
          const now = await pic({ do: 'open', src: at('in'), out: at('src.png') }, signal);
          const want = [Math.round(now.w * times), Math.round(now.h * times)];
          if (Math.max(...want) > 8000) throw new Error(`That would be ${want.join(' x ')} pixels; at most 8000. The picture is ${now.w} x ${now.h} now`);
          const notes: string[] = [];
          /** ComfyUI for the parts a model does better; without it (or when it fails) Pillow does them. */
          const better = async (kind: 'mask' | 'bigger', to: string) => {
            const got = await o.comfy?.(kind, readFileSync(at('src.png')), signal).catch((e: Error) => {
              if (signal.aborted) throw e;
              notes.push(`ComfyUI could not do it (${e.message.slice(0, 160)}), so the simple way was used.`);
              return undefined;
            });
            if (got) writeFileSync(at(to), got);
            return got ? at(to) : undefined;
          };
          const mask = bg ? await better('mask', 'mask.png') : undefined;
          const big = times > 1 ? await better('bigger', 'big.png') : undefined;
          const r = await pic({ do: 'edit', src: at('src.png'), out: at('out.png'), bg, mask, big, ...(times > 1 && { size: want }), sharper: a.sharper === true, text: words, place, color, tsize: size }, signal);
          const s = save(`${nameFrom(/^\d+$/.test(String(a.picture)) ? `picture-${a.picture}` : String(a.picture).split(/[\\/]/).pop()!.replace(/\.\w+$/, ''), 'picture')}-edited.png`, readFileSync(at('out.png')));
          if (r.how === 'guess') notes.push('The background was cut out by a guess of code, not by a model: the edges can be wrong. Look at it with look_at, and tell the user that a background remover in ComfyUI does this better.');
          if (times > 1 && !big) notes.push('It was made larger with a plain method: no new details. An upscale model in ComfyUI does this better.');
          return { text: [`${s.said} (${r.w} x ${r.h} pixels${bg === 'away' ? ', see-through background' : ''}). The old picture is still there; the user sees the new one in the chat.`, ...notes].join('\n'), link: s.link, shots: [s.rel] };
        });
      },
    ),
    t(
      'make_presentation',
      'a real PowerPoint file (.pptx) with slides',
      'Makes a PowerPoint file. slides: the first one is the title page (title, and one line as points); then per slide a title with 3 to 6 short points, and optionally a table (rows of cells, first row = header) or a picture of this chat.',
      { title: { type: 'string', description: 'File name' }, slides: list({ type: 'object', properties: { title: S, points: list(S), table: list(list(S)), picture: { type: 'string', description: 'Number or file name' } } }), look: oneOf(...LOOK_NAMES) },
      ['title', 'slides'],
      (a) => `Making the presentation ${a.title ?? ''}`,
      async (a) => {
        const raw = Array.isArray(a.slides) ? (a.slides as Json[]) : [];
        if (!raw.length || raw.length > 60) throw new Error('Give 1 to 60 slides, each with a title and points');
        const notes: string[] = [];
        const slides = raw.map((s, i): Slide => {
          const title = str(typeof s === 'string' ? s : s?.title, `slide ${i + 1} a title`).slice(0, 200);
          const points = (Array.isArray(s.points) ? s.points : typeof s.points === 'string' ? s.points.split('\n') : []).map(String).filter((x: string) => x.trim()).slice(0, 30);
          const table = Array.isArray(s.table) && s.table.length ? s.table.slice(0, 40).map((r: unknown) => (Array.isArray(r) ? r : r && typeof r === 'object' ? Object.values(r) : [r]).slice(0, 12).map((c) => String(c ?? ''))) : undefined;
          if (points.join(' ').length > 900) notes.push(`Slide ${i + 1} is full (${points.join(' ').length} characters): it is written small. Shorter points read better.`);
          let shown: Slide['picture'];
          if (s.picture !== undefined && s.picture !== '') {
            const data = picture(s.picture);
            const size = pictureSize(data);
            if (!size) throw new Error(`Slide ${i + 1}: only a .png or .jpg can be on a slide. Change the picture first with change_media (to: "png")`);
            shown = { data, w: size.w, h: size.h };
          }
          return { title, points, ...(table && { table }), ...(shown && { picture: shown }) };
        });
        const data = writePptx(slides, { look: String(a.look ?? '') });
        const name = `${nameFrom(String(a.title ?? '').replace(/\.pptx?$/i, '') || slides[0].title, 'presentation')}.pptx`;
        // Opened again: every title must be in it.
        const back = (await docText(name, data, Infinity)).replace(/\s+/g, '');
        const gone = slides.find((s) => !back.includes(s.title.replace(/[*_`]/g, '').replace(/\s+/g, '').slice(0, 20)));
        if (gone) throw new Error(`The file was not made well: "${gone.title}" is not in it. Try once more with simpler titles`);
        const s = save(name, data);
        return { text: [`${s.said}, a real PowerPoint file with ${slides.length} slides, opened again and checked.`, ...notes].join('\n'), link: s.link };
      },
    ),
    t(
      'fill_form',
      'fill in a PDF or Word form',
      'Fills in a form of this chat (.pdf or .docx) and saves a NEW file. First call with only file: it lists the fields. Then call with answers: {"field name": "answer"}. Only use what the user told you; ask for what is missing.',
      { file: S, answers: { type: 'object', description: 'Field name → answer; true for a box to tick' } },
      ['file'],
      (a) => `${a.answers ? 'Filling in' : 'Reading the form'} ${a.file ?? ''}`,
      async (a) => {
        const f = file(a.file, /\.(pdf|docx)$/i);
        if (f.size > 40_000_000) throw new Error('This form is over 40 MB');
        const data = readFileSync(f.full);
        const answers = a.answers && typeof a.answers === 'object' && !Array.isArray(a.answers) ? (a.answers as Json) : {};
        const fields = await readForm(f.name, data);
        const show = (x: (typeof fields)[number]) => `- ${x.name}${x.kind === 'box' ? ' (box: true or false)' : x.options ? ` (one of: ${x.options.slice(0, 20).join(' | ')})` : ''}${x.max ? ` (at most ${x.max} characters)` : ''}${x.value ? `, now: ${x.value.slice(0, 80)}` : ''}`;
        if (!Object.keys(answers).length) {
          if (!fields.length) throw new Error(`${f.name} has no fields that can be filled in. ${/pdf$/i.test(f.name) ? 'It is a flat PDF: read it with read_chat_file and make a new document with the answers, or ask the user for the Word file' : 'Use change_chat_file with find and replace'}`);
          return { text: `${f.name} has ${fields.length} fields:\n${fields.slice(0, 150).map(show).join('\n')}${fields.length > 150 ? `\n… ${fields.length - 150} more` : ''}\nAsk the user for what you do not know, then call fill_form with answers.` };
        }
        const made = await fillForm(f.name, data, answers);
        const after = await readForm(f.name, made).catch(() => []);
        const s = save(f.name.replace(/(\.\w+)$/, '-filled$1'), made);
        const left = fields.filter((x) => !x.value && x.kind !== 'box' && after.some((y) => y.name === x.name && !y.value));
        return { text: `${s.said}. Filled in: ${Object.keys(answers).join(', ')}.${left.length ? `\nStill empty: ${left.slice(0, 40).map((x) => x.name).join(', ')}. Say this to the user.` : ''}\nThe old file is still there. Nothing is signed or sent.`, link: s.link };
      },
    ),
    t(
      'draw_diagram',
      'a flowchart, steps with arrows or a schedule as a picture',
      'Draws a picture of steps or a schedule. flow, one line per arrow: "Order in -> Paid?", "Paid? -> Send: yes" (after : the words on the arrow; a step ending in ? is a question). schedule, one line per thing: "Design: 2027-01-04 to 2027-01-08" or "Lunch: 12:00 to 13:00". For numbers use draw_chart.',
      { kind: oneOf('flow', 'schedule'), lines: list(S), title: S, across: { type: 'boolean', description: 'flow: from left to right' } },
      ['kind', 'lines'],
      (a) => `Drawing ${a.title ?? 'a diagram'}`,
      async (a, signal) => {
        const all = lines(a.lines);
        const title = String(a.title ?? '').trim().slice(0, 100);
        const d = a.kind === 'schedule' ? schedule(all, { title }) : flowchart(all, { title, right: a.across === true });
        const name = nameFrom(title, a.kind === 'schedule' ? 'schedule' : 'diagram');
        const png = await inTmp(async (dir) => {
          await run(PIC_PYTHON(), ['-c', DRAW_PNG], signal, { ms: 60_000, input: JSON.stringify({ ...d, out: join(dir, 'd.png') }) });
          return readFileSync(join(dir, 'd.png'));
        }).catch((e: Error) => {
          if (signal.aborted || !/not in this build|No module/.test(e.message)) throw e;
          return undefined;
        });
        const svg = save(`${name}.svg`, Buffer.from(toSvg(d)));
        if (!png) return { text: `${svg.said}. Give the user this link.`, link: svg.link };
        const s = save(`${name}.png`, png);
        return { text: `${s.said}. The user sees the picture in the chat. Also as .svg (stays sharp when printed large): ${svg.said.replace(/^.*?: /, '')}`, link: s.link, shots: [s.rel] };
      },
    ),
  ];
}

/** ComfyUI of this user for edit_picture. */
export const comfyFor = (user: User): NonNullable<MakeOpts['comfy']> => async (want, png, signal) => {
  const [{ comfyEdit }, { getChatModelSettings }] = await Promise.all([import('../services/comfyEdit.js'), import('./chatModelSettings.js')]);
  return comfyEdit(user, getChatModelSettings(user.id).images.providerId, want, png, signal);
};
