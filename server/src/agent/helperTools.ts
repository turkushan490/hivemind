// R294: helpers: a second (and third) AI that works out a part next to the chat, with the chat's own model and the chat's
// tools for looking things up. They only read: what is written, made or asked stays with the chat itself. At most two at
// once; when the turn ends they stop, and what they know is gone.
import type { ChatMessage, ChatRequest, StreamChunk, ToolCall } from '../providers/types.js';
import { turnBy } from '../services/chatPlans.js';
import { B, boxTool as t, S, str } from './boxKit.js';
import { type AgentTool, contextFor, foldSystem, ThinkSplitter } from './chatAgent.js';
import { findTool } from './toolBox.js';

/** What a helper may use: tools that only look. Everything else is the chat's own work. */
const LOOKING = new Set(
  'search_web fetch_page calculate weather convert_currency convert_units date_math world_time distance public_holidays wikipedia github_read github_checks library_docs read_feed compare_texts code_outline who_calls list_projects list_files read_file read_lines search_files find_files list_pictures look_at read_chat_file table_math media_info transcribe watch_video compare_pictures read_picture_text list_skills read_skill find_skill list_models model_details'.split(' '),
);
export const HELPERS_AT_ONCE = 2;
const HELPERS_A_TURN = 6;
const STEPS = 25;
const LIMIT_MS = 20 * 60_000;

interface Helper {
  id: number;
  name: string;
  state: 'working' | 'done' | 'stopped' | 'failed';
  convo: ChatMessage[];
  inbox: string[];
  said: string;
  doing: string;
  steps: number;
  stop: AbortController;
  over: Promise<void>;
}
const teams = new Map<string, Helper[]>();
/** The turn of this chat is over. */
export function stopHelpers(chatId: string): void {
  for (const h of teams.get(chatId) ?? []) h.stop.abort();
  teams.delete(chatId);
}
export const helpersOf = (chatId: string) => (teams.get(chatId) ?? []).map(({ id, name, state }) => ({ id, name, state }));

const RULES = `You are a helper of a chat assistant. You get one task and do only that. Use your tools to look things up; you cannot write files, make pictures or ask the user anything. When you are done, write a short report for the assistant: the facts, the numbers, the names and the links you found, and what you could not find. Never make up a fact, a source or a result.`;

