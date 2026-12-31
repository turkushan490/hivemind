// R82 — a small supervisor that always runs before a turn may end (and when a turn makes no progress for ~2 minutes).
// A small model on the CPU Ollama reads a SHORT summary (the user's goal, the plan, the to-do list, what the tools
// really did) and answers JSON only: {done, missing, next, askUser?}. It never blocks a turn: a timeout, an error or an
// answer that is not that JSON falls back to the code checks alone.
import type { ChatModelSettings } from '@hivemind/shared';
import type { ChatRequest } from '../providers/types.js';
import { SUPERVISOR_SCHEMA } from './schemas.js';
import type { TodoItem } from './todo.js';

export interface SupervisorVerdict {
  done: boolean;
  missing: string[];
  next: string;
  askUser?: string;
}

export interface SupervisorInput {
  /** The user's goal: this message, 1–2 lines. */
  goal: string;
  /** The planner's plan / expected outcomes. */
  plan: string[];
  todo: TodoItem[];
  /** What the tools really did: "make_pictures: 0 pictures", "check_picture 3: ✓ 91%". */
  did: string[];
  /** R302: what the last finished workflow run gave. */
  result?: string;
  /** R315: the 3D models that were really made and saved this turn. */
  made3d?: string;
  /** The start of the answer the agent wants to end with. */
  answer?: string;
  /** R147: the user's explicit wishes, one short line each (hard rules: a push may never ask to break one). */
  wishes?: string[];
}

export interface SupervisorResult {
  verdict?: SupervisorVerdict;
  /** Why there is no verdict: it took too long, answered something else, or the call failed. */
  failed?: 'timeout' | 'garbage' | 'error';
  model: string;
  ms: number;
}

export const SUPERVISOR_TIMEOUT_MS = 20_000;
/** A turn with no progress (no tool result, no to-do step done) for this long gets a supervisor look mid-turn. */
export const SUPERVISOR_IDLE_MS = 2 * 60_000;

