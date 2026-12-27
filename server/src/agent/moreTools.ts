// The chat agent's working tools on top of the project tools (like Claude Code's): read part of a file, grep, glob,
// fetch a web page, and look at a picture. Files: only inside the owner's own HiveMind projects (never an "outside"
// project that points at a host folder). Web: only public http(s) addresses, never the LAN or the host.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { User } from '../api/auth.js';
import { readOwnFile } from '../services/files.js';
import { isOutside, isTextPath, projectTree, readProjectFile, readProjectText } from '../services/projects.js';
import type { AgentTool, ChatPicture } from './chatAgent.js';
import { listChatFolder } from '../services/chatFolder.js';

type ProjectRow = { id: string; name: string };

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const PROJECT = { type: 'string', description: 'Project name or id' };
const str = (v: unknown, what: string): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new Error(`Give ${what}`);
  return s;
};

/** Lines `offset`… (1-based) of a text, at most `limit`, numbered like `cat -n`. */
export function sliceLines(text: string, offset = 1, limit = 400): string {
  const lines = text.split('\n');
  const from = Math.max(1, Math.floor(offset));
  const part = lines.slice(from - 1, from - 1 + Math.max(1, Math.min(2000, Math.floor(limit))));
  const out = part.map((l, i) => `${from + i}\t${l.slice(0, 2000)}`).join('\n');
  const rest = lines.length - (from - 1 + part.length);
  return `${out}${rest > 0 ? `\n… ${rest} more lines (read on with offset ${from + part.length})` : ''}`;
}

/** A glob ("**\/*.js", "src/*.css", "*.html") as a regex over project paths. */
export function globRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += `(?:${glob.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|')})`;
        i = end;
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  // A pattern without a folder matches the file name anywhere ("*.css" finds css/site.css).
  return new RegExp(glob.includes('/') ? `^${re}$` : `(?:^|/)${re}$`, 'i');
}

/** Whether an address is private, loopback, link-local or otherwise not the public internet. */
export function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return privateAddress(x.slice(7));
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb');
  }
  return true;
}

/** A URL the agent may fetch: http(s) on the public internet only (no LAN, no host, no container-internal names). */
export async function publicUrl(raw: string, resolve: (h: string) => Promise<string[]> = async (h) => (await lookup(h, { all: true })).map((r) => r.address)): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Not a valid web address');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) pages can be fetched');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes('.') || /\.(local|lan|internal|home|localdomain)$/.test(host) || host === 'localhost') throw new Error('Only public web pages can be fetched (not the local network)');
  const addrs = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[]);
  if (!addrs.length) throw new Error(`Could not find ${host}`);
  if (addrs.some(privateAddress)) throw new Error('Only public web pages can be fetched (not the local network)');
  return u;
}

