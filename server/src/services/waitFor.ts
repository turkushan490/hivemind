// R294: wait_for: what a chat waits for (a page, a file, a workflow run). It looks now and then from the plan list
// (chatPlans.ts), costs no model and survives a restart; when it happened the chat goes on with its own note.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { User } from '../api/auth.js';
import { pageText, publicUrl } from '../agent/moreTools.js';
import { listChatFolder } from './chatFolder.js';
import type { Plan } from './chatPlans.js';
import { safePath } from './files.js';
import { findProject, readProjectFile } from './projects.js';
import { chatJobIds } from '../agent/workflowTools.js';
import { getJob, jobView } from './robotJobs.js';

export interface WaitData {
  what: 'page' | 'file' | 'job';
  /** The page address, the file name or the id of the run. */
  on: string;
  /** Only when these words are there (page and text files). */
  words?: string;
  project?: string;
  /** How it was at the start: the lines of the page, or the fingerprint of the file. */
  lines?: string[];
  mark?: string;
  /** Minutes between two looks, and when it gives up (ms). */
  every: number;
  until: number;
  happened?: 'yes' | 'late';
}

const clean = (t: string) => t.replace(/\s+/g, ' ').trim();
/** The text of a public page now; every step of a redirect is checked again. */
export async function readPage(raw: string, signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<string> {
  let url = await publicUrl(raw);
  for (let hops = 0; hops < 5; hops++) {
    const r = await fetch(url, { signal, redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (HiveMind page reader)', accept: 'text/html,text/plain,*/*' } });
    const to = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && to) {
      url = await publicUrl(new URL(to, url).toString());
      continue;
    }
    if (r.status === 401 || r.status === 403 || r.status === 429) throw new Error(`${url.host} does not let programs read it (HTTP ${r.status})`);
    if (r.status >= 400) throw new Error(`the page answered HTTP ${r.status}`);
    const body = (await r.text()).slice(0, 2_000_000);
    return /html/i.test(r.headers.get('content-type') ?? '') || /<html|<body/i.test(body) ? pageText(body).text : body;
  }
  throw new Error('the page sends you around in a circle');
}
/** Tests pass a stand-in for the web. */
export const waitDeps = { page: readPage, pause: 3000 };

const linesOf = (t: string) => [...new Set(t.split('\n').map(clean).filter((l) => l.length > 2))].slice(0, 1500).map((l) => l.slice(0, 300));
const hasWords = (t: string, words: string) => clean(t).toLowerCase().includes(clean(words).toLowerCase());
const TEXT = /\.(txt|md|csv|tsv|json|log|html?|xml|ya?ml|js|ts|css|py)$/i;

function fileNow(user: User, chatId: string, w: Pick<WaitData, 'on' | 'project'>): Buffer | undefined {
  try {
    if (w.project) return readProjectFile(findProject(user, w.project), w.on);
    const f = listChatFolder(chatId).find((x) => x.name.toLowerCase() === w.on.toLowerCase() || x.path === w.on);
    return f && readFileSync(safePath(f.path));
  } catch {
    return undefined;
  }
}
const markOf = (b: Buffer | undefined) => (b ? createHash('sha256').update(b).digest('hex') : '');
const OVER = /^(done|failed|cancelled)$/;
/** The status of a run this chat started. */
function jobNow(user: User, chatId: string, id: string, hidden: boolean): string | undefined {
  const j = chatJobIds(user.id, chatId, 'chat', hidden).includes(id) ? getJob(user.id, id) : undefined;
  return j && jobView(j).status;
}

/** How it is now. Throws when there is nothing to wait for (a page that cannot be read, an unknown run, words that are there already). */
export async function startWait(user: User, chatId: string, w: Omit<WaitData, 'lines' | 'mark'>, hidden = false): Promise<WaitData> {
  if (w.what === 'page') {
    const first = await waitDeps.page(w.on);
    if (w.words) {
      if (hasWords(first, w.words)) throw new Error(`"${w.words}" is on the page already: no need to wait`);
      return w;
    }
    // Lines that differ between two looks right after each other (a clock, an advert) do not count.
    await new Promise((r) => setTimeout(r, waitDeps.pause));
    const again = new Set(linesOf(await waitDeps.page(w.on)));
    const lines = linesOf(first);
    return { ...w, lines: [...lines.filter((l) => again.has(l)), ...lines.filter((l) => !again.has(l)).map((l) => `~${l}`)] };
  }
  if (w.what === 'job') {
    const j = jobNow(user, chatId, w.on, hidden);
    if (!j) throw new Error(`There is no run "${w.on}" of this chat. Use the id that run_workflow gave`);
    if (OVER.test(j)) throw new Error(`That run is over already (${j}): look at it with workflow_status`);
    return w;
  }
  const now = fileNow(user, chatId, w);
  if (w.words && now && hasWords(now.toString('utf8'), w.words)) throw new Error(`"${w.words}" is in ${w.on} already: no need to wait`);
  return { ...w, mark: markOf(now) };
}

/** Has it happened? What happened, in words for the chat; undefined: not yet. */
export async function checkWait(user: User, p: Plan): Promise<string | undefined> {
  const w = p.data as unknown as WaitData;
  if (w.what === 'job') {
    const j = jobNow(user, p.chatId, w.on, p.hidden);
    return !j ? `The run ${w.on} is no longer there.` : OVER.test(j) ? `The run ${w.on} is over: ${j}. See it with workflow_status.` : undefined;
  }
  if (w.what === 'file') {
    const now = fileNow(user, p.chatId, w);
    if (w.words) return now && TEXT.test(w.on) && hasWords(now.toString('utf8'), w.words) ? `"${w.words}" is in ${w.on} now.` : undefined;
    return markOf(now) === (w.mark ?? '') ? undefined : !now ? `${w.on} is gone.` : w.mark ? `${w.on} has changed.` : `${w.on} is there now.`;
  }
  const text = await waitDeps.page(w.on);
  if (w.words) return hasWords(text, w.words) ? `"${w.words}" is on ${w.on} now.` : undefined;
  const old = new Set((w.lines ?? []).map((l) => l.replace(/^~/, '')));
  const steady = (w.lines ?? []).filter((l) => !l.startsWith('~'));
  const now = linesOf(text);
  const have = new Set(now);
  const gone = steady.filter((l) => !have.has(l));
  // A line that always changes takes the place of another one like it: only more new lines than those count.
  const moving = (w.lines?.length ?? 0) - steady.length;
  const fresh = now.filter((l) => !old.has(l));
  if (!gone.length && fresh.length <= moving) return undefined;
  // Not the lines themselves: this goes into a message, and what a page says must never read as the user's own words.
  return `${w.on} has changed (${fresh.length} new lines, ${gone.length} gone). Read it with fetch_page.`;
}