export const SUPERVISOR_SYSTEM = [
  'You are the supervisor of an AI agent. The agent wants to end its turn. Decide if the user\'s goal is really done,',
  'judging ONLY by what the tools really did (not by what the answer claims). Judge any goal, whatever its subject.',
  'Reply with ONE compact JSON object and nothing else:',
  '{"why":"what the tools really did for the goal, one short line","missing":["short things still missing"],"done":true|false,"next":"one instruction for the agent to do now, or empty","askUser":"only when the USER must decide something, else empty"}',
  'Write "why" first, then decide.',
  'Rules: pictures asked but 0 made = not done. Open to-do steps = not done unless the answer asks the user or says why they are skipped.',
  'WORKFLOW RESULT is what a workflow run really gave: what stands in it is made, never call that missing.',
  'A plain question answered with text is done. Never ask the user what the agent can find out or do itself.',
  "The user's WISHES are hard rules: never tell the agent to skip, change or break one. An answer that says plainly a wish cannot be met (with the reason) and asks the user what to do = done.",
].join('\n');

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The short prompt: no history, no pictures. */
export function supervisorMessages(i: SupervisorInput): ChatRequest['messages'] {
  const mark: Record<TodoItem['status'], string> = { todo: '[ ]', doing: '[>]', done: '[x]', dropped: '[-]' };
  const lines = [
    `GOAL: ${clip(i.goal, 300) || '(none)'}`,
    ...(i.wishes?.length ? [`WISHES: ${i.wishes.slice(0, 6).map((w) => clip(w, 120)).join('; ')}`] : []),
    `PLAN: ${i.plan.length ? i.plan.map((p) => clip(p, 120)).slice(0, 8).join('; ') : '(none)'}`,
    `TO-DO: ${i.todo.length ? i.todo.slice(0, 15).map((t, n) => `${n + 1}. ${mark[t.status]} ${clip(t.text, 100)}`).join(' ') : '(none)'}`,
    `TOOLS DONE: ${i.did.length ? i.did.slice(-25).map((d) => clip(d, 120)).join('; ') : 'no tool ran'}`,
    ...(i.result ? [`WORKFLOW RESULT: ${clip(i.result, 1500)}`] : []),
    ...(i.made3d ? [`3D MODEL MADE AND SAVED (STL, GLB and Blender files are there, never call them missing): ${clip(i.made3d, 200)}`] : []),
    `FINAL ANSWER (start): ${clip(i.answer ?? '', 400) || '(empty)'}`,
  ];
  return [
    { role: 'system', content: SUPERVISOR_SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** R315: a small checker said "no STL was created" under a saved STL and ended the work: what code knows is there is not missing. What is wrong with the shape is measured by code. */
export function with3dMade(v: SupervisorVerdict): SupervisorVerdict {
  const missing = v.missing.filter((m) => !/\b(stl|glb|blend|3mf|export\w*|files?|make_3d_model)\b/i.test(m));
  return missing.length === v.missing.length ? v : missing.length ? { ...v, missing, askUser: undefined } : { ...v, missing, done: true, next: '', askUser: undefined };
}

/** The verdict in a model's answer, or undefined when it is not the asked JSON. */
export function parseVerdict(raw: string): SupervisorVerdict | undefined {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!o || typeof o !== 'object') return undefined;
  const d = o.done;
  const done = d === true || d === 'true' ? true : d === false || d === 'false' ? false : undefined;
  if (done === undefined) return undefined;
  const missing = (Array.isArray(o.missing) ? o.missing : typeof o.missing === 'string' && o.missing ? [o.missing] : [])
    .map((m) => clip(String(m), 160))
    .filter(Boolean)
    .slice(0, 6);
  const next = typeof o.next === 'string' ? clip(o.next, 300) : '';
  const ask = typeof o.askUser === 'string' ? clip(o.askUser, 300) : '';
  return { done, missing, next, ...(ask && !/^(null|none|n\/a|no)$/i.test(ask) && { askUser: ask }) };
}

/**
 * Asks the supervisor model (the first that answers in time: `models` in order). Never throws; a stopped turn's signal
 * stops it too.
 */
export async function supervise(
  call: (model: string, req: ChatRequest, signal: AbortSignal) => Promise<string>,
  models: string[],
  input: SupervisorInput,
  o: { signal?: AbortSignal; timeoutMs?: number; now?: () => number } = {},
): Promise<SupervisorResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const deadline = t0 + (o.timeoutMs ?? SUPERVISOR_TIMEOUT_MS);
  const list = [...new Set(models.filter(Boolean))];
  let failed: SupervisorResult['failed'] = 'error';
  let model = list[0] ?? '';
  for (const m of list) {
    const left = deadline - now();
    if (left <= 0) {
      failed = 'timeout';
      break;
    }
    model = m;
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    o.signal?.addEventListener('abort', stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((res) => {
      timer = setTimeout(() => {
        res('timeout'); // first: the aborted call rejects at once and would read as an error
        ctl.abort();
      }, left);
    });
    try {
      const req: ChatRequest = {
        model: m,
        messages: supervisorMessages(input),
        json: SUPERVISOR_SCHEMA,
        think: false,
        temperature: 0,
        maxTokens: 300,
        keepAlive: '30m',
        ...(/^ollama-cpu\//.test(m) && { cpu: true }),
      };
      const raw = await Promise.race([call(m, req, ctl.signal), timeout]);
      if (raw === 'timeout') {
        failed = 'timeout';
        break;
      }
      const verdict = parseVerdict(raw);
      if (verdict) return { verdict, model: m, ms: now() - t0 };
      // Garbage from a model that answered: the next one is not asked (it would be the same kind of answer, slower).
      failed = 'garbage';
      break;
    } catch {
      if (o.signal?.aborted) break;
      failed = 'error'; // not installed / provider down: the fallback model is tried
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', stop);
    }
  }
  return { failed, model, ms: now() - t0 };
}

/**
 * Locked chats: qwen3.5:4b. Unlocked: the abliterated (uncensored, non-thinking) 4b, so it never refuses to judge an
 * unlocked goal. Both on the CPU Ollama: never a fight with ComfyUI or the chat model for the GPU.
 */
export const DEFAULT_SUPERVISOR: NonNullable<ChatModelSettings['supervisor']> = {
  enabled: true,
  locked: 'ollama-cpu/qwen3.5:4b',
  unlocked: 'ollama-cpu/huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M',
  on: 'cpu',
};

export function normalizeSupervisor(raw: unknown, base: NonNullable<ChatModelSettings['supervisor']> = DEFAULT_SUPERVISOR): NonNullable<ChatModelSettings['supervisor']> {
  const o = (raw ?? {}) as Partial<NonNullable<ChatModelSettings['supervisor']>>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : base.enabled,
    locked: str(o.locked) || base.locked,
    unlocked: str(o.unlocked) || base.unlocked,
    on: o.on === 'gpu' || o.on === 'cpu' ? o.on : base.on,
  };
}

const PROVIDER = /^(ollama-cpu|ollama)\//;

/** The supervisor models for this chat (the chosen one, then the desk model as fallback), or [] when it is off. */
export function supervisorModels(settings: ChatModelSettings, lock: 'locked' | 'unlocked'): string[] {
  const s = settings.supervisor ?? DEFAULT_SUPERVISOR;
  if (!s.enabled) return [];
  const on = (id: string) => (PROVIDER.test(id) ? `${s.on === 'gpu' ? 'ollama' : 'ollama-cpu'}/${id.replace(PROVIDER, '')}` : id);
  const fallback = lock === 'unlocked' ? 'ollama-cpu/hivemind-desk-unlocked:latest' : 'ollama-cpu/hivemind-desk-cpu:latest';
  return [...new Set([s[lock] || DEFAULT_SUPERVISOR[lock], fallback].map(on))];
}

const lowerFirst = (s: string) => (s ? s[0].toLowerCase() + s.slice(1) : s);

/** The small line under the answer: "✓ done (4/4 pictures)" (shown after "🧭 Supervisor:"). */
export function supervisorLine(r: SupervisorResult, o: { what?: string; pushed?: boolean; askedUser?: boolean } = {}): string {
  const secs = `${(r.ms / 1000).toFixed(1)} s`;
  if (!r.verdict) {
    const why = r.failed === 'timeout' ? `no answer in ${Math.round(r.ms / 1000)} s` : r.failed === 'garbage' ? 'its answer was not readable' : 'its model could not be reached';
    return `skipped (${why}) — the code checks decided alone`;
  }
  const v = r.verdict;
  if (v.done) return `✓ done${o.what ? ` (${o.what})` : ''} · ${secs}`;
  const miss = v.missing.length ? v.missing.join(', ') : v.next || 'something';
  if (o.pushed) return `missing ${miss} → asked the agent to ${v.next ? lowerFirst(v.next.replace(/[.\s]+$/, '')) : 'finish it'} · ${secs}`;
  if (o.askedUser) return `missing ${miss} → asking you · ${secs}`;
  return `still missing ${miss} · ${secs}`;
}

/** The push the agent gets when the supervisor says it is not done. */
/**
 * What "find out why and fix it" means: look at the real errors, use what IS there instead of waiting for what is not,
 * read a typo as what was meant, then do the work. (2026-12-21: it stopped on "a model or LoRA supporting 'cloarpainting'
 * style" and asked the user, instead of using an installed model with the style in the prompt words.)
 */
export const DIAGNOSE_AND_FIX =
  'First find out WHY it is not done: re-read your latest tool results and errors. If something you wanted does not exist (a model, LoRA, style, file or setting), look up what IS available (list_image_models, list_files, …) and use the closest match — for a picture style, put the style into the prompt words with an installed model instead of waiting for a LoRA. Read a likely typo as what was meant (e.g. "cloarpainting" = "colour painting"). Then finish the task with real tool calls. Never repeat a call that already failed the same way, and do not ask the user what you can find out yourself. Fixing means finishing THIS task: do not make or change a skill, rule or note instead (only when the user asks for one).';

/** The push when the supervisor says "not done". Round 0 asks for the missing work; later rounds make it diagnose first. */
export function supervisorPush(v: SupervisorVerdict, round = 0, wishes: string[] = []): string {
  const miss = v.missing.length ? ` Missing: ${v.missing.join('; ')}.` : '';
  // R147: the "use the closest match" of the diagnose push never beats what the user asked for.
  const keep = wishes.length ? ` The user's wishes still hold (hard rules): ${wishes.join('; ')}. Never make something else instead of one: if a wish cannot be met, say which and why and ask the user (ask_user).` : '';
  if (round > 0) return `Supervisor: still not done after ${round + 1} tries.${miss} ${DIAGNOSE_AND_FIX}${keep} Close or drop every open to-do step (say why for a dropped one).`;
  return `Supervisor: the goal is not done yet.${miss} Do this now with real tool calls: ${v.next || 'finish what is missing'}.${keep} If you cannot, say plainly what is missing and why. Close or drop every open to-do step (say why for a dropped one).`;
}

/** "4/4 pictures", "3/5 steps": what the done line counts. */
export function doneWhat(o: { pictures?: number; picturesAsked?: number; todo: TodoItem[] }): string | undefined {
  if (o.picturesAsked && o.picturesAsked > 0) return `${Math.min(o.pictures ?? 0, o.picturesAsked)}/${o.picturesAsked} picture${o.picturesAsked > 1 ? 's' : ''}`;
  if (o.pictures) return `${o.pictures} picture${o.pictures > 1 ? 's' : ''}`;
  const live = o.todo.filter((t) => t.status !== 'dropped');
  if (live.length) return `${live.filter((t) => t.status === 'done').length}/${live.length} steps`;
  return undefined;
}

/** The to-do contract: open steps may stay open only when the answer asks the user something or says why. */
export function todoContractOk(open: TodoItem[], answer: string): boolean {
  if (!open.length) return true;
  const tail = answer.trim().slice(-600);
  return /\?\s*$/.test(tail) || /\b(because|since|can(?:no|')t|could not|couldn'?t|skipp(?:ed|ing)|not (?:possible|able)|left (?:open|out)|blocked)\b/i.test(tail);
}
