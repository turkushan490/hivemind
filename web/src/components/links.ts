// Clickable links in chat text: [text](url) and bare http(s) URLs, always opened in a new tab.

export type LinkPart = { text: string; href?: string };

/** Only web links are made clickable (no javascript:, data:, file: …). */
export const isWebUrl = (u: string) => /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u);

// A bare domain ("docs.comfy.org/changelog", "modeldrops.com/x") is a link too (opened as https).
const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]+)|(?<![\w@./:-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|ai|dev|app|co|nl|de|uk|eu|info|me|tv|gg|xyz|site|page|so|sh)(?:\/[^\s<>"'`]*)?)(?![\w@-])/gi;

/** Splits plain text into text and link parts; a bare URL loses trailing punctuation like "." or ")". */
export function linkParts(text: string): LinkPart[] {
  const out: LinkPart[] = [];
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const start = m.index!;
    let end = start + m[0].length;
    let label = m[1];
    let href = m[2];
    if (!href) {
      // "see https://x.com/a." / "(https://x.com/a)": the closing punctuation belongs to the sentence.
      href = (m[3] ?? m[4]).replace(/[.,;:!?'"]+$/, '');
      if (href.endsWith(')') && !href.includes('(')) href = href.slice(0, -1).replace(/[.,;:!?]+$/, '');
      end = start + href.length;
      label = href;
      if (!m[3]) href = `https://${href}`;
    }
    if (!isWebUrl(href)) continue;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: label, href });
    last = end;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** In rendered (already sanitized) HTML: web links open in a new tab, without access to this page. */
export function externalLinks(html: string): string {
  return html.replace(/<a ([^>]*?)>/gi, (tag, attrs: string) => {
    const href = attrs.match(/\bhref="([^"]*)"/i)?.[1];
    if (!href || !isWebUrl(href)) return tag;
    return `<a ${attrs.replace(/\s*\b(target|rel)="[^"]*"/gi, '')} target="_blank" rel="noopener noreferrer">`;
  });
}