/** Readable text of an HTML page: no scripts/styles, block tags as line breaks, entities decoded. */
export function pageText(html: string): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  // R239: the page itself, not its menus: 100 lines of "Main menu, Donate, Log in" came before the first word of a page.
  const plain = html.replace(/<(script|style|noscript|svg|head|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(plain)?.[1] ?? /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(plain)?.[1];
  const body = (main && main.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').length > 400 ? main : plain).replace(/<(nav|footer|aside|button|select)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<sup\b[^>]*class="[^"]*reference[\s\S]*?<\/sup>|<span\b[^>]*mw-editsection[\s\S]*?<\/span><\/span>|<li\b[^>]*interlanguage-link[\s\S]*?<\/li>/gi, '');
  const text = body
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, '\n')
    // A ">" inside quotes does not end a tag (Wikipedia keeps half its page in such attributes).
    .replace(/<\/?[a-z](?:[^>"']|"[^"]{0,60000}"|'[^']{0,60000}')*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { title, text };
}

/** R239: the parts of a long page that hold the words looked for, the best ones first in page order (at most ~8,000 characters). */
export function partsWith(text: string, find: string): string | undefined {
  const words = [...new Set(find.toLowerCase().match(/[\p{L}\p{N}.]{2,}/gu) ?? [])];
  if (!words.length) return undefined;
  const size = 900;
  const chunks: { at: number; text: string; score: number }[] = [];
  for (let at = 0; at < text.length; at += size) {
    const t = text.slice(at, at + size + 150);
    const low = t.toLowerCase();
    const score = words.filter((w) => low.includes(w)).length + (low.includes(find.toLowerCase()) ? words.length : 0);
    if (score) chunks.push({ at, text: t, score });
  }
  const best = chunks.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, 8).sort((a, b) => a.at - b.at);
  return best.length ? best.map((c) => `[…] ${c.text.trim()}`).join('\n') : undefined;
}

export function moreTools(o: {
  user: User;
  /** The chat whose own files look_at may read. */
  chatId?: string;
  chatPictures: ChatPicture[];
  project: (v: unknown) => ProjectRow;
  /** A vision model looks at pictures and answers a question about them (on the GPU, never the cloud). */
  lookAt?: (images: Buffer[], question: string, signal: AbortSignal) => Promise<string>;
  /** Fetch for fetch_page (tests pass a fake). */
  fetchPage?: (url: URL, signal: AbortSignal) => Promise<{ status: number; type: string; body: string; url: string }>;
  resolve?: (host: string) => Promise<string[]>;
}): AgentTool[] {
  const own = (v: unknown) => {
    const p = o.project(v);
    if (isOutside(p)) throw new Error('This tool only works in HiveMind projects, not in a linked outside folder');
    return p;
  };
  const textFiles = (p: ProjectRow) => projectTree(p).filter((f) => !(f as { dir?: boolean }).dir && isTextPath(f.path) && f.size < 2_000_000);

  const tools: AgentTool[] = [
    {
      def: fn(
        'read_lines',
        'Read part of a text file in a project: lines from offset (1 = first line), at most limit lines, numbered. Use it for big files instead of reading everything.',
        { project: PROJECT, path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
        ['project', 'path'],
      ),
      label: (a) => `Reading ${String(a.path ?? '')}${a.offset ? ` from line ${String(a.offset)}` : ''}`,
      run: async (a) => {
        const text = readProjectText(own(a.project), str(a.path, 'the file path'));
        if (text === undefined) throw new Error('Not a text file (or it does not exist)');
        return { text: sliceLines(text, Number(a.offset) || 1, Number(a.limit) || 400) };
      },
    },
    {
      def: fn(
        'search_files',
        'Search the text files of a project for a pattern (a regular expression, or plain text). Gives path:line: text for each hit. Optional glob limits which files (e.g. "*.js").',
        { project: PROJECT, pattern: { type: 'string' }, glob: { type: 'string' }, ignore_case: { type: 'boolean' } },
        ['project', 'pattern'],
      ),
      label: (a) => `Searching ${String(a.project ?? '')} for ${String(a.pattern ?? '')}`,
      run: async (a) => {
        const p = own(a.project);
        const pat = str(a.pattern, 'a pattern');
        const flags = a.ignore_case === false ? '' : 'i';
        let re: RegExp;
        try {
          re = new RegExp(pat, flags);
        } catch {
          re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
        }
        const only = typeof a.glob === 'string' && a.glob.trim() ? globRegex(a.glob.trim()) : undefined;
        const hits: string[] = [];
        for (const f of textFiles(p)) {
          if (only && !only.test(f.path)) continue;
          const text = readProjectText(p, f.path);
          if (!text) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && hits.length < 120; i++) if (re.test(lines[i])) hits.push(`${f.path}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
          if (hits.length >= 120) break;
        }
        return { text: hits.length ? `${hits.join('\n')}${hits.length >= 120 ? '\n… more hits (narrow the pattern or the glob)' : ''}` : `No match for ${pat}.` };
      },
    },
    {
      def: fn('find_files', 'Find files in a project by a glob pattern, e.g. "**/*.css", "images/*.png", "*.{js,ts}".', { project: PROJECT, pattern: { type: 'string' } }, ['project', 'pattern']),
      label: (a) => `Finding ${String(a.pattern ?? '')} in ${String(a.project ?? '')}`,
      run: async (a) => {
        const p = own(a.project);
        const re = globRegex(str(a.pattern, 'a glob pattern'));
        const found = projectTree(p).filter((f) => !(f as { dir?: boolean }).dir && re.test(f.path));
        return { text: found.length ? found.slice(0, 300).map((f) => `- ${f.path} (${f.size} bytes)`).join('\n') : 'No files match.' };
      },
    },
    {
      def: fn(
        'fetch_page',
        'Read a public web page (http/https): its title and text. Use it after search_web to read the best results. Long page: "find" = the words you look for ("release date", "price") gives only the parts around them; offset skips characters.',
        { url: { type: 'string' }, find: { type: 'string' }, offset: { type: 'number' } },
        ['url'],
      ),
      label: (a) => `Reading ${String(a.url ?? '').replace(/^https?:\/\//, '').slice(0, 60)}`,
      run: async (a, signal) => {
        let url = await publicUrl(str(a.url, 'the page address'), o.resolve);
        const get =
          o.fetchPage ??
          (async (u: URL, sig: AbortSignal) => {
            const res = await fetch(u, { signal: AbortSignal.any([sig, AbortSignal.timeout(20_000)]), redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (HiveMind page reader)', accept: 'text/html,text/plain,*/*' } });
            const loc = res.headers.get('location');
            const body = loc ? '' : (await res.text()).slice(0, 3_000_000);
            return { status: res.status, type: res.headers.get('content-type') ?? '', body, url: loc ? new URL(loc, u).toString() : u.toString() };
          });
        let r = await get(url, signal);
        // Follow a few redirects, each checked again (a public page may not send us to the LAN).
        for (let hops = 0; r.status >= 300 && r.status < 400 && hops < 4; hops++) {
          url = await publicUrl(r.url, o.resolve);
          r = await get(url, signal);
        }
        // R239: "403" told the AI nothing; it tried the same site again and again.
        if (r.status === 401 || r.status === 403 || r.status === 429) throw new Error(`${url.host} does not let programs read it (HTTP ${r.status}). Do not try this site again: read another site from the search results, or use what the search results themselves say.`);
        if (r.status === 404 || r.status === 410) throw new Error(`This page does not exist (HTTP ${r.status}). Never guess an address: use one from the search results.`);
        if (r.status >= 400) throw new Error(`The page answered HTTP ${r.status}`);
        if (!/text|html|json|xml/i.test(r.type) && r.type) throw new Error(`Not a text page (${r.type})`);
        const { title, text } = /html/i.test(r.type) || /<html|<body/i.test(r.body) ? pageText(r.body) : { title: '', text: r.body };
        const find = String(a.find ?? '').trim();
        if (find && text.length > 6000) {
          const parts = partsWith(text, find);
          if (parts) return { text: `${title ? `# ${title}\n` : ''}${url.toString()}\n\nThe start:\n${text.slice(0, 1500)}\n\nThe parts about "${find}":\n${parts}`, link: url.toString() };
        }
        const from = Math.max(0, Number(a.offset) || 0);
        const part = text.slice(from, from + 12_000);
        const more = text.length > from + 12_000 ? `\n… ${text.length - from - 12_000} more characters (offset ${from + 12_000})` : '';
        return { text: `${title ? `# ${title}\n` : ''}${url.toString()}\n\n${part}${more}`, link: url.toString() };
      },
    },
  ];
  if (o.lookAt) {
    const lookAt = o.lookAt;
    /** Image files in this chat's own folder (screenshots of pages, uploads). */
    const chatImages = () => (o.chatId ? listChatFolder(o.chatId).map((f) => f.path).filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f)) : []);
    tools.push({
      def: fn(
        'look_at',
        'Look at a picture yourself and get an answer about it: a picture made in this chat (picture = its number), a screenshot or picture in the own files of this chat (path = its name or chats/… path), or an image file in a project (project + path). Ask a concrete question ("is the cat orange?", "what is wrong with this sprite?").',
        { question: { type: 'string' }, picture: { type: 'number' }, project: PROJECT, path: { type: 'string' } },
        ['question'],
      ),
      label: (a) => `Looking at ${a.picture ? `picture ${String(a.picture)}` : String(a.path ?? 'the picture')}`,
      run: async (a, signal) => {
        const q = str(a.question, 'a question about the picture');
        let img: Buffer;
        if (a.picture !== undefined && a.picture !== null && a.picture !== '') {
          const pic = o.chatPictures.find((x) => x.n === Number(a.picture));
          if (!pic) {
            const files = chatImages();
            throw new Error(`There is no picture ${String(a.picture)}: this chat made ${o.chatPictures.length}.${files.length ? ` Pictures and screenshots in the chat's own files (use path): ${files.slice(0, 12).join(', ')}` : ''}`);
          }
          img = readOwnFile(o.user, pic.path, { run: true });
        } else {
          const path = str(a.path, 'the picture number or the image path');
          if (!/\.(png|jpe?g|webp|gif)$/i.test(path)) throw new Error('Only png, jpg, webp or gif pictures');
          const mine = chatImages().find((f) => f === path || f.split('/').pop() === path.split('/').pop());
          img = mine && (!a.project || path.startsWith('chats/') || String(a.project).startsWith('chats/')) ? readOwnFile(o.user, mine, { run: true }) : readProjectFile(own(a.project), path);
        }
        return { text: await lookAt([img], q, signal) };
      },
    });
  }
  return tools;
}
