// The tools the chat agent can call: make projects, write/read files in them, copy chat pictures and files into them, make
// workflows, and hand the user links. Everything goes through the same project/file services the Projects page uses,
// so the agent can never reach outside the owner's own projects.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { ChatEvent, Chat } from '@hivemind/shared';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { listChatFolder, saveInChatFolder } from '../services/chatFolder.js';
import { readOwnFile, safePath, writeUnique } from '../services/files.js';
import { webBrowserSettings } from '../services/webBrowser.js';
import { browserTools } from './browserTools.js';
import { referenceAt } from './referencePics.js';
import { vaultTools } from './vaultTools.js';
import { ownChatReadTools } from './crossChatTools.js';
import { workflowTools } from './workflowTools.js';
import { createProject, findProject, listProjects, projectTree, readProjectFile, readProjectText, recordChanges, siteUrl, writeProjectFile } from '../services/projects.js';
import type { AgentTool, ChatPicture, WorkflowDesign } from './chatAgent.js';
import { madeBefore, sameText } from './answerText.js';
import { closestLines, OldTextMissing } from './closestLines.js';
import { linesAbout, type ProjectNow } from './projectNow.js';
import { redactSecrets } from '../services/vault.js';
import { boxTools } from './boxTools.js';
import { comfyFor, makeTools } from './makeTools.js';
import { jobTools } from './jobTools.js';
import { skillRunTool } from './skillRun.js';
import { moreMakeTools } from './moreMakeTools.js';
import { planTools } from './planTools.js';
import { workTools } from './workTools.js';
import { moreTools } from './moreTools.js';
import { readBest, rememberHits } from './searchRead.js';
import { candidateKey } from './loraDownload.js';
import { candidateText, downloadAsked, offerButtons, offerQuestion, parseLoraLink, pickCandidate, rememberCandidates } from './loraFind.js';
import { skillTools } from './skillTools.js';
import { readAloudTools } from './readAloudTool.js';
import { messagesOfAnyChat } from '../services/hivebotChatStore.js';
import { changeOffice, excelName, isOffice, isVersionOf, makeOffice, officeText, realName } from '../services/officeFile.js';
import { docText, isDoc } from '../services/docText.js';
import { CHARTS, type BookOptions, type ChartKind } from '../services/workbook.js';

const str = (v: unknown, what: string): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new Error(`Give ${what}`);
  return s;
};

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const PROJECT = { type: 'string', description: 'Project name or id' };

/** R290: what a workbook can get next to its rows (make_chat_file and change_chat_file). */
const BOOK_FIELDS = {
  total: { type: 'boolean', description: 'Excel: true = add a Total row; code writes the sums' },
  formulas: { type: 'object', description: 'Excel, only for real formulas: {"D2:D9": "=B2*C2"} (filled down)' },
  formats: { type: 'object', description: 'Excel, per column: {"Cost": "euro"} (euro, dollar, percent, number, integer, date, text)' },
  header_color: { type: 'string', description: 'Excel: colour of the header row, e.g. blue' },
  chart: { type: 'string', enum: [...CHARTS], description: 'Excel: a real chart of the number columns next to the table; code draws it' },
};
const filled = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? (v as Record<string, unknown>) : undefined);
const bookOptions = (a: Record<string, unknown>): BookOptions => ({
  ...(a.total === true && { total: true }),
  ...(filled(a.formulas) && { formulas: filled(a.formulas) }),
  ...(filled(a.formats) && { formats: filled(a.formats) }),
  ...(typeof a.header_color === 'string' && a.header_color.trim() && { headerColor: a.header_color }),
  ...(CHARTS.includes(a.chart as ChartKind) && { chart: a.chart as ChartKind }),
});
/** Text cannot be added to or changed inside a workbook, a document or a picture. */
const textOnly = (path: string) => {
  realName(path);
  if (isOffice(path)) throw new Error(`${path} is not a text file. Write it again as a whole with write_file (rows for .xlsx, Markdown for .docx and .pdf).`);
};