export function helperTools(o: {
  chatId: string;
  model: string;
  /** R318: another model for a helper, when that costs no time (in the card already, or sooner done). */
  best?: () => Promise<string | undefined>;
  /** The chat's own tools, already without what is switched off. */
  tools: AgentTool[];
  stream: (req: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;
}): AgentTool[] {
  const team = () => {
    if (!teams.has(o.chatId)) teams.set(o.chatId, []);
    return teams.get(o.chatId)!;
  };
  const guard = () => {
    if (turnBy(o.chatId) === 'guest') throw new Error('Helpers are only there for the owner of this chat');
  };
  const may = o.tools.filter((x) => LOOKING.has(x.def.function.name));

  /** One helper at work until it has written its report (or is out of steps, or stopped). */
  const work = async (h: Helper, turn: AbortSignal) => {
    const signal = AbortSignal.any([turn, h.stop.signal, AbortSignal.timeout(LIMIT_MS)]);
    const mine = may.filter((x) => !x.later);
    const box = may.filter((x) => x.later);
    if (box.length) mine.push(findTool(box, (got) => got.forEach((g) => mine.includes(g) || mine.push(g))));
    const model = (await o.best?.().catch(() => undefined)) ?? o.model;
    try {
      for (let left = STEPS; ; left--) {
        for (const text of h.inbox.splice(0)) h.convo.push({ role: 'user', content: text });
        // What was read long ago is shortened, so a long search still fits.
        let size = h.convo.reduce((n, m) => n + m.content.length, 0);
        for (const m of h.convo) if (size > 60_000 && m.role === 'tool' && m.content.length > 500) ((size -= m.content.length - 400), (m.content = `${m.content.slice(0, 380)}\n… (shortened)`));
        const tools = left > 1 ? mine.map((x) => x.def) : [];
        if (left <= 1) h.convo.push({ role: 'user', content: 'No more tools now: write your report with what you have.' });
        const calls: ToolCall[] = [];
        const split = { text: '' };
        for await (const c of o.stream({ model, messages: foldSystem(h.convo), ...(tools.length && { tools }), ...(!/(^|\/)hivemind-desk-/i.test(model) && { numCtx: contextFor(h.convo, tools) }), think: false, temperature: 0.3 }, signal)) {
          if (c.type === 'token') split.text += c.text;
          else if (c.type === 'tool_retry') split.text = '';
          else if (c.type === 'tool_call') {
            const at = (calls[c.index] ??= { id: '', name: '', arguments: '' });
            if (c.id) at.id = c.id;
            if (c.name) at.name = c.name;
            if (c.extra) at.extra = c.extra;
            at.arguments += c.arguments ?? '';
          }
        }
        if (signal.aborted) throw new Error('Stopped');
        h.steps++;
        const text = ThinkSplitter.strip(split.text).trim();
        const real = calls.filter((c) => c?.name).map((c, i) => ({ ...c, id: c.id || `h${h.id}-${h.steps}-${i}` }));
        h.convo.push({ role: 'assistant', content: text, ...(real.length && { toolCalls: real }) });
        if (!real.length) {
          if (h.inbox.length && left > 1) continue;
          if (!text) throw new Error('it wrote nothing');
          h.said = text;
          h.state = 'done';
          return;
        }
        if (left <= 1) throw new Error('it did not come to an end');
        for (const c of real) {
          const tool = mine.find((x) => x.def.function.name === c.name) ?? box.find((x) => x.def.function.name === c.name);
          let out: string;
          try {
            if (!tool) throw new Error(`There is no tool "${c.name}" for a helper. You have: ${mine.map((x) => x.def.function.name).join(', ')}`);
            const args = (c.arguments.trim() ? JSON.parse(c.arguments) : {}) as Record<string, unknown>;
            h.doing = tool.label(args);
            out = (await tool.run(args, signal)).text;
          } catch (e) {
            if (signal.aborted) throw new Error('Stopped');
            out = `Error: ${(e as Error).message}`;
          }
          h.convo.push({ role: 'tool', content: out.slice(0, 14_000), toolCallId: c.id, toolName: c.name });
        }
      }
    } catch (e) {
      const by = h.stop.signal.aborted || turn.aborted;
      h.state = by ? 'stopped' : 'failed';
      h.said ||= by ? 'It was stopped before it was done.' : signal.aborted ? `It was stopped after ${LIMIT_MS / 60_000} minutes.` : `It did not work: ${(e as Error).message}`;
    }
  };
  const begin = (h: Helper, signal: AbortSignal) => {
    h.state = 'working';
    h.said = '';
    h.stop = new AbortController();
    h.over = work(h, signal);
  };
  const working = () => team().filter((h) => h.state === 'working');
  const find = (v: unknown): Helper => {
    const want = str(v, 'helper: its number or name').toLowerCase();
    const h = team().find((x) => String(x.id) === want.replace(/^helper\s*/, '') || x.name.toLowerCase() === want);
    if (!h) throw new Error(team().length ? `There is no helper "${want}". There are: ${team().map((x) => `${x.id} (${x.name})`).join(', ')}` : 'There are no helpers yet: start one with start_helper');
    return h;
  };
  const room = () => {
    if (working().length >= HELPERS_AT_ONCE) throw new Error(`${HELPERS_AT_ONCE} helpers are working already. Wait for one with list_helpers (wait: true), or stop one`);
  };
  const line = (h: Helper) => `Helper ${h.id} (${h.name}): ${h.state === 'working' ? `working, step ${h.steps + 1}${h.doing ? `, ${h.doing}` : ''}` : h.state}${h.state === 'working' ? '' : `\n${h.said.slice(0, 8000)}`}`;
  const END = 'Before you write your answer, get their reports with list_helpers (wait: true): helpers stop when your answer is done.';

  return [
    t('start_helper', 'let a second AI work out a part next to you', 'Starts a helper that looks things up for you while you do something else (web, files of a project; it cannot write or ask). For parts that do not depend on each other. At most 2 at once.', { task: { type: 'string', description: 'The whole task: the helper does not know this conversation' }, name: { type: 'string', description: 'A short name' } }, ['task'], (a) => `Starting a helper: ${String(a.name ?? a.task ?? '').slice(0, 50)}`, async (a, signal) => {
      guard();
      const task = str(a.task, 'task: what the helper must find out');
      room();
      if (team().length >= HELPERS_A_TURN) throw new Error(`There were ${HELPERS_A_TURN} helpers for this answer already: do the rest yourself`);
      const h: Helper = { id: team().length + 1, name: String(a.name || `helper ${team().length + 1}`).trim().slice(0, 40), state: 'working', convo: [{ role: 'system', content: RULES }, { role: 'user', content: task.slice(0, 20_000) }], inbox: [], said: '', doing: '', steps: 0, stop: new AbortController(), over: Promise.resolve() };
      team().push(h);
      begin(h, signal);
      return { text: `Helper ${h.id} (${h.name}) is working. ${END}` };
    }),
    t('message_helper', 'tell a running helper something extra, or give it a next question', 'Sends a helper something extra. One that is done goes on with it and still knows what it found.', { helper: S, text: S }, ['helper', 'text'], (a) => `Telling helper ${a.helper ?? ''} something`, async (a, signal) => {
      guard();
      const h = find(a.helper);
      const text = str(a.text, 'text').slice(0, 8000);
      if (h.state === 'working') {
        h.inbox.push(text);
        return { text: `Helper ${h.id} reads it at its next step.` };
      }
      room();
      h.inbox.push(text);
      begin(h, signal);
      return { text: `Helper ${h.id} goes on with that. ${END}` };
    }),
    t('list_helpers', 'how the helpers are doing, and their reports', 'Shows the helpers and the reports of those that are done. wait: true waits until the next one is done.', { wait: B }, [], (a) => (a.wait ? 'Waiting for the helpers' : 'Looking at the helpers'), async (a, signal) => {
      guard();
      if (!team().length) return { text: 'There are no helpers.' };
      const busy = working();
      if (a.wait === true && busy.length) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([...busy.map((h) => h.over), new Promise((r) => (timer = setTimeout(r, 5 * 60_000))), new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
        clearTimeout(timer);
      }
      return { text: `${team().map(line).join('\n\n')}${working().length ? '\n\nSome are still working: call this again with wait: true, or stop them.' : ''}` };
    }),
    t('stop_helper', 'stop a helper', 'Stops a helper that is no longer needed ("all" for every one).', { helper: S }, ['helper'], (a) => `Stopping helper ${a.helper ?? ''}`, async (a) => {
      guard();
      const all = String(a.helper ?? '').trim().toLowerCase() === 'all' ? working() : [find(a.helper)];
      for (const h of all) h.stop.abort();
      await Promise.race([Promise.all(all.map((h) => h.over)), new Promise((r) => setTimeout(r, 5000))]);
      return { text: all.length ? `Stopped: ${all.map((h) => `helper ${h.id}`).join(', ')}.` : 'No helper is working.' };
    }),
  ];
}
