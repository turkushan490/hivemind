// R177: a web answer names the pages it was built on. The pages the tools really opened this turn are known to code; a
// small model answered "Node 24 is the LTS" and named none of them (agent test, 2026-12-24), so code adds them.

/** Tools that open a web page and give its address as their link (r175 adds open_pages / use_page). */
export const PAGE_TOOLS = new Set(['fetch_page', 'open_pages', 'use_page']);

/** The addresses one page tool opened: its link, plus the list open_pages gives of all pages it opened. */
export function pagesFrom(r: { text: string; link?: string }): string[] {
  const at = r.text.lastIndexOf('Pages to name as links');
  const listed = at >= 0 ? (r.text.slice(at).match(/https?:\/\/[^\s)"'<>\]]+/gi) ?? []) : [];
  return [...new Set([...(r.link ? [r.link] : []), ...listed])];
}

const bare =(u: string) => u.trim().replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[#?].*$/, '').replace(/[/.,)]+$/, '').toLowerCase();

/** The opened pages the answer does not name yet (none when it already names one of them). */
export function missingSources(answer: string, opened: string[]): string[] {
  const pages = [...new Set(opened.filter((u) => /^https?:\/\//i.test(u)))];
  if (!pages.length) return [];
  const said = (answer.match(/(?:https?:\/\/|www\.)[^\s)"'<>\]]+/gi) ?? []).map(bare);
  if (pages.some((p) => said.includes(bare(p)))) return [];
  return pages.slice(0, 3);
}

/** The answer with a sources line for the opened pages it does not name. */
export function withSources(answer: string, opened: string[], dutch = false): string {
  const add = missingSources(answer, opened);
  if (!add.length) return answer;
  return `${answer.trimEnd()}${answer.trim() ? '\n\n' : ''}${dutch ? 'Bronnen' : 'Sources'}: ${add.join(' · ')}`;
}