/** R38: the name of the project a chat's pictures go into when none was named: from the chat's title. */
export const chatProjectName = (title: string | undefined) => (title ?? '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Chat pictures';

export function chatTools(o: {
  user: User;
  chat: Chat;
  model: string;
  chatPictures: ChatPicture[];
  /** R180: a HiveBot chat: whether HiveBot is unlocked right now (asked at every call). */
  hivebotUnlocked?: () => boolean;
  /** R298: models of a saved workflow that are not there any more. */
  workflowTrouble?: (ownerId: string, graph: import('@hivemind/shared').CanvasGraph, lock: 'locked' | 'unlocked') => Promise<string[]>;
  designWorkflow?: (x: { ownerId: string; modelId: string; message: string; signal: AbortSignal; current?: import('@hivemind/shared').CanvasGraph; lock?: 'locked' | 'unlocked'; repairOf?: string }) => Promise<WorkflowDesign>;
  /** A vision model looks at the test screenshots and lists what looks wrong (test_site). */
  reviewShots?: (shots: { name: string; data: Buffer }[], what: string, signal: AbortSignal) => Promise<string>;
  /** A vision model answers a question about pictures (look_at). */
  lookAt?: (images: Buffer[], question: string, signal: AbortSignal) => Promise<string>;
  /** The coding model writes one whole file from a task (write_code); the fast step model plans, looks and tests. */
  writeCode?: { model: () => string | undefined; write: (prompt: string, signal: AbortSignal) => Promise<string> };
  /** Search the open web (titles, links, snippets) so the agent can look things up and find reference images. */
  searchWeb?: (query: string, signal: AbortSignal) => Promise<{ title: string; url: string; snippet: string }[]>;
  /** Find a LoRA for a subject on Civitai/Hugging Face and install it into ComfyUI (via LoRA Manager when needed). */
  /** The projects this request may open (named, attached or worked on in this chat); undefined: all. */
  scope?: import('./chatAgent.js').ProjectScope;
  /** R150: `candidate`: install exactly this one (a found one or a link); `skip`: what failed earlier this turn. */
  installLora?: (x: { subject: string; family?: import('./picturePlan.js').Family; candidate?: import('./loraDownload.js').LoraCandidate; skip?: Set<string>; signal: AbortSignal }) => Promise<import('./loraDownload.js').DownloadedLora | undefined>;
  /** R150: search Civitai / Hugging Face (nothing is downloaded), and read a LoRA link. */
  loraSearch?: {
    find(x: { subject: string; family?: import('./picturePlan.js').Family; signal: AbortSignal }): Promise<{ list: import('./loraFind.js').FoundLora[]; family: import('./picturePlan.js').Family; tried: string[]; errors: string[] }>;
    fromLink(link: string, signal: AbortSignal): Promise<import('./loraDownload.js').LoraCandidate>;
  };
  /**
   * R38: what the picture check said about a chat picture (true passed, false failed, undefined not checked) and how
   * many pictures the user asked for in total: copy_chat_picture copies only good ones, never more than that.
   */
  /** R197: a card shown while the tool still runs (the live workflow). */
  onEvent?: (e: ChatEvent) => void;
  pictureInfo?: { ok(n: number): boolean | undefined; wanted(): number | undefined };
}): AgentTool[] {
  const { chat } = o;
  // R65: the tools act through this chat: an unlocked chat sees and makes hidden projects, a locked one never sees them.
  const user = { ...o.user, space: chat.lock === 'unlocked' ? ('unlocked' as const) : ('locked' as const) };
  let siteLooks = 0;
  // R288: the files make_chat_file made this turn: the same one again gives its link, not a second file.
  const chatMade: { name: string; content: string; rel: string }[] = [];
  // Projects made in this turn are in scope too.
  const made = new Set<string>();
  const inScope = (p: { id: string; name: string }) => !o.scope || made.has(p.id) || projectInScope(p, o.scope);
  // Models copy what they saw earlier: a name, an id, a site link (/api/projects/site/<id>/…) or an old preview link.
  const find = (raw: string) => {
    try {
      return findProject(user, raw);
    } catch (e) {
      const id = raw.replace(/^.*\/api\/projects\/(?:preview|site)\//, '').split(/[./]/)[0];
      if (id && id !== raw) return findProject(user, id);
      throw e;
    }
  };
  // R38: a project name the model made up ("HiveMind") is not a dead end: the one project of this request is used, or —
  // for copying pictures — the chat's own project is made first.
  const project = (v: unknown, opts: { create?: boolean; write?: boolean } = {}) => {
    const p = projectFor(v, opts);
    // R65: an unlocked chat's work stays private: it writes only into hidden projects (made by an unlocked chat).
    if (opts.write && chat.lock === 'unlocked' && !(p as { hidden?: number | null }).hidden)
      throw new Error(`"${p.name}" is a normal project, and this chat is unlocked: its work stays private, so it may not write there. Make a new project with create_project (it is private to unlocked mode) and work in that one.`);
    return p;
  };
  const projectFor = (v: unknown, opts: { create?: boolean } = {}) => {
    const raw = str(v, 'the project name');
    let p: ReturnType<typeof findProject>;
    try {
      p = find(raw);
    } catch (e) {
      const mine = listProjects(user).filter(inScope);
      if (mine.length === 1) p = findProject(user, mine[0].id);
      else if (!mine.length && opts.create) {
        const name = chatProjectName(chat.title);
        let made1: { id: string };
        try {
          made1 = createProject(user, name, { origin: 'chat', chatId: chat.id });
        } catch {
          made1 = findProject(user, name);
        }
        made.add(made1.id);
        p = findProject(user, made1.id);
      } else if (mine.length > 1) throw new Error(`Project "${raw}" not found. The projects of this request: ${mine.map((x) => `${x.name} (id ${x.id})`).join(', ')} — use one of them.`);
      else throw e;
    }
    if (!inScope(p))
      throw new Error(`"${p.name}" is another project — not part of this request (the user did not name or attach it). Work only in the project of this request (create_project for a new one); ask the user if you really need another project.`);
    return p;
  };
  const record = (projectId: string, change: Parameters<typeof recordChanges>[1][number]) => {
    try {
      recordChanges(projectId, [change], `chat: ${chat.title}`.slice(0, 80));
    } catch {
      /* history is a nice-to-have */
    }
  };

  /** R290: a workbook, Word file or PDF for the user: really that type, opened again to check it. */
  const makeRealFile = async (name: string, content: string, opts: BookOptions): Promise<Awaited<ReturnType<AgentTool['run']>>> => {
    const { chatFileName, saveInChatFolder } = await import('../services/chatFolder.js');
    const clean = chatFileName(name);
    const file = await makeOffice(clean, content, opts);
    const key = `${content}\n${JSON.stringify(opts)}`;
    const mine = listChatFolder(chat.id).filter((f) => f.path.includes('/made/') && f.name.replace(/ \(\d+\)(?=\.[^.]*$)/, '') === clean);
    const textOf = (path: string) => {
      try {
        return officeText(clean, readFileSync(safePath(path)));
      } catch {
        return undefined; // text under this name, made before R290
      }
    };
    const linkTo = (rel: string) => `[${rel.split('/').pop()}](${chatFileLink(rel)})`;
    const before = madeBefore(chatMade, clean, key);
    const same = before?.how === 'same' ? before.file.rel : mine.find((f) => textOf(f.path) === file.text)?.path;
    if (same) return { text: `${same.split('/').pop()} is already there with exactly this content: nothing was made again. Its link: ${linkTo(same)}. Do not make it again, also not under another name: go on with what is still open, or write the answer.`, link: chatFileLink(same), again: true };
    // Another version of a file that is there goes into that file and keeps its look; another table with that name does not.
    let old = before?.file.rel;
    for (const f of old ? [] : mine) if (await isVersionOf(clean, readFileSync(safePath(f.path)), content)) old ??= f.path;
    if (old) {
      const next = await makeOffice(clean, content, opts, readFileSync(safePath(old)));
      writeFileSync(safePath(old), next.data);
      if (before) before.file.content = key;
      else chatMade.push({ name: clean, content: key, rel: old });
      return { text: `Put the new version in ${old.split('/').pop()}, the file that was there (still one file).\n${next.said}\nLink: ${linkTo(old)}`, link: chatFileLink(old) };
    }
    const rel = saveInChatFolder(o.user.id, chat, clean, file.data, { sub: 'made' });
    chatMade.push({ name: clean, content: key, rel });
    return { text: `Made ${rel.split('/').pop()} in this chat (Chat files), a real ${clean.split('.').pop()} file, opened again and checked.\n${file.said}\nThe user sees it under your answer with a Download button. If you also link it, write exactly: ${linkTo(rel)}`, link: chatFileLink(rel) };
  };

  const tools: AgentTool[] = [
    {
      def: fn('list_projects', "List the user's projects (name and id).", {}, []),
      label: () => 'Looking at your projects',
      run: async () => {
        const all = listProjects(user);
        // "Give me a list of all the projects we made with Comfy": a question about the projects lists them all, with
        // how many pictures each holds (it said "no projects made with Comfy" while gengar-site existed, 2026-12-11).
        const asksList = !!o.scope && /\b(list|all|which|what|show)\b[^.?!\n]{0,60}\bprojects?\b|\bprojects?\b[^.?!\n]{0,40}\b(we|i|you) (made|have|did)\b/i.test(o.scope.text.slice(0, 2000));
        const list = asksList ? all : all.filter(inScope);
        const pics = (p: { id: string }) => {
          try {
            return projectTree(p).filter((f) => /\.(png|jpe?g|webp)$/i.test(f.path)).length;
          } catch {
            return 0;
          }
        };
        if (asksList)
          return { text: list.length ? list.map((p) => `- ${p.name} (id ${p.id})${pics(p) ? ` — ${pics(p)} picture${pics(p) > 1 ? 's' : ''} (made with ComfyUI)` : ''}`).join('\n') : 'No projects yet.' };
        const others = all.length - list.length;
        return {
          text: `${list.length ? list.map((p) => `- ${p.name} (id ${p.id})`).join('\n') : 'No project belongs to this request yet (create_project for a new one).'}${others ? `\n(${others} other project${others > 1 ? 's are' : ' is'} not shown: not part of this request — open one only when the user names it.)` : ''}`,
        };
      },
    },
    {
      def: fn(
        'create_project',
        'Create a new project (a folder on the Projects page). Use it when the user wants a project, website, app or files kept. Returns the project id.',
        { name: { type: 'string' }, description: { type: 'string' } },
        ['name'],
      ),
      label: (a) => `Creating project ${String(a.name ?? '')}`,
      run: async (a) => {
        let name = str(a.name, 'a project name');
        // Same name again: reuse it instead of making a second one.
        try {
          const existing = findProject(user, name);
          // R255: but never the work of another chat: a shopping list was written over the savings app of another chat.
          if (!inScope(existing)) {
            const taken = new Set(listProjects(user).map((p) => p.name.toLowerCase()));
            for (let n = 2; ; n++)
              if (!taken.has(`${name} ${n}`.toLowerCase())) {
                name = `${name} ${n}`;
                break;
              }
            throw new Error('new');
          }
          made.add(existing.id);
          return { text: `Project "${existing.name}" already exists (id ${existing.id}); use it.`, link: '/?tab=projects' };
        } catch {
          /* new */
        }
        // R81: a project the agent makes on its own goes under "Chat-made projects"; one the user asked for is theirs.
        const p = createProject(user, name, { ...(typeof a.description === 'string' && { description: a.description }), origin: o.scope?.asked ? 'user' : 'chat', chatId: chat.id });
        made.add(p.id);
        return { text: `Created project "${p.name}" (id ${p.id}).`, link: '/?tab=projects' };
      },
    },
    {
      def: fn('list_files', 'List the files in a project.', { project: PROJECT }, ['project']),
      label: (a) => `Looking in ${String(a.project ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const files = projectTree(p).filter((f) => !(f as { dir?: boolean }).dir);
        return { text: files.length ? files.slice(0, 300).map((f) => `- ${f.path}`).join('\n') : 'The project is empty.' };
      },
    },
    {
      def: fn('read_file', 'Read a text file from a project.', { project: PROJECT, path: { type: 'string' } }, ['project', 'path']),
      label: (a) => `Reading ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const path = str(a.path, 'the file path');
        if (isDoc(path)) return { text: (await docText(path, readProjectFile(p, path), 20_000)).slice(0, 20_000) };
        const text = readProjectText(p, path);
        if (text === undefined) throw new Error('Not a text file (or it does not exist)');
        return { text: text.slice(0, 20000) };
      },
    },
    {
      def: fn(
        'write_file',
        'Write a WHOLE text file into a project (made or replaced; folders are made). Only for NEW content: to move or copy files that already exist (another project, chat pictures) use copy_files / copy_chat_picture — never type an existing file out again. The content becomes the entire file — to change only a part of an existing file use replace_in_file instead. Keep one call SHORT (at most about 150 lines): write a big file as a first part here and add the rest with append_file calls, so the user sees progress. For websites write index.html, style.css, script.js… with working content. A .xlsx (rows as CSV), .docx or .pdf (Markdown) becomes a real file; other binary types cannot be made.',
        {
          project: PROJECT,
          path: { type: 'string', description: 'e.g. index.html or css/style.css' },
          content: { type: 'string' },
          overwrite: { type: 'boolean', description: 'Only when you really mean to replace an existing file with much shorter content' },
        },
        ['project', 'path', 'content'],
      ),
      label: (a) => `Writing ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project, { write: true });
        const path = realName(str(a.path, 'the file path'));
        const content = typeof a.content === 'string' ? a.content : String(a.content ?? '');
        // R290: never text under the name of a workbook or a document: the real file.
        if (isOffice(path)) {
          const file = await makeOffice(path.split(/[\\/]/).pop()!, content);
          const change = writeProjectFile(p, path, file.data, { byBlock: true });
          record(p.id, change);
          return { text: `Wrote ${change.path} (${change.status}), a real ${path.split('.').pop()} file, opened again and checked.\n${file.said}\nLink: ${siteUrl(p.id, change.path)}`, link: siteUrl(p.id, change.path) };
        }
        // A snippet written over a whole file (to "change one line") wipes the rest of it: refuse and point at replace_in_file.
        const old = readProjectText(p, path);
        if (old && a.overwrite !== true && old.length >= 1000 && content.length < old.length * 0.2)
          throw new Error(
            `This would replace all of ${path} (${old.length} characters) with only ${content.length} characters and delete the rest. To change a part of it use replace_in_file (exact old text → new text). Only if you really want the whole file to become this short text, call write_file again with "overwrite": true.`,
          );
        const change = writeProjectFile(p, path, content, { byBlock: true });
        record(p.id, change);
        return { text: `Wrote ${change.path} (${change.status}). Link: ${siteUrl(p.id, change.path)}`, link: siteUrl(p.id, change.path) };
      },
    },
    {
      def: fn(
        'append_file',
        'Add text to the end of a file in a project (made if missing). Use it to write a big file in parts of at most about 150 lines after a first write_file.',
        { project: PROJECT, path: { type: 'string', description: 'e.g. index.html' }, content: { type: 'string' } },
        ['project', 'path', 'content'],
      ),
      label: (a) => `Adding to ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project, { write: true });
        const path = str(a.path, 'the file path');
        textOnly(path);
        const add = typeof a.content === 'string' ? a.content : String(a.content ?? '');
        const old = readProjectText(p, path) ?? '';
        const all = old && !old.endsWith('\n') && !add.startsWith('\n') ? `${old}\n${add}` : old + add;
        const change = writeProjectFile(p, path, all, { byBlock: true });
        record(p.id, change);
        return { text: `Added ${add.split('\n').length} lines to ${change.path} (now ${all.split('\n').length} lines). Link: ${siteUrl(p.id, change.path)}`, link: siteUrl(p.id, change.path) };
      },
    },
    {
      def: fn(
        'replace_in_file',
        'Change a part of an existing text file in a project: the exact old text becomes the new text, the rest of the file stays as it is. Read the file first and copy the old text exactly (a few whole lines). Use this for small changes (an image src, colours, a line of code) instead of rewriting the file.',
        {
          project: PROJECT,
          path: { type: 'string', description: 'e.g. index.html' },
          find: { type: 'string', description: 'The exact text that is in the file now' },
          replace: { type: 'string', description: 'The text to put in its place (empty deletes it)' },
          all: { type: 'boolean', description: 'Replace every place it occurs (default: it must occur once)' },
        },
        ['project', 'path', 'find', 'replace'],
      ),
      label: (a) => `Changing ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project, { write: true });
        const path = str(a.path, 'the file path');
        textOnly(path);
        let find = str(a.find, 'the old text');
        let repl = typeof a.replace === 'string' ? a.replace : String(a.replace ?? '');
        const old = readProjectText(p, path);
        if (old === undefined) throw new Error(`${path} is not a text file in this project (or it does not exist)`);
        // A file made on Windows ends its lines with CRLF, a model never writes that: several lines could never match.
        if (!old.includes(find) && old.includes('\r\n') && old.includes(find.replace(/\r?\n/g, '\r\n'))) {
          find = find.replace(/\r?\n/g, '\r\n');
          repl = repl.replace(/\r?\n/g, '\r\n');
        }
        const count = old.split(find).length - 1;
        if (!count) throw new OldTextMissing(path, closestLines(old, find), old.length <= 6000 ? old : linesAbout(old, `${find} ${repl}`, 5000));
        if (count > 1 && a.all !== true) throw new Error(`That old text occurs ${count} times in ${path}: give more lines around it so it occurs once, or set "all": true.`);
        const next = a.all === true ? old.split(find).join(repl) : old.replace(find, () => repl);
        const change = writeProjectFile(p, path, next, { byBlock: true });
        record(p.id, change);
        return { text: `Changed ${count} place${count > 1 ? 's' : ''} in ${change.path} (now ${next.split('\n').length} lines). Link: ${siteUrl(p.id, change.path)}`, link: siteUrl(p.id, change.path) };
      },
    },
    ...(o.writeCode
      ? [
          {
            def: fn(
              'write_code',
              'Hand one code file to the CODING model: it writes the WHOLE file (a new file, or the current file changed the way you ask) and saves it. Use it for every HTML, CSS, JavaScript or other code file — you plan, look around and test, the coder writes. In "task" say exactly what the file must contain or what to change, and paste the test problems it must fix.',
              { project: PROJECT, path: { type: 'string', description: 'e.g. index.html or js/game.js' }, task: { type: 'string', description: 'What the file must be / what to change' } },
              ['project', 'path', 'task'],
            ),
            label: (a: Record<string, unknown>) => `${(o.writeCode!.model() ?? 'coder').split('/').pop()} writes ${String(a.path ?? '')} (the coding model writes every code file)`,
            run: async (a: Record<string, unknown>, signal: AbortSignal) => {
              const p = project(a.project, { write: true });
              const path = str(a.path, 'the file path');
              textOnly(path);
              const task = str(a.task, 'the task');
              const old = readProjectText(p, path);
              const files = projectTree(p).map((f) => f.path).slice(0, 60).join(', ');
              const prompt = `Project "${p.name}" has these files: ${files}\nWrite the file: ${path}\n${old ? `Its current content (keep what works, change what the task says):\n${old.slice(0, 40000)}` : 'It is a new file.'}\n\nTask: ${task}`;
              let code = (await o.writeCode!.write(prompt, signal)).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
              const fence = /^```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(code);
              if (fence) code = fence[1];
              if (!code.trim()) throw new Error('The coding model gave back nothing — try again with a clearer task');
              if (old && old.length >= 1000 && code.length < old.length * 0.2) throw new Error(`The coding model returned only a small part of ${path} (${code.length} of ${old.length} characters): ask again and say it must return the WHOLE file`);
              const change = writeProjectFile(p, path, code.endsWith('\n') ? code : `${code}\n`, { byBlock: true });
              record(p.id, change);
              return { text: `The coding model wrote ${change.path} (${code.split('\n').length} lines, ${change.status}). Test it with test_site. Link: ${siteUrl(p.id, change.path)}`, link: siteUrl(p.id, change.path) };
            },
          } satisfies AgentTool,
        ]
      : []),
    {
      def: fn(
        'test_site',
        'Open a website project in a real browser and test it like a visitor: every page at desktop and phone width, every menu link and button clicked, a canvas game played (start, arrow keys, space, mouse), console errors, files and images that do not load, a top bar that is too big or covers sections — and a vision model looks at the screenshots. ALWAYS run it after you made or changed a website or game, fix every problem it reports (replace_in_file), and run it again until it passes. Only tell the user what this test really found.',
        { project: PROJECT, page: { type: 'string', description: 'The page to start on (default index.html)' }, what: { type: 'string', description: 'What the site should do, e.g. "fan page with a menu; game.html is a game where you catch falling berries"' } },
        ['project'],
      ),
      label: (a) => `Testing ${String(a.project ?? '')} in a browser`,
      run: async (a, signal) => {
        const p = project(a.project);
        const { inspectSite, serveDir } = await import('../services/browser.js');
        const { rootOf } = await import('../services/projects.js');
        // Every failure says which step failed and why (it used to show only "Testing GengarSite in a browser ✕").
        const step = async <T,>(what: string, f: () => Promise<T>): Promise<T> => {
          try {
            return await f();
          } catch (e) {
            if (signal.aborted) throw e;
            throw new Error(`The browser test could not ${what}: ${reasonOf(e)}`);
          }
        };
        const page = (typeof a.page === 'string' && a.page.trim() ? a.page.trim() : 'index.html').replace(/^\/+/, '');
        if (!projectTree(p).some((f) => f.path === page)) throw new Error(`The browser test could not start: ${p.name} has no ${page} yet — write it first`);
        const served = await step(`serve the project files of ${p.name}`, () => serveDir(rootOf(p)));
        try {
          const start = `${served.url}${page}`;
          const r = await step(`open and test ${page} (browser)`, () => inspectSite(start, { signal }));
          const what = typeof a.what === 'string' ? a.what : '';
          // R253: the look at the pictures swaps another model onto the card (55 s a time). First what was measured is put
          // right; then it looks, twice at most in one turn.
          const look = !r.problems.length && siteLooks < 2;
          const seen = look && o.reviewShots && r.shots.length ? await o.reviewShots(r.shots, what, signal).catch(() => '') : '';
          if (seen) siteLooks++;
          const lines = [
            ...r.notes,
            r.problems.length ? `PROBLEMS (${r.problems.length}) — fix every one, then run test_site again:\n${r.problems.map((x) => `- ${x}`).join('\n')}` : 'Browser checks: no problems found.',
            ...(seen ? [`What the screenshots show (vision check):\n${seen}`] : []),
          ];
          return { text: lines.join('\n'), link: siteUrl(p.id, 'index.html') };
        } finally {
          served.close();
        }
      },
    },
    {
      def: fn(
        'copy_chat_picture',
        'Copy a picture made earlier in this chat into a project (by its number in the list of pictures made in this chat).',
        {
          project: PROJECT,
          picture: { type: 'number', description: 'Number of the picture (1, 2, 3…)' },
          pictures: { type: 'string', description: 'Several at once: "all", or numbers like "1,2,3" (one call instead of one per picture)' },
          path: { type: 'string', description: 'Where in the project, e.g. images/picture-1.png (only for one picture)' },
        },
        ['project'],
      ),
      label: (a) => (a.pictures !== undefined && a.pictures !== '' ? `Copying pictures ${String(a.pictures)} into ${String(a.project ?? '')}` : `Copying picture ${String(a.picture ?? '')} into ${String(a.project ?? '')}`),
      run: async (a) => {
        // Several pictures in one call (the Blastoise site spent 5 model steps copying one picture each, R27).
        const many = pictureNumbers(a.pictures, o.chatPictures.map((x) => x.n));
        let nums = many ?? [Number(a.picture)];
        // R295: number 7 on the card with the found pictures, when no picture 7 was made here.
        const refs = nums.filter((n) => !o.chatPictures.some((x) => x.n === n)).map((n) => referenceAt(o.scope?.references?.(), n));
        if (refs.length && refs.length === nums.length && refs.every((r) => r)) {
          const p = project(a.project, { create: true, write: true });
          const done = refs.map((r) => {
            const at = refs.length === 1 && typeof a.path === 'string' && a.path.trim() ? a.path.trim() : `images/reference-${r!.n}.${r!.path.split('.').pop() || 'png'}`;
            const change = writeProjectFile(p, at, readOwnFile(user, r!.path, { run: true }));
            record(p.id, change);
            return change.path;
          });
          return { text: `Copied reference picture${refs.length > 1 ? 's' : ''} ${refs.map((r) => r!.n).join(', ')} (found online, not made here) into ${p.name}: ${done.join(', ')}.`, link: siteUrl(p.id, done[0]) };
        }
        for (const n of nums) if (!o.chatPictures.some((x) => x.n === n)) throw new Error(`There is no picture ${String(n)}: this chat has ${o.chatPictures.length} pictures (1-${o.chatPictures.length})`);
        // R38: only pictures that passed the check, and never more than the user asked for ("6 total", not 13-19).
        const failed = o.pictureInfo ? nums.filter((n) => o.pictureInfo!.ok(n) === false) : [];
        // R73: a picture the user gave 👎 is never copied in as a good result (the user decides, not the check).
        const disliked = nums.filter((n) => !failed.includes(n) && o.chatPictures.find((x) => x.n === n)?.vote === 'down');
        nums = nums.filter((n) => !failed.includes(n) && !disliked.includes(n));
        if (!nums.length && !failed.length && !disliked.length)
          throw new Error('This chat has no made pictures. Reference pictures and screenshots are chat files: copy those with copy_chat_file.');
        if (!nums.length)
          throw new Error(
            disliked.length
              ? `Picture${disliked.length > 1 ? 's' : ''} ${disliked.join(', ')}: the user gave ${disliked.length > 1 ? 'them' : 'it'} 👎 — never copy ${disliked.length > 1 ? 'them' : 'it'} in. Copy a picture the user liked or that passed.`
              : `Picture${failed.length > 1 ? 's' : ''} ${failed.join(', ')} failed the picture check — copy only pictures that passed.`,
          );
        const p = project(a.project, { create: true, write: true });
        const target = (n: number) => {
          const pic = o.chatPictures.find((x) => x.n === n)!;
          const ext = pic.path.split('.').pop() || 'png';
          // One file per picture: a single "path" only for a single picture (7 pictures became pictures-13-to-19.png).
          return nums.length === 1 && !many && typeof a.path === 'string' && a.path.trim() && !/\d+\s*-\s*(?:to\s*-?\s*)?\d+|\bto\b/i.test(a.path) ? a.path.trim() : `images/picture-${n}.${ext}`;
        };
        let extra: number[] = [];
        const wanted = o.pictureInfo?.wanted();
        if (wanted) {
          const targets = new Set(nums.map((n) => target(n).toLowerCase()));
          let have = 0;
          try {
            have = projectTree(p).filter((f) => /\.(png|jpe?g|webp|gif|avif)$/i.test(f.path) && !targets.has(f.path.toLowerCase())).length;
          } catch {
            /* a new project */
          }
          const room = Math.max(0, wanted - have);
          if (!room) throw new Error(`${p.name} already has ${have} pictures — the ${wanted} the user asked for. Copy no more.`);
          if (nums.length > room) extra = nums.splice(room);
        }
        const done: string[] = [];
        for (const n of nums) {
          const pic = o.chatPictures.find((x) => x.n === n)!;
          const change = writeProjectFile(p, target(n), readOwnFile(user, pic.path, { run: true }));
          record(p.id, change);
          done.push(change.path);
        }
        const notes = [
          ...(failed.length ? [`Not copied: picture${failed.length > 1 ? 's' : ''} ${failed.join(', ')} (failed the picture check).`] : []),
          ...(disliked.length ? [`Not copied: picture${disliked.length > 1 ? 's' : ''} ${disliked.join(', ')} (the user gave ${disliked.length > 1 ? 'them' : 'it'} 👎).`] : []),
          ...(extra.length ? [`Not copied: picture${extra.length > 1 ? 's' : ''} ${extra.join(', ')} (more than the ${wanted} pictures the user asked for).`] : []),
        ];
        const head = done.length > 1 ? `Copied ${done.length} pictures into ${p.name}, one file each: ${done.join(', ')}.` : `Copied picture ${nums[0]} into ${p.name} as ${done[0]}.`;
        return { text: [head, ...notes].join('\n'), link: siteUrl(p.id, done[0]) };
      },
    },
    {
      // R114: a file FOR THE USER (a .bat, a script, a config, notes) without a project: it lands in this chat's own
      // files with a download link. Before, write_file only wrote into a project, so "make me a .bat file" got the text
      // pasted and "I've created the file" — with no file anywhere.
      def: fn(
        'make_chat_file',
        "Make a file for the user in THIS CHAT (it shows under Chat files with a download link): a .bat / .ps1 / .py / .sh script, a config, a .txt or .md note, a .csv, a real Excel (.xlsx), Word (.docx) or PDF (.pdf)... Use it whenever the user asks you to make, create or give them a file and names no project. Never only paste the content and say you made it: call this tool, then say in a sentence what is in it. Whole content in one call. .xlsx: give the rows as CSV or a Markdown table (more sheets: a line '## Sheet name' above each) and total: true for a total row, chart: 'column' for a chart; .docx and .pdf: write Markdown.",
        {
          name: { type: 'string', description: 'File name with its extension, e.g. check_processes.bat' },
          content: { type: 'string', description: 'The whole file content (for .xlsx the rows, one per line: Item,Cost then Rent,950)' },
          ...BOOK_FIELDS,
        },
        ['name', 'content'],
      ),
      label: (a) => `Making ${String(a.name ?? 'a file')}`,
      run: async (a) => {
        const { chatFileName, saveInChatFolder } = await import('../services/chatFolder.js');
        const name = realName(excelName(str(a.name, 'the file name (with its extension)'), o.scope?.now ?? ''));
        let content = typeof a.content === 'string' ? a.content : String(a.content ?? '');
        if (!content.trim()) throw new Error('The file content is empty');
        if (content.length > 500_000) throw new Error('Too big for one chat file (max 500 KB of text)');
        if (isOffice(name)) return makeRealFile(name, content, bookOptions(a));
        // Windows scripts need CRLF line ends (cmd reads a .bat with LF ends badly).
        if (/\.(bat|cmd)$/i.test(name)) content = content.replace(/\r?\n/g, '\r\n');
        const before = madeBefore(chatMade, name, content);
        const old = before?.file.rel ?? sameFileOnDisk(listChatFolder(chat.id), chatFileName(name), content);
        const rel = old ?? saveInChatFolder(o.user.id, chat, name, content, { sub: 'made' });
        const link = chatFileLink(rel);
        const file = rel.split('/').pop();
        if (before?.how === 'newer') {
          writeFileSync(safePath(rel), content);
          before.file.content = content;
          return { text: `Put the new text in ${file}, the file you made before (still one file). Link: [${file}](${link})`, link };
        }
        if (old) return { text: `${file} is already there with exactly this content: nothing was made again. Its link: [${file}](${link}). Do not make it again, also not under another name: go on with what is still open, or write the answer.`, link, again: true };
        chatMade.push({ name, content, rel });
        return { text: `Made ${file} in this chat (Chat files). The user sees it under your answer with a Download button. If you also link it, write exactly: [${file}](${link})`, link };
      },
    },
    {
      // R60: any file of the chat's own folder (dropped or picked files, pictures, references), not only numbered
      // pictures; the same project and history plumbing as copy_chat_picture. A move removes the chat's copy.
      def: fn(
        'copy_chat_file',
        'Copy or move files of this chat (files the user added, pictures, references) into a project. Take ALL the files you need in ONE call: files: ["index.html", "app.js", "style.css"], or files: ["all"] for every file of this chat. The result names the added files that are not in the project yet. Files left only in the chat are deleted when the chat is deleted for good.',
        {
          project: PROJECT,
          files: { type: 'array', items: { type: 'string' }, description: 'The names of all the files, in one list; or ["all"]' },
          move: { type: 'boolean', description: 'true = move (the chat keeps no copy); default copy' },
          to: { type: 'string', description: 'Folder or path in the project, e.g. docs/ (empty: pictures to images/, other files to the top)' },
        },
        ['project'],
      ),
      label: (a) => {
        const names = chatFileRefs(a).join(', ');
        return `${a.move === true ? 'Moving' : 'Copying'} chat file${/,|^all$/i.test(names) ? 's' : ''} ${names} into ${String(a.project ?? '')}`;
      },
      run: async (a) => {
        const { chatDir, chatFileToProject } = await import('../services/chatFolder.js');
        const asked = chatFileRefs(a);
        if (!asked.length) throw new Error('Give "files": the names of the chat files, or ["all"]');
        const p = project(a.project, { create: true, write: true });
        const have = listChatFolder(chat.id);
        // A name with a comma in it is one file; else "a.md, b.txt" is two.
        const split = (r: string) => (have.some((f) => f.name === r || f.path === r) ? [r] : r.split(/\s*,\s*/).filter(Boolean));
        const refs = asked.some((r) => /^all$/i.test(r)) ? have.map((f) => f.path) : [...new Set(asked.flatMap(split))];
        if (!refs.length) throw new Error('This chat has no files yet');
        const move = a.move === true;
        let to = typeof a.to === 'string' ? a.to.trim() : '';
        // Several files to one file path would overwrite each other: they go into its folder.
        if (refs.length > 1 && /\.[^./\\]+$/.test(to)) to = to.replace(/[^/\\]*$/, '');
        const copied = new Set<string>();
        const done: string[] = [];
        const kept: string[] = [];
        const failed: string[] = [];
        for (const ref of refs.slice(0, 200)) {
          try {
            const r = chatFileToProject(chat.id, ref, p, { move, to });
            record(p.id, r.change);
            done.push(r.change.path);
            copied.add(r.from);
            if (move && r.kept) kept.push(r.change.path);
          } catch (e) {
            failed.push(`${ref}: ${(e as Error).message}`);
          }
        }
        if (!done.length) throw new Error(failed.join('\n'));
        // R275: a forgotten style.css was only found by a 404 in the site test.
        const inProject = new Set(projectTree(p).map((f) => f.path.split('/').pop()!.toLowerCase()));
        const left = have.filter((f) => f.path.startsWith(`${chatDir(chat.id)}/files/`) && !copied.has(f.path) && !inProject.has(f.name.toLowerCase())).map((f) => f.name);
        const verb = move ? 'Moved' : 'Copied';
        const lines = [
          `${verb} ${done.length} chat file${done.length > 1 ? 's' : ''} into ${p.name}: ${done.join(', ')}.`,
          ...(kept.length ? [`Also kept in the chat (it shows them): ${kept.join(', ')}.`] : []),
          ...(failed.length ? [`Not copied:\n${failed.join('\n')}`] : []),
          ...(left.length ? [`Added to this chat but NOT in ${p.name} yet: ${left.slice(0, 20).join(', ')}${left.length > 20 ? ` and ${left.length - 20} more` : ''}. Copy what the project needs of these in one more call.`] : []),
        ];
        return { text: lines.join('\n'), link: siteUrl(p.id, done[0]) };
      },
    },
    {
      def: fn(
        'copy_files',
        'Copy files that already exist, byte for byte, from a project (a file, a folder, or the whole project) into a project. Use this to move a site into a new project or reuse files — never write an existing file out again with write_file.',
        {
          from_project: { type: 'string', description: 'Project name or id to copy from' },
          from: { type: 'string', description: 'A file or folder in it, e.g. index.html or images/ (empty = everything)' },
          project: { type: 'string', description: 'Project name or id to copy into' },
          to: { type: 'string', description: 'Folder in the target project (empty = the same paths)' },
        },
        ['from_project', 'project'],
      ),
      label: (a) => `Copying ${String(a.from || 'all files')} from ${String(a.from_project ?? '')} into ${String(a.project ?? '')}`,
      run: async (a) => {
        // Reading another of the user's own projects is fine; writing stays in this request's projects.
        const src = find(str(a.from_project, 'the project to copy from'));
        const p = project(a.project, { write: true });
        const from = typeof a.from === 'string' ? a.from.trim().replace(/^\.?\/+/, '') : '';
        const to = typeof a.to === 'string' ? a.to.trim().replace(/^\.?\/+|\/+$/g, '') : '';
        const files = filesUnder(projectTree(src).map((f) => f.path), from);
        if (!files.length) throw new Error(`Nothing at "${from || '/'}" in ${src.name}`);
        if (src.id === p.id && !to) throw new Error('Copying a project onto itself changes nothing: give "to" (a folder)');
        const done: string[] = [];
        for (const rel of files.slice(0, 500)) {
          const target = copyTarget(rel, from, to);
          const change = writeProjectFile(p, target, readProjectFile(src, rel));
          record(p.id, change);
          done.push(change.path);
        }
        return { text: `Copied ${done.length} file${done.length > 1 ? 's' : ''} from ${src.name} to ${p.name}: ${done.slice(0, 20).join(', ')}${done.length > 20 ? ' …' : ''}`, link: siteUrl(p.id, done.find((x) => /(^|\/)index\.html$/.test(x)) ?? '') };
      },
    },
    {
      def: fn(
        'file_link',
        'Get a link the user can click to open or download a file: of a project (project + path; no path = the project start page), or of this chat (only path = its name, e.g. notes.txt).',
        { project: { type: 'string', description: 'Project name or id. Leave it out for a file of this chat' }, path: { type: 'string', description: 'The file, e.g. index.html' } },
        [],
      ),
      label: (a) => `Link to ${String(a.path || a.project || '')}`,
      run: async (a) => {
        const path = typeof a.path === 'string' ? a.path.trim() : '';
        const named = typeof a.project === 'string' ? a.project.trim() : '';
        // R288: "Link to made/email.txt" with project "chats" was refused 4 times: a file of this chat has a link too.
        const { findChatFile } = await import('../services/chatFolder.js');
        const chatFile = () => {
          for (const ref of [path || named, (path || named).split(/[\\/]/).pop()!])
            try {
              return findChatFile(chat.id, ref);
            } catch {
              /* not that one */
            }
          return undefined;
        };
        const give = (f: { name: string; path: string }) => ({ text: `Link to the chat file: write exactly [${f.name}](${chatFileLink(f.path)})`, link: chatFileLink(f.path) });
        const ofChat = !named || /^\/?(?:chats?|files|made)(?:\/|$)/i.test(named) || /^\/?(?:chats|made)\//i.test(path) || named === chat.id;
        const mine = ofChat ? chatFile() : undefined;
        if (mine) return give(mine);
        let p: ReturnType<typeof project>;
        try {
          p = project(a.project);
        } catch (e) {
          const f = path ? chatFile() : undefined;
          if (f) return give(f);
          if (ofChat) findChatFile(chat.id, path || named); // says which files there are
          throw e;
        }
        if (path && !projectTree(p).some((f) => f.path === path.replace(/^\.?\/+/, ''))) {
          const f = chatFile();
          if (f) return give(f);
        }
        const link = siteUrl(p.id, path);
        return { text: `Link: ${link}`, link };
      },
    },
  ];

  // R290: only when the chat has such a file ("add water 30 and update the total").
  const officeFiles = () => {
    try {
      return listChatFolder(chat.id).filter((f) => isOffice(f.name));
    } catch {
      return [];
    }
  };
  const firstOffice = officeFiles()[0];
  if (firstOffice)
    tools.push({
      def: fn(
        'change_chat_file',
        'Change an Excel, Word or PDF file of this chat: only what you name changes, the rest stays, and sums follow by themselves. Excel: {"file":"costs.xlsx","add_rows":[["Water",30]]} (goes above the total) or {"file":"costs.xlsx","header_color":"blue"}. Word and PDF: find + replace, or add.',
        {
          file: { type: 'string', description: `The file name, e.g. ${firstOffice.name}` },
          add_rows: { type: 'array', items: {}, description: 'Excel: new rows, e.g. [["Water", 30]]' },
          remove_rows: { type: 'array', items: { type: 'string' }, description: 'Excel: rows to remove, by their first cell, e.g. ["Food"]' },
          set: { type: 'object', description: 'Excel: new values, e.g. {"B3": 160} or {"Energy": 160}' },
          ...BOOK_FIELDS,
          sheet: { type: 'string', description: 'Excel: the sheet (default the first); a new name with add_rows makes a new sheet' },
          find: { type: 'string', description: 'Word/PDF: the exact text that is in it now' },
          replace: { type: 'string', description: 'Word/PDF: the text (Markdown) in its place; empty removes it' },
          add: { type: 'string', description: 'Word/PDF: Markdown to add at the end' },
        },
        ['file'],
      ),
      label: (a) => `Changing ${String(a.file ?? 'the file').split('/').pop()}`,
      run: async (a) => {
        const ref = str(a.file, 'the file name');
        const all = officeFiles();
        const want = ref.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
        const f = all.find((x) => x.path === ref) ?? all.find((x) => x.name.toLowerCase() === want) ?? (all.length === 1 ? all[0] : undefined);
        if (!f) throw new Error(`This chat has no file "${ref}" that can be changed here. There are: ${all.map((x) => x.name).join(', ')}`);
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
        const next = await changeOffice(f.name, readFileSync(safePath(f.path)), {
          ...bookOptions(a),
          ...(text(a.sheet) && { sheet: text(a.sheet)!.trim() }),
          ...(Array.isArray(a.add_rows) && a.add_rows.length && { addRows: a.add_rows }),
          ...(Array.isArray(a.remove_rows) && a.remove_rows.length && { removeRows: a.remove_rows }),
          ...(filled(a.set) && { set: filled(a.set) }),
          ...(text(a.find) && { find: text(a.find), replace: text(a.replace) ?? '' }),
          ...(text(a.add) && { add: text(a.add) }),
        });
        // A file the user added stays as it is: the changed one is a new file next to it.
        const own = f.path.includes('/made/');
        const { saveInChatFolder } = await import('../services/chatFolder.js');
        const rel = own ? f.path : saveInChatFolder(o.user.id, chat, f.name, next.data, { sub: 'made' });
        if (own) writeFileSync(safePath(rel), next.data);
        const at = chatMade.findIndex((x) => x.rel === rel);
        if (at >= 0) chatMade.splice(at, 1);
        const file = rel.split('/').pop();
        return {
          text: `Changed ${file}: ${next.did.join('; ')}. Everything else stayed.\n${next.said}\n${own ? '' : "The user's own file is untouched; this is a changed copy with the text, numbers and formulas (charts, pictures and special layout are not in it: say so).\n"}Link: [${file}](${chatFileLink(rel)})`,
          link: chatFileLink(rel),
        };
      },
    });

  // R197: make_workflow (make + check + run in one call) lives with the other workflow tools (workflowTools.ts).

  if (o.searchWeb) {
    const searchWeb = o.searchWeb;
    tools.push({
      def: fn(
        'search_web',
        'Search the open web: a list of results (title, link, short snippet) and what the best pages say about it. Use it to look things up, check facts, and find reference pages or images online before you write or make pictures. Say what you searched for.',
        { query: { type: 'string', description: 'What to search for' } },
        ['query'],
      ),
      label: (a) => `Searching the web for ${String(a.query ?? '')}`.trim(),
      run: async (a, signal) => {
        const query = str(a.query, 'a search query');
        const hits = await searchWeb(query, signal);
        if (!hits.length) return { text: `No web results for "${query}".` };
        const text = hits
          .slice(0, 8)
          .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}${h.snippet ? `\n   ${h.snippet}` : ''}`)
          .join('\n');
        rememberHits(chat.id, hits.map((h) => h.url));
        const read = process.env.VITEST || /\b(?:lora|checkpoint|civitai|safetensors)\b/i.test(query) ? '' : await readBest(query, hits, signal).catch(() => '');
        return { text: `Web results for "${query}":\n${text}${read ? `\n\nWHAT THE BEST PAGES SAY (read just now; more of a page: fetch_page with its address and "find"):\n${read}` : ''}` };
      },
    });
    // R175: the browser the agent uses by itself (open_pages, use_page, page_screenshot), whenever the web tools are.
    if (webBrowserSettings().enabled)
      tools.push(...browserTools({ chatId: chat.id, userId: user.id, said: o.scope?.saidList ?? [], ...(o.scope?.now && { now: o.scope.now }), ...(o.lookAt && { lookAt: o.lookAt }), ...(o.scope?.job && { job: true }), saveFile: (data, name) => saveInChatFolder(user.id, chat, name, data), saveShot: (data, name) => writeUnique(`chats/${chat.id}/${name}`, data, user.id, { hidden: chat.lock === 'unlocked' }) }));
  }

  // R150/R168: the user's own words only: this message asks to find/download a LoRA, or an earlier standing wish. An
  // earlier "Download …" button was a yes for that LoRA alone.
  const userAsked = () => downloadAsked(o.scope?.said ?? '', o.scope?.now);
  const famOf = (v: unknown) => (typeof v === 'string' && v.trim() ? (v.trim().toLowerCase() as import('./picturePlan.js').Family) : undefined);
  // The offer: the candidates as a question with a button each; the turn ends there and the user picks.
  const offer = (subject: string, list: import('./loraFind.js').FoundLora[], text: string) => ({
    text: `${text}\nThe user did not ask to download a LoRA: these are offered with a button each — stop now, the user picks next.`,
    event: { type: 'ask' as const, question: offerQuestion(subject, list), buttons: offerButtons(list) },
  });
  if (o.loraSearch) {
    const search = o.loraSearch;
    tools.push({
      def: fn(
        'find_lora',
        'Look ONLINE (Civitai and Hugging Face) for a LoRA for a character or style that is not installed here. Nothing is downloaded: it lists up to 5 real candidates (title, site, link, base model, size, likes, trigger words, whether it fits the picture model in use), each with an id (c1…). Use it when list_image_models finds no LoRA for the subject, or the user wants a different one.',
        {
          subject: { type: 'string', description: 'The character or style, e.g. "Nidoking"' },
          family: { type: 'string', description: 'Base family to prefer: illustrious, pony, sdxl, sd15, flux (default: the picture model in use)' },
        },
        ['subject'],
      ),
      label: (a) => `Looking online for a LoRA for ${String(a.subject ?? '')}`.trim(),
      run: async (a, signal) => {
        const subject = str(a.subject, 'the subject for the LoRA');
        const fam = famOf(a.family);
        const r = await search.find({ subject, ...(fam && { family: fam }), signal });
        if (!r.list.length)
          return { text: `No LoRA for "${subject}" was found on Civitai or Hugging Face (searched: ${r.tried.join(' / ')})${r.errors.length ? `. The sites did not answer: ${r.errors.join(' | ')}` : ''}. Go on without a LoRA and say so.` };
        rememberCandidates(chat.id, r.list);
        const text = `LoRAs found online for "${subject}" (not installed yet):\n${candidateText(r.list, r.family)}`;
        if (!userAsked()) return offer(subject, r.list, text);
        const best = r.list.find((c) => c.fits) ?? r.list[0];
        return { text: `${text}\nThe user asked for a LoRA: install the best fitting one now — install_lora with lora "${best.id}" (${best.title}) — and say which one.`, link: best.page };
      },
    });
  }
  if (o.installLora) {
    const installLora = o.installLora;
    // R150: what failed this turn is never tried again (the same install, the same answer).
    const skip = new Set<string>();
    const failed = new Map<string, string>();
    tools.push({
      def: fn(
        'install_lora',
        'Install a LoRA into ComfyUI so the next picture can use it: give `lora` (a candidate id like "c1" from find_lora, or a Civitai / Hugging Face link) or a `subject` to search for (e.g. "Mew pokemon"). Only .safetensors files from those two sites. The family defaults to the picture model in use. Returns the exact installed name (use it in make_pictures) and its trigger words.',
        {
          subject: { type: 'string', description: 'The character or style to find a LoRA for, e.g. "Mew pokemon"' },
          lora: { type: 'string', description: 'Optional: a candidate id from find_lora (c1…) or a Civitai / Hugging Face link' },
          family: { type: 'string', description: 'Base family: illustrious, pony, sdxl, sd15, flux' },
        },
        [],
      ),
      label: (a) => `Installing a LoRA ${a.lora ? String(a.lora) : `for ${String(a.subject ?? '')}`}`.trim(),
      run: async (a, signal) => {
        const ref = typeof a.lora === 'string' && a.lora.trim() ? a.lora.trim() : typeof a.subject === 'string' ? a.subject.trim() : '';
        if (!ref) throw new Error('Give the subject for the LoRA, a candidate id from find_lora or a Civitai / Hugging Face link');
        const fam = famOf(a.family);
        // A found candidate (id, title, button text) or a link: exactly that one.
        let candidate: import('./loraDownload.js').LoraCandidate | undefined = pickCandidate(chat.id, ref);
        // R168: a "Download <title>" button is a yes for exactly that LoRA, whatever the model asks for.
        const pressed = /^\s*download\s/i.test(o.scope?.now ?? '') ? pickCandidate(chat.id, o.scope!.now!) : undefined;
        if (pressed) candidate = pressed;
        const link = !candidate && parseLoraLink(ref);
        if (link && link.site === 'other') throw new Error(`Only Civitai and Hugging Face LoRA links can be installed (not ${link.host})`);
        if (link) {
          if (!o.loraSearch) throw new Error('Installing a LoRA from a link is not available here');
          candidate = await o.loraSearch.fromLink(ref, signal);
        }
        const subject = candidate?.title ?? (typeof a.subject === 'string' && a.subject.trim() ? a.subject.trim() : ref);
        const key = candidate ? candidateKey(candidate) : `subject:${subject.toLowerCase()}|${fam ?? ''}`;
        const before = failed.get(key);
        if (before) return { text: `Already tried this turn: ${before} Do not try the same install again — go on without it, or offer another one.`, failed: true };
        // Not asked to download: show what is there and let the user pick.
        if (!userAsked() && o.loraSearch) {
          if (candidate) {
            const one = [{ ...candidate, id: 'c1', fits: true }];
            rememberCandidates(chat.id, one);
            return offer(subject, one, `Found online (not installed yet):\n${candidateText(one, candidate.family)}`);
          }
          const r = await o.loraSearch.find({ subject, ...(fam && { family: fam }), signal });
          if (!r.list.length) return { text: `No LoRA for "${subject}" was found on Civitai or Hugging Face (searched: ${r.tried.join(' / ')}). Go on without a LoRA and say so.`, failed: true };
          rememberCandidates(chat.id, r.list);
          return offer(subject, r.list, `LoRAs found online for "${subject}" (not installed yet):\n${candidateText(r.list, r.family)}`);
        }
        let got: import('./loraDownload.js').DownloadedLora | undefined;
        try {
          got = await installLora({ subject, ...(fam && { family: fam }), ...(candidate && { candidate }), skip, signal });
        } catch (e) {
          failed.set(key, reasonOf(e));
          throw e;
        }
        if (!got) {
          failed.set(key, `no LoRA that fits "${subject}" was found.`);
          return { text: `No LoRA that fits "${subject}" was found on Civitai or Hugging Face. Go on without a LoRA and say so.`, failed: true };
        }
        const triggers = got.triggers.length ? ` Trigger words: ${got.triggers.join(', ')}.` : '';
        if (got.source === 'installed') return { text: `Using the installed LoRA "${got.name}" (${got.family})${got.page ? ` — it is the one from ${got.page}` : ''}.${triggers} Use exactly this name in make_pictures.`, ...(got.page && { link: got.page }) };
        return { text: `Installed LoRA "${got.name}" (${got.family}) from ${got.page}.${triggers} ComfyUI lists it: use exactly this name in make_pictures.`, link: got.page };
      },
    });
  }
  // R89: real HiveMind skills (Skills tab), saved by the agent.
  tools.push(...skillTools({ user: o.user, chat }));
  // R340: a skill's own programs.
  tools.push(...skillRunTool({ user, chat, chatPictures: o.chatPictures, now: o.scope?.now, ...(o.scope?.nowId && { nowId: o.scope.nowId }), ...(o.scope?.answers && { answers: o.scope.answers }), ...(o.scope?.lastSent?.length && { sent: o.scope.lastSent }), ...(o.lookAt && { lookAt: o.lookAt }), attached: (chat.attachments ?? []).filter((a) => a.kind === 'skill').map((a) => a.name), ...(o.onEvent && { onEvent: o.onEvent }) }));
  tools.push(...moreTools({ user, chatId: chat.id, chatPictures: o.chatPictures, ...(o.scope && { references: () => o.scope?.references?.() }), project, ...(o.lookAt && { lookAt: o.lookAt }) }));
  // R179: the vault (vault_list, ask_secret, ssh_run): each tool checks the owner started this turn on his screen.
  tools.push(...vaultTools({ userId: user.id, chatId: chat.id }));
  // R180: his own chat may look into HiveBot chats (read only; only a turn he started on his own screen).
  tools.push(...ownChatReadTools({ userId: user.id, chatId: chat.id, model: o.model, ...(o.scope?.now && { now: o.scope.now }) }));
  // R181 (C3): find, run, follow, steer and change workflows; home (Home Assistant) only in an unlocked chat.
  tools.push(...workflowTools({ user: o.user, chatId: chat.id, ...(o.onEvent && { onEvent: o.onEvent }), ...(o.hivebotUnlocked ? { kind: 'hivebot' as const, unlocked: o.hivebotUnlocked } : { kind: 'chat' as const, unlocked: () => chat.lock === 'unlocked' }), ...(o.scope?.now && { now: o.scope.now }), ...(o.scope?.sent?.length && { sent: o.scope.sent }), model: o.model, chatTitle: chat.title, ...(o.designWorkflow && { designWorkflow: o.designWorkflow }), ...(o.workflowTrouble && { workflowTrouble: o.workflowTrouble }) }));
  // R184: "read that to me": the page reads the last answer (this chat's own messages) or a given text aloud.
  tools.push(...readAloudTools({ lastAnswer: () => messagesOfAnyChat(o.user.id, chat.id).filter((m) => m.role === 'assistant').pop()?.text }));
  // R293: the tool box: offered by name through find_tool, loaded when the model takes one.
  tools.push(...boxTools({ user, chat, chatPictures: o.chatPictures, project, ...(o.lookAt && { lookAt: o.lookAt }), hear: async (wav, language) => (await import('../services/voice.js')).transcribe(wav, 'audio/wav', user.id, language) }));
  // R294: the chat's agenda. R302: an unlocked HiveBot chat has it too (its planned turns run in hivebotTurn.ts).
  tools.push(...planTools({ user, chat, ...(o.scope?.now && { now: o.scope.now }) }), ...workTools({ user, chat, project, ...(o.scope?.now && { now: o.scope.now }) }));
  tools.push(...makeTools({ user, chat, chatPictures: o.chatPictures, comfy: comfyFor(user) }), ...moreMakeTools({ user, chat, chatPictures: o.chatPictures }), ...jobTools({ user, chat, chatPictures: o.chatPictures, now: o.scope?.now, ...(o.onEvent && { onEvent: o.onEvent }) }));
  return tools;
}

/** The download link of a chat file; () too: they end a Markdown link ("notes (2).md"). */
const chatFileLink = (rel: string) => `/api/files/raw?path=${encodeURIComponent(rel).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;

/** A file this chat made before with this name ("x (2).txt" counts) and exactly this content. */
function sameFileOnDisk(files: { path: string; name: string }[], name: string, content: string): string | undefined {
  return files.find((f) => {
    if (!f.path.includes('/made/') || f.name.replace(/ \(\d+\)(?=\.[^.]*$|$)/, '') !== name) return false;
    try {
      return sameText(readFileSync(safePath(f.path), 'utf8'), content);
    } catch {
      return false;
    }
  })?.path;
}

/** The chat files a copy_chat_file call names: "files" (a list), or the older "file" (one name, "a, b" or "all"). */
function chatFileRefs(a: Record<string, unknown>): string[] {
  // A small model may type the list as one text: '["a.js", "b.js"]'.
  const list = (v: unknown): unknown => {
    if (typeof v !== 'string' || !/^\s*\[.*\]\s*$/s.test(v)) return v;
    try {
      return JSON.parse(v) as unknown;
    } catch {
      return v;
    }
  };
  return [a.files, a.file]
    .flat()
    .flatMap(list)
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim())
    .filter(Boolean);
}

const norm = (t: string) => ` ${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** A project belongs to the request: attached, its id appears, or its name is said ("mew pokemon site" = Mew_Pokemon_Site). */
export function projectInScope(p: { id: string; name: string }, scope: { text: string; ids: string[] }): boolean {
  if (scope.ids.includes(p.id) || scope.text.includes(p.id)) return true;
  const name = norm(p.name).trim();
  return name.length >= 3 && norm(scope.text).includes(` ${name} `);
}

const TEXT_FILE = /\.(?:html?|css|m?jsx?|tsx?|json|md|txt|py|svg|xml|ya?ml|csv|sh|bat|ps1|php|sql|vue)$/i;
/**
 * R278: the project this chat works on (attached, named in this message, made or used in this chat; else none) with the
 * contents of its text files as they are now. `id` = exactly that project.
 */
export function projectNowOf(o: { user: User; chat: Chat; scope: { text: string; ids: string[]; now?: string }; id?: string }): ProjectNow | undefined {
  const user = { ...o.user, space: o.chat.lock === 'unlocked' ? ('unlocked' as const) : ('locked' as const) };
  const all = listProjects(user);
  const p = o.id
    ? all.find((x) => x.id === o.id)
    : (all.find((x) => o.scope.ids.includes(x.id)) ?? all.find((x) => projectInScope(x, { text: o.scope.now ?? '', ids: [] })) ?? all.find((x) => x.chatId === o.chat.id || o.scope.text.includes(x.id)));
  if (!p) return undefined;
  let read = 0;
  return {
    id: p.id,
    name: p.name,
    files: projectTree(p, 400)
      .filter((f) => !(f as { dir?: boolean }).dir)
      .map((f) => {
        const text = TEXT_FILE.test(f.path) && !/(?:^|\/)node_modules\//.test(f.path) && f.size <= 300_000 && read++ < 80 ? readProjectText(p, f.path) : undefined;
        // Straight into the prompt, so without the user's saved secrets, like the result of read_file.
        return { path: f.path, size: f.size, ...(text !== undefined && { text: redactSecrets(text, o.user.id) }) };
      }),
  };
}

/** Why something failed, never empty (an error without a message still says what it was). */
export function reasonOf(e: unknown): string {
  if (e instanceof Error) {
    const m = e.message?.trim();
    if (m) return m.split('\n')[0].slice(0, 400);
    return `${e.name || 'Error'} without a message${(e as { code?: string }).code ? ` (${(e as { code?: string }).code})` : ''}`;
  }
  const t = String(e ?? '').trim();
  return t || 'it failed without saying why';
}

/** "all" or "1,2,3" → picture numbers (only ones that exist for "all"); undefined when no list was given. */
export function pictureNumbers(v: unknown, have: number[]): number[] | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (Array.isArray(v)) return [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const t = String(v).trim().toLowerCase();
  if (/^(all|every|alle)\b/.test(t)) return [...have];
  const out: number[] = [];
  for (const m of t.matchAll(/(\d+)\s*(?:-|–|to)\s*(\d+)|(\d+)/g)) {
    if (m[3]) out.push(Number(m[3]));
    else for (let n = Number(m[1]); n <= Number(m[2]) && out.length < 50; n++) out.push(n);
  }
  return out.length ? [...new Set(out)] : undefined;
}

/** The files at a path: the file itself, or everything in that folder (empty = all). */
export function filesUnder(all: string[], from: string): string[] {
  const f = from.replace(/\/+$/, '');
  if (!f) return all;
  if (all.includes(f)) return [f];
  return all.filter((x) => x.startsWith(`${f}/`));
}

/** Where a copied file lands: under "to", keeping its path below the copied folder (a single file keeps its name). */
export function copyTarget(rel: string, from: string, to: string): string {
  if (!to) return rel;
  const f = from.replace(/\/+$/, '');
  if (!f) return `${to}/${rel}`;
  if (rel === f) return `${to}/${rel.split('/').pop()}`;
  return `${to}/${rel.slice(f.length + 1)}`;
}
