// R294: a real PowerPoint file (.pptx) written by hand like the Word and Excel files: 16:9, a title slide, slides with
// points, a picture next to them or a table. Titles and points are real placeholders, so PowerPoint can restyle them.
import { inline, type Run } from './docxFile.js';
import { esc, XML } from './workbook.js';
import { createZip, type ZipEntry } from './zip.js';

export interface Slide {
  title: string;
  /** Lines; two spaces or a tab in front = one level deeper. Markdown bold and links work. */
  points?: string[];
  table?: string[][];
  picture?: { data: Buffer; w: number; h: number };
}

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PRES = 'application/vnd.openxmlformats-officedocument.presentationml';
/** Slide size in EMU (13.33 x 7.5 inch). */
const [W, H, M] = [12_192_000, 6_858_000, 640_000];
const TOP = 1_560_000;
const LOOKS: Record<string, { dark: string; accent: string }> = { blue: { dark: '1F3864', accent: '2F81F7' }, green: { dark: '14532D', accent: '16A34A' }, red: { dark: '7F1D1D', accent: 'DC2626' }, purple: { dark: '3B0764', accent: '7C3AED' }, orange: { dark: '7C2D12', accent: 'EA580C' }, grey: { dark: '1F2937', accent: '6B7280' } };
export const LOOK_NAMES = Object.keys(LOOKS);

/** The size of a PNG or JPEG from its first bytes. */
export function pictureSize(b: Buffer): { w: number; h: number; ext: 'png' | 'jpeg' } | undefined {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), ext: 'png' };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8)
    for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[i + 1])) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5), ext: 'jpeg' };
  return undefined;
}

export function writePptx(slides: Slide[], o: { look?: string } = {}): Buffer {
  const look = LOOKS[o.look ?? 'blue'] ?? LOOKS.blue;
  const files: ZipEntry[] = [];
  const media: string[] = [];
  const rels = (list: string[]) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join('')}</Relationships>`;
  const rel = (id: string, type: string, target: string, outside = false) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${esc(target)}"${outside ? ' TargetMode="External"' : ''}/>`;
  const xfrm = (x: number, y: number, w: number, h: number, tag = 'a') => `<${tag}:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.round(w)}" cy="${Math.round(h)}"/></${tag}:xfrm>`;

  slides.forEach((s, i) => {
    const links: string[] = [];
    const runs = (list: Run[], extra = '') =>
      list.map((r) => {
        if (r.href && !links.includes(r.href)) links.push(r.href);
        return `<a:r><a:rPr lang="en-US"${r.b ? ' b="1"' : ''}${r.i ? ' i="1"' : ''}${extra} dirty="0">${r.code ? '<a:latin typeface="Consolas"/>' : ''}${r.href ? `<a:hlinkClick r:id="link${links.indexOf(r.href) + 1}"/>` : ''}</a:rPr><a:t>${esc(r.t.replace(/\n/g, ' '))}</a:t></a:r>`;
      }).join('');
    const first = i === 0 && !s.table && !s.picture && (s.points?.length ?? 0) <= 2;
    const points = (s.points ?? []).map((t) => ({ level: Math.min(3, Math.floor((/^\s*/.exec(t.replace(/\t/g, '  '))![0].length + 1) / 2)), runs: inline(t.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '')) }));
    const box = (id: number, name: string, ph: string, body: string, place = '', fit = '') => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:spPr>${place}</p:spPr><p:txBody><a:bodyPr>${fit}</a:bodyPr><a:lstStyle/>${body}</p:txBody></p:sp>`;
    const para = (level: number, inner: string) => `<a:p>${level ? `<a:pPr lvl="${level}"/>` : ''}${inner}</a:p>`;
    // More text than fits at the full size is written smaller.
    const half = !!s.picture;
    const lines = points.reduce((n, p) => n + Math.max(1, Math.ceil(p.runs.reduce((m, r) => m + r.t.length, 0) / (half ? 34 : 74))), 0);
    const scale = Math.max(45, Math.min(100, Math.floor((9.5 / Math.max(1, lines)) * 100)));
    const fit = scale < 100 ? `<a:normAutofit fontScale="${scale * 1000}" lnSpcReduction="10000"/>` : '<a:normAutofit/>';
    const parts = [box(2, 'Title', first ? 'type="ctrTitle"' : 'type="title"', para(0, runs(inline(s.title))))];
    const room = H - TOP - M;
    let y = TOP;
    if (first) parts.push(box(3, 'Subtitle', 'type="subTitle" idx="1"', points.map((p) => para(0, runs(p.runs))).join('') || '<a:p><a:endParaRPr lang="en-US"/></a:p>'));
    else if (points.length || (!s.table && !s.picture)) {
      const h = s.table ? Math.min(room * 0.45, lines * 420_000 + 150_000) : room;
      parts.push(box(3, 'Text', 'idx="1"', points.map((p) => para(p.level, runs(p.runs))).join('') || '<a:p><a:endParaRPr lang="en-US"/></a:p>', half || s.table ? xfrm(M, y, half ? (W - 2 * M) * 0.52 : W - 2 * M, h) : '', fit));
      if (s.table) y += h + 100_000;
    }
    if (s.table?.length) {
      const cols = Math.max(...s.table.map((r) => r.length));
      const size = Math.max(900, Math.min(1600, Math.floor(1600 * Math.min(1, 9 / s.table.length, 7 / cols))));
      const long = Array.from({ length: cols }, (_, c) => Math.max(4, ...s.table!.map((r) => Math.min(40, (r[c] ?? '').length))));
      const all = long.reduce((a, b) => a + b, 0);
      const wide = half ? (W - 2 * M) * 0.52 : W - 2 * M;
      const each = long.map((x) => Math.floor(wide * (0.4 / cols + (0.6 * x) / all)));
      const rowH = Math.floor(Math.min(420_000, (H - y - M) / s.table.length));
      parts.push(
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>${xfrm(M, y, wide, rowH * s.table.length, 'p')}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${each.map((x) => `<a:gridCol w="${x}"/>`).join('')}</a:tblGrid>${s.table
          .map((r, n) => `<a:tr h="${rowH}">${Array.from({ length: cols }, (_, c) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>${runs(inline(r[c] ?? '').map((x) => ({ ...x, ...(!n && { b: true }) })), ` sz="${size}"`).replace(/(<a:rPr [^>]*>)/g, `$1<a:solidFill><a:schemeClr val="${n ? 'tx1' : 'bg1'}"/></a:solidFill>`)}</a:p></a:txBody><a:tcPr anchor="ctr"><a:solidFill>${n ? `<a:srgbClr val="${n % 2 ? 'F3F6FA' : 'FFFFFF'}"/>` : '<a:schemeClr val="accent1"/>'}</a:solidFill></a:tcPr></a:tc>`).join('')}</a:tr>`)
          .join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
      );
    }
    const mine = [rel('layout', 'slideLayout', `../slideLayouts/slideLayout${first ? 1 : 2}.xml`)];
    if (s.picture) {
      const ext = pictureSize(s.picture.data)?.ext ?? 'png';
      const name = `picture${media.length + 1}.${ext}`;
      media.push(name);
      files.push({ name: `ppt/media/${name}`, data: s.picture.data });
      mine.push(rel('pic', 'image', `../media/${name}`));
      const next = points.length || s.table;
      const [bx, bw] = next ? [M + (W - 2 * M) * 0.55, (W - 2 * M) * 0.45] : [M, W - 2 * M];
      const f = Math.min(bw / s.picture.w, room / s.picture.h);
      const [pw, ph] = [s.picture.w * f, s.picture.h * f];
      parts.push(`<p:pic><p:nvPicPr><p:cNvPr id="5" name="Picture" descr="${esc(s.title)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="pic"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(bx + (bw - pw) / 2, TOP + (room - ph) / 2, pw, ph)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);
    }
    files.push({ name: `ppt/slides/slide${i + 1}.xml`, data: `${XML}<p:sld ${NS}><p:cSld><p:spTree>${TREE}${parts.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>` });
    files.push({ name: `ppt/slides/_rels/slide${i + 1}.xml.rels`, data: rels([...mine, ...links.map((l, n) => rel(`link${n + 1}`, 'hyperlink', l, true))]) });
  });

  // ---- the parts every deck has: one master, a title layout and a content layout, one theme
  const holder = (id: number, name: string, ph: string, place: string, extra = '', style = '') => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:spPr>${place}</p:spPr><p:txBody><a:bodyPr${extra}><a:normAutofit/></a:bodyPr><a:lstStyle>${style}</a:lstStyle><a:p><a:r><a:rPr lang="en-US"/><a:t>${name}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const bar = (x: number, y: number, w: number, h: number, color: string) => `<p:sp><p:nvSpPr><p:cNvPr id="9" name="Bar"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr>${xfrm(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
  const color = (v: string) => `<a:solidFill><a:schemeClr val="${v}"/></a:solidFill>`;
  const level = (n: number, size: number) => `<a:lvl${n}pPr marL="${285_750 + (n - 1) * 400_000}" indent="-285750" algn="l"><a:spcBef><a:spcPts val="${n > 1 ? 400 : 900}"/></a:spcBef><a:buClr><a:schemeClr val="accent1"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="${size}">${color('tx1')}<a:latin typeface="+mn-lt"/></a:defRPr></a:lvl${n}pPr>`;
  files.push(
    { name: 'ppt/slideMasters/slideMaster1.xml', data: `${XML}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr>${color('bg1')}<a:effectLst/></p:bgPr></p:bg><p:spTree>${TREE}${bar(0, 0, 130_000, H, 'accent1')}${holder(2, 'Title', 'type="title"', `${xfrm(M, 420_000, W - 2 * M, 950_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, ' anchor="ctr"')}${holder(3, 'Text', 'type="body" idx="1"', `${xfrm(M, TOP, W - 2 * M, H - TOP - M)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`)}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3400" b="1">${color('tx2')}<a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle>${[2200, 1900, 1700, 1600].map((z, n) => level(n + 1, z)).join('')}</p:bodyStyle><p:otherStyle/></p:txStyles></p:sldMaster>` },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: rels([rel('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'), rel('rId2', 'slideLayout', '../slideLayouts/slideLayout2.xml'), rel('rId3', 'theme', '../theme/theme1.xml')]) },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: `${XML}<p:sldLayout ${NS} type="title"><p:cSld name="Title"><p:bg><p:bgPr>${color('tx2')}<a:effectLst/></p:bgPr></p:bg><p:spTree>${TREE}${bar(M, 4_050_000, 1_600_000, 60_000, 'accent1')}${holder(2, 'Title', 'type="ctrTitle"', xfrm(M, 1_500_000, W - 2 * M, 2_400_000), ' anchor="b"', `<a:lvl1pPr algn="l"><a:defRPr sz="4800" b="1">${color('bg1')}</a:defRPr></a:lvl1pPr>`)}${holder(3, 'Subtitle', 'type="subTitle" idx="1"', xfrm(M, 4_250_000, W - 2 * M, 1_300_000), '', `<a:lvl1pPr marL="0" indent="0"><a:buNone/><a:defRPr sz="2200">${color('bg1')}</a:defRPr></a:lvl1pPr>`)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    { name: 'ppt/slideLayouts/slideLayout2.xml', data: `${XML}<p:sldLayout ${NS} type="obj"><p:cSld name="Title and text"><p:spTree>${TREE}${holder(2, 'Title', 'type="title"', '')}${holder(3, 'Text', 'idx="1"', '')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    ...[1, 2].map((n) => ({ name: `ppt/slideLayouts/_rels/slideLayout${n}.xml.rels`, data: rels([rel('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml')]) })),
    { name: 'ppt/theme/theme1.xml', data: theme(look) },
    { name: 'ppt/presentation.xml', data: `${XML}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="slide${i + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="${H}" cy="${W}"/></p:presentation>` },
    { name: 'ppt/_rels/presentation.xml.rels', data: rels([rel('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'), rel('rId2', 'theme', 'theme/theme1.xml'), ...slides.map((_, i) => rel(`slide${i + 1}`, 'slide', `slides/slide${i + 1}.xml`))]) },
    { name: '_rels/.rels', data: rels([rel('rId1', 'officeDocument', 'ppt/presentation.xml')]) },
  );
  const part = (name: string, type: string) => `<Override PartName="/ppt/${name}" ContentType="${type}"/>`;
  const types = `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>${part('presentation.xml', `${PRES}.presentation.main+xml`)}${part('slideMasters/slideMaster1.xml', `${PRES}.slideMaster+xml`)}${part('slideLayouts/slideLayout1.xml', `${PRES}.slideLayout+xml`)}${part('slideLayouts/slideLayout2.xml', `${PRES}.slideLayout+xml`)}${part('theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml')}${slides.map((_, i) => part(`slides/slide${i + 1}.xml`, `${PRES}.slide+xml`)).join('')}</Types>`;
  return createZip([{ name: '[Content_Types].xml', data: types }, ...files]);
}

const TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

function theme(look: { dark: string; accent: string }): string {
  const c = (n: string, v: string) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line = (w: number) => `<a:ln w="${w}">${fill}<a:prstDash val="solid"/></a:ln>`;
  const font = '<a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>';
  return `${XML}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="HiveMind"><a:themeElements><a:clrScheme name="HiveMind">${c('dk1', '1F2937')}${c('lt1', 'FFFFFF')}${c('dk2', look.dark)}${c('lt2', 'F3F6FA')}${c('accent1', look.accent)}${c('accent2', 'E3892B')}${c('accent3', '3FB950')}${c('accent4', 'DB61A2')}${c('accent5', 'A371F7')}${c('accent6', '39C5CF')}${c('hlink', '0563C1')}${c('folHlink', '954F72')}</a:clrScheme><a:fontScheme name="HiveMind"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme><a:fmtScheme name="HiveMind"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line(6350)}${line(12700)}${line(19050)}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}
