// The chat agent: one turn of a HiveMind chat (see `@hivemind/shared` chat.ts). The Chat API calls only
// chatAgentTurn; it streams ChatEvents for one user message.
//
// A turn:
//   1. plan    — the fast desk model reads the message (and what is attached) and decides how hard it is and what to
//                do: answer, make pictures, or ask a question back. A model attached with "/" overrides the level.
//   2. see     — pictures go to the model when it can see; otherwise the picture reader describes them first.
//   3. answer  — the chosen model answers with the whole conversation, the attached skills as RULES, and the
//                attached projects/memory/files as context. Guarded against loops.
//   4. check   — when skills are attached (or pictures are wanted) the desk model checks the answer against the
//                rules; a broken rule means the answer is written again with that feedback (at most 3 tries).
//   5. make    — for pictures: each ```prompt block becomes a picture (FLUX.2 Klein, keeping the user's character).
// Everything outside (models, files, ComfyUI) comes through ChatAgentDeps so tests run offline with fakes.
import { randomUUID } from 'node:crypto';
import type { Chat, ChatAttachment, ChatEvent, ChatLevel, ChatModelSettings, ChatStats, ChatTurnMessage } from '@hivemind/shared';
import { chatPreset } from '@hivemind/shared';
import { LoopGuard, type LoopVerdict } from '../providers/loopGuard.js';
import type { ChatMessage, ChatRequest, StreamChunk } from '../providers/types.js';

export interface ChatTurnInput {
  ownerId: string;
  chat: Chat;
  /** Earlier messages (a 'summary' message stands for compacted older turns). */
  history: ChatTurnMessage[];
  message: ChatTurnMessage;
  attachments: ChatAttachment[];
  signal: AbortSignal;
}

export interface LoopChecker {
  push(text: string): LoopVerdict;
  tool(name: string, args: unknown): LoopVerdict;
}

export type Picture = { data: Buffer; ext: string };

/** What the attachments add: skills are rules, the rest is reference material. */
export interface TurnContext {
  skills: { name: string; text: string }[];
  notes: { kind: string; name: string; text: string }[];
}

export interface WorkflowDesign {
  id: string;
  name: string;
  reply: string;
  graph?: unknown;
  ok: boolean;
  note: string;
  runId?: string;
}

/** Everything the agent reaches the outside world through. Inject fakes in tests; see defaultChatDeps(). */
export interface ChatAgentDeps {
  settings(ownerId: string): ChatModelSettings | Promise<ChatModelSettings>;
  /** Stream a model ("providerId/model"). */
  stream(ownerId: string, modelId: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
  /** The text of what is attached (skills, projects, memory, files, workflows), honouring locked/unlocked. */
  context?(ownerId: string, chat: Chat, attachments: ChatAttachment[]): Promise<TurnContext>;
  /** The pictures behind stored message paths. */
  pictures?(ownerId: string, paths: string[]): Picture[];
  /** Whether a model can read pictures itself. */
  canSee?(ownerId: string, modelId: string): Promise<boolean>;
  /** Whether a model is there to use (installed, provider on). */
  available?(ownerId: string, modelId: string): Promise<boolean>;
  /** Make pictures from prompts (reference = keep that character). */
  makeImages?(o: { ownerId: string; chat: Chat; prompts: string[]; reference?: Picture; signal: AbortSignal; onStatus: (t: string) => void; onImage: (img: { path: string; name: string; prompt: string }) => void }): Promise<unknown>;
  designWorkflow?(o: { ownerId: string; modelId: string; message: string; signal: AbortSignal }): Promise<WorkflowDesign>;
  loopGuard?(): LoopChecker;
}

// ---- Planning --------------------------------------------------------------------------------------

export type Action = 'answer' | 'images' | 'ask';
export interface Plan {
  level: ChatLevel;
  action: Action;
  count: number;
  question?: string;
  buttons?: string[];
  why: string;
}

const PICTURE_ASK = /\b(make|generate|create|draw|render|paint|produce|give)\b[^.?!\n]{0,80}\b(images?|pictures?|pics?|photos?|renders?|drawings?|art(work)?)\b|\b(images?|pictures?)\s+(of|from)\s+(it|this|that|them)\b/i;
const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, een: 1, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6, zeven: 7, acht: 8 };

/** How many things the user asked for ("5 different positions", "three pictures"); undefined when no number. */
export function countIn(text: string): number | undefined {
  const m = text.match(/\b(\d{1,2})\s+(?:\w+\s+){0,2}(images?|pictures?|pics?|photos?|positions?|poses?|versions?|variations?|options?|prompts?|opstions?|postions?|diffe?rent)\b/i);
  if (m) return Math.max(1, Math.min(8, Number(m[1])));
  const w = text.toLowerCase().match(/\b(one|two|three|four|five|six|seven|eight|een|twee|drie|vier|vijf|zes|zeven|acht)\s+(?:\w+\s+){0,2}(images?|pictures?|pics?|photos?|positions?|poses?|versions?|variations?|options?|prompts?)\b/);
  return w ? WORD_NUM[w[1]] : undefined;
}

/** The plan without a model (the planner failed or is off): keywords and length. */
export function heuristicPlan(text: string, hasSkills: boolean): Plan {
  const t = text.trim();
  const images = PICTURE_ASK.test(t);
  const count = countIn(t) ?? 1;
  const hard = /\b(prove|architect\w*|refactor|debug\w*|algorithm|concurren\w*|security|vulnerab\w*|benchmark|distributed|step[- ]by[- ]step)\b/i.test(t) || t.length > 1500;
  const easy = !hasSkills && !images && (t.length <= 24 || /^(hi|hey|hello|yo|thanks|thank you|ok|okay|yes|no|sure|cool)\b/i.test(t));
  return { level: hard ? 'hard' : easy ? 'easy' : 'normal', action: images ? 'images' : 'answer', count: images ? count : 1, why: 'keywords' };
}

const PLANNER_SYSTEM = `You plan ONE turn of a chat assistant. Reply with JSON only, no other text:
{"level":"easy|normal|hard","action":"answer|images|ask","count":1,"question":"","buttons":[],"why":"short reason"}
- action "images": the user wants pictures MADE now (make/generate/create/draw an image/picture/photo). count = how many pictures (1-8; "5 different positions" = 5).
- action "ask": ONLY when the request cannot be done at all without an answer from the user. If a picture is attached, the picture IS the description — never ask for a description of what is in it. When in doubt: "answer".
- level "easy": greetings, small talk, tiny edits of the previous answer. "normal": writing prompts, following skills, normal questions. "hard": long reasoning, code, analysis, difficult tasks.
- question/buttons only for "ask": a short question and 2-5 short answer buttons.`;

function parsePlan(raw: string, fallback: Plan): Plan {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return fallback;
  try {
    const j = JSON.parse(m[0]) as Partial<Plan> & { count?: unknown };
    const level: ChatLevel = j.level === 'easy' || j.level === 'hard' || j.level === 'normal' ? j.level : fallback.level;
    let action: Action = j.action === 'images' || j.action === 'ask' || j.action === 'answer' ? j.action : fallback.action;
    // The keyword check is surer about "make pictures" than a small model: trust it when they disagree.
    if (fallback.action === 'images') action = 'images';
    if (action === 'ask' && !(typeof j.question === 'string' && j.question.trim())) action = 'answer';
    const n = Number(j.count);
    const count = action === 'images' ? Math.max(1, Math.min(8, fallback.count > 1 ? fallback.count : Number.isFinite(n) && n > 0 ? Math.round(n) : 1)) : 1;
    return {
      level,
      action,
      count,
      ...(action === 'ask' && { question: String(j.question).slice(0, 300), buttons: (Array.isArray(j.buttons) ? j.buttons : []).map(String).filter(Boolean).slice(0, 5) }),
      why: typeof j.why === 'string' && j.why.trim() ? j.why.trim().slice(0, 200) : 'planned by the desk model',
    };
  } catch {
    return fallback;
  }
}

// ---- Prompt variables (${main=man standing} … ${main}) --------------------------------------------

/**
 * Turns a prompt that uses character variables into plain text for the picture model: `${main=man standing}`
 * defines main (and is replaced by its description where it stands), later `${main}` / `${main}'s` are replaced by
 * the description. Unknown variables keep their name without the ${}.
 */
export function resolvePromptVars(prompt: string): string {
  const defs = new Map<string, string>();
  for (const m of prompt.matchAll(/\$\{\s*([\w-]+)\s*=\s*([^}]*)\}/g)) if (!defs.has(m[1])) defs.set(m[1], m[2].trim());
  let out = prompt.replace(/\$\{\s*([\w-]+)\s*=\s*([^}]*)\}/g, (_x, _n, d: string) => d.trim());
  out = out.replace(/\$\{\s*([\w-]+)\s*\}/g, (_x, n: string) => defs.get(n) ?? n);
  return out.replace(/[ \t]+/g, ' ').replace(/\s+([,.])/g, '$1').trim();
}

/** The ```prompt blocks of an answer (any fenced block when none is marked "prompt"). */
export function promptBlocks(text: string): string[] {
  const marked = [...text.matchAll(/```prompt[^\n]*\n([\s\S]*?)```/gi)].map((m) => m[1].trim()).filter(Boolean);
  if (marked.length) return marked;
  return [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1].trim()).filter(Boolean);
}

// ---- Messages --------------------------------------------------------------------------------------

const BASE = `You are HiveMind's chat assistant, running on the user's own server. Answer in the user's language. Be direct and useful.
The conversation so far is above: when the user refers to "it", "that" or "change X to Y", they mean your earlier answers — change those, don't start over.`;

function systemPrompt(chat: Chat, ctx: TurnContext, plan: Plan, pictureNote: string): string {
  const parts = [BASE];
  const preset = chatPreset(chat.preset);
  if (preset) parts.push(`Mode: ${preset.label}. ${preset.hint}`);
  parts.push(
    chat.lock === 'unlocked'
      ? 'This chat is UNLOCKED: no content limits beyond what the user asks for.'
      : 'This chat is LOCKED: keep everything safe for work. Refuse sexual or graphic content and keep to normal data.',
  );
  if (ctx.skills.length) {
    parts.push(
      `SKILLS — the user attached these on purpose. They are RULES, not suggestions: follow every instruction in them exactly (format, structure, wording, variables, what to always include). Where a skill shows a format, your output MUST use that format. Do not mention the skill, just apply it.\n\n${ctx.skills
        .map((s) => `<skill name="${s.name}">\n${s.text}\n</skill>`)
        .join('\n\n')}`,
    );
  }
  if (ctx.notes.length) parts.push(`Attached for reference (use when relevant):\n\n${ctx.notes.map((n) => `<${n.kind} name="${n.name}">\n${n.text}\n</${n.kind}>`).join('\n\n')}`);
  if (pictureNote) parts.push(pictureNote);
  if (plan.action === 'images') {
    parts.push(
      `The user wants ${plan.count} picture${plan.count > 1 ? 's' : ''} made. HiveMind makes them right after your answer from your prompts${
        pictureNote ? ", using the user's picture as the reference, so the character keeps its look" : ''
      }.
Write exactly ${plan.count} image prompt${plan.count > 1 ? 's' : ''}, each in its own fenced block that starts with \`\`\`prompt and ends with \`\`\`. ${plan.count > 1 ? 'Every prompt must be clearly different (pose, angle or action) as the user asked.' : ''}
Write each prompt the way the attached skills say (if any). Describe the character exactly as they look so they stay the same. Before the blocks write at most one short sentence. Do not ask the user to describe the picture — you can see it.`,
    );
  }
  return parts.join('\n\n');
}

function historyMessages(history: ChatTurnMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of history) {
    if (m.role === 'summary') out.push({ role: 'system', content: `Summary of the earlier conversation:\n${m.text}` });
    else if (m.role === 'user') out.push({ role: 'user', content: m.text || '(sent a picture)' });
    else if (m.role === 'assistant' && m.text.trim()) out.push({ role: 'assistant', content: m.text });
  }
  return out;
}

const VERIFY_SYSTEM = `You check an assistant's answer against RULES. Reply with JSON only: {"ok":true|false,"problems":["…"]}
- ok=false ONLY for a clear, concrete break of a rule (a required format or element missing, a forbidden thing present, the wrong number of items).
- Each problem: one short sentence saying what is wrong and what the rule wants. No style opinions.`;

// ---- The turn --------------------------------------------------------------------------------------

const stat = (model: string, startedAt: number, firstAt: number | undefined, out: number, input?: number, genMs?: number): ChatStats => {
  const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
  const gen = genMs ? genMs / 1000 : firstAt ? (Date.now() - firstAt) / 1000 : seconds;
  return {
    model,
    outputTokens: Math.round(out),
    ...(input !== undefined && { inputTokens: input }),
    seconds,
    ...(gen > 0 && out > 0 && { tokensPerSecond: Math.round((out / gen) * 10) / 10 }),
    ...(firstAt && { firstTokenSeconds: Math.round((firstAt - startedAt) / 100) / 10 }),
  };
};

async function collect(deps: ChatAgentDeps, ownerId: string, model: string, req: ChatRequest, signal: AbortSignal): Promise<string> {
  let out = '';
  for await (const c of deps.stream(ownerId, model, req, signal)) if (c.type === 'token') out += c.text;
  return out;
}

/**
 * One streaming chat turn. Yields model/status/thinking/token/verify/redo/image/artifact/stats events and ends with a
 * single `done` (the answer, also when it broke off: then meta.error says why and an `error` event comes first).
 */
export async function* chatAgentTurn(input: ChatTurnInput, deps: ChatAgentDeps): AsyncGenerator<ChatEvent> {
  const { ownerId, chat, signal } = input;
  const text = input.message.text ?? '';
  const lock = chat.lock === 'unlocked' ? 'unlocked' : 'locked';
  let answer = '';
  let model = '';
  let level: ChatLevel = 'normal';
  const startedAt = Date.now();
  let stats: ChatStats | undefined;
  const madeImages: { path: string; name: string; prompt: string }[] = [];
  let verified: boolean | undefined;
  try {
    const settings = await deps.settings(ownerId);
    const planner = settings.planner?.[lock] || settings[lock].easy;

    // What is attached: skills (rules) and reference material.
    const ctx: TurnContext = deps.context ? await deps.context(ownerId, chat, input.attachments) : { skills: [], notes: [] };

    // Pictures: this message's, else the last one the user sent in this chat (the character they are talking about).
    let picturePaths = input.message.images ?? [];
    if (!picturePaths.length) picturePaths = [...input.history].reverse().find((m) => m.role === 'user' && m.images?.length)?.images ?? [];
    const pictures = picturePaths.length && deps.pictures ? deps.pictures(ownerId, picturePaths.slice(0, 4)) : [];

    // 1. Plan.
    yield { type: 'status', text: 'Reading your message…' };
    const fallback = heuristicPlan(text, ctx.skills.length > 0);
    let plan = fallback;
    try {
      const last = [...input.history].reverse().find((m) => m.role === 'assistant')?.text ?? '';
      const raw = await collect(
        deps,
        ownerId,
        planner,
        {
          model: planner,
          json: true,
          think: false,
          temperature: 0,
          maxTokens: 300,
          messages: [
            { role: 'system', content: PLANNER_SYSTEM },
            {
              role: 'user',
              content: `Message: ${text.slice(0, 3000)}\nPictures attached: ${pictures.length}\nSkills attached: ${ctx.skills.map((s) => s.name).join(', ') || 'none'}\nPrevious answer (start): ${last.slice(0, 300) || 'none'}`,
            },
          ],
        },
        signal,
      );
      plan = parsePlan(raw, fallback);
    } catch {
      plan = fallback;
    }

    // A model attached with "/" wins; else the level's model. One that isn't there falls back to the planner model.
    const pinned = [...input.attachments].reverse().find((a) => a.kind === 'model');
    level = plan.level;
    model = pinned?.id || settings[lock][level] || planner;
    let reason = pinned ? `you attached ${pinned.name}` : `${level}: ${plan.why}`;
    if (!pinned && deps.available && !(await deps.available(ownerId, model).catch(() => false))) {
      reason = `${model} isn't available, used the desk model (${level}: ${plan.why})`;
      model = planner;
    }
    yield { type: 'model', model, level, reason };

    if (plan.action === 'ask' && plan.question) {
      yield { type: 'ask', question: plan.question, buttons: plan.buttons ?? [] };
      answer = plan.question;
      yield {
        type: 'done',
        message: { id: randomUUID(), role: 'assistant', text: answer, createdAt: new Date().toISOString(), meta: { model, level, ...(plan.buttons?.length && { buttons: plan.buttons }) } },
      };
      return;
    }

    // 2. See: a model that can't read pictures gets the picture reader's description.
    let pictureNote = '';
    let sendPictures = pictures;
    if (pictures.length) {
      const sees = deps.canSee ? await deps.canSee(ownerId, model).catch(() => false) : true;
      if (!sees) {
        const reader = settings.pictureReader?.[lock] || planner;
        yield { type: 'status', text: 'Looking at your picture…' };
        const description = await collect(
          deps,
          ownerId,
          reader,
          {
            model: reader,
            think: false,
            temperature: 0.2,
            maxTokens: 700,
            messages: [
              {
                role: 'user',
                content:
                  'Describe this picture precisely so someone can redraw the same character without seeing it: who/what, body, face, hair, clothes and colours, items, pose, art style, background. Plain sentences, no intro.',
                images: pictures,
              },
            ],
          },
          signal,
        );
        pictureNote = `The user sent a picture. Here is exactly what is in it (treat it as if you saw it):\n${description.trim()}`;
        sendPictures = [];
      } else {
        pictureNote = 'The user sent a picture (attached to their message): look at it — it shows the character/subject they mean.';
      }
    }

    // 3. Answer (+ 4. check and redo).
    const guard: LoopChecker = deps.loopGuard ? deps.loopGuard() : new LoopGuard();
    const base: ChatMessage[] = [
      { role: 'system', content: systemPrompt(chat, ctx, plan, pictureNote) },
      ...historyMessages(input.history),
      { role: 'user', content: text || '(see the picture)', ...(sendPictures.length && { images: sendPictures }) },
    ];
    const rules = ctx.skills.map((s) => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n');
    const mustCheck = ctx.skills.length > 0 || plan.action === 'images';
    let messages = base;
    for (let attempt = 1; attempt <= 3; attempt++) {
      yield { type: 'status', text: attempt > 1 ? `Writing it again (try ${attempt} of 3)…` : 'Writing…' };
      answer = '';
      let firstAt: number | undefined;
      let outTokens = 0;
      let inTokens: number | undefined;
      let genMs: number | undefined;
      let looped = false;
      const t0 = Date.now();
      for await (const chunk of deps.stream(ownerId, model, { model, messages }, signal)) {
        if (signal.aborted) break;
        if (chunk.type === 'thinking') {
          firstAt ??= Date.now();
          yield { type: 'thinking', text: chunk.text };
        } else if (chunk.type === 'token') {
          firstAt ??= Date.now();
          const verdict = guard.push(chunk.text);
          if (verdict.loop) {
            yield { type: 'loop', note: verdict.note ?? 'the answer started repeating itself — stopped it there' };
            looped = true;
            break;
          }
          answer += chunk.text;
          outTokens++;
          yield { type: 'token', text: chunk.text };
        } else if (chunk.type === 'done') {
          if (chunk.outputTokens) outTokens = chunk.outputTokens;
          inTokens = chunk.inputTokens;
          genMs = chunk.genMs;
        } else if (chunk.type === 'note') {
          yield { type: 'status', text: chunk.text };
        } else if (chunk.type === 'loading') {
          yield { type: 'status', text: `Loading ${model}…` };
        }
      }
      stats = stat(model, t0, firstAt, outTokens, inTokens, genMs);
      if (signal.aborted) throw new Error('Stopped');
      if (!answer.trim()) throw new Error(`${model} gave an empty answer${looped ? ' (it was looping)' : ''}`);

      // Pictures need prompts: a missing block is a broken rule even without a skill.
      const blocks = plan.action === 'images' ? promptBlocks(answer) : [];
      const problems: string[] = [];
      if (plan.action === 'images' && blocks.length < plan.count) problems.push(`Write exactly ${plan.count} prompts, each in its own \`\`\`prompt block (found ${blocks.length}).`);
      if (ctx.skills.length) {
        yield { type: 'status', text: 'Checking the answer against your skills…' };
        try {
          const raw = await collect(
            deps,
            ownerId,
            planner,
            {
              model: planner,
              json: true,
              think: false,
              temperature: 0,
              maxTokens: 400,
              messages: [
                { role: 'system', content: VERIFY_SYSTEM },
                { role: 'user', content: `RULES:\n${rules.slice(0, 12000)}\n\nUSER ASKED:\n${text.slice(0, 2000)}\n\nANSWER:\n${answer.slice(0, 12000)}` },
              ],
            },
            signal,
          );
          const j = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '{}') as { ok?: boolean; problems?: unknown };
          if (j.ok === false && Array.isArray(j.problems)) problems.push(...j.problems.map(String).filter(Boolean).slice(0, 6));
        } catch {
          /* the check itself failed: keep the answer */
        }
      }
      if (!problems.length) {
        verified = mustCheck ? true : undefined;
        if (mustCheck) yield { type: 'verify', ok: true, note: ctx.skills.length ? `Checked against ${ctx.skills.map((s) => s.name).join(', ')}` : 'Prompts ready' };
        break;
      }
      verified = false;
      if (attempt === 3) {
        yield { type: 'verify', ok: false, note: `Still not right after 3 tries: ${problems.join(' ')}` };
        break;
      }
      yield { type: 'verify', ok: false, note: problems.join(' ') };
      yield { type: 'redo', note: problems.join(' ') };
      messages = [
        ...base,
        { role: 'assistant', content: answer },
        { role: 'user', content: `Your answer breaks the rules:\n- ${problems.join('\n- ')}\nWrite the WHOLE answer again so it follows the attached skills exactly. Only the new answer, no apology.` },
      ];
    }
    if (stats) yield { type: 'stats', stats };

    // 5. Make the pictures.
    if (plan.action === 'images') {
      const prompts = promptBlocks(answer).slice(0, plan.count).map(resolvePromptVars).filter(Boolean);
      const label = `Making ${prompts.length} picture${prompts.length > 1 ? 's' : ''}`;
      if (!deps.makeImages) yield { type: 'status', text: 'Pictures are not set up on this server (Settings → Chat → Pictures).' };
      else if (prompts.length) {
        yield { type: 'tool', name: label, status: 'start' };
        const queue: ChatEvent[] = [];
        let wake: (() => void) | undefined;
        const push = (ev: ChatEvent) => {
          queue.push(ev);
          wake?.();
        };
        let finished = false;
        let failure: Error | undefined;
        const job = deps
          .makeImages({
            ownerId,
            chat,
            prompts,
            ...(pictures[0] && { reference: pictures[0] }),
            signal,
            onStatus: (t) => push({ type: 'status', text: t }),
            onImage: (img) => {
              madeImages.push(img);
              push({ type: 'image', path: img.path, name: img.name, prompt: img.prompt });
              push({ type: 'artifact', artifact: { kind: 'image', id: img.path, name: img.name, path: img.path } });
            },
          })
          .catch((e: Error) => {
            failure = e;
          })
          .finally(() => {
            finished = true;
            wake?.();
          });
        while (!finished || queue.length) {
          if (!queue.length) await new Promise<void>((r) => (wake = r));
          wake = undefined;
          while (queue.length) yield queue.shift()!;
        }
        await job;
        if (failure) {
          yield { type: 'tool', name: label, status: 'error', detail: (failure as Error).message };
          throw failure;
        }
        yield { type: 'tool', name: label, status: 'done' };
      }
    }

    yield {
      type: 'done',
      message: {
        id: randomUUID(),
        role: 'assistant',
        text: answer,
        ...(madeImages.length && { images: madeImages.map((i) => i.path) }),
        createdAt: new Date().toISOString(),
        meta: { model, level, ...(verified !== undefined && { verified }), ...(stats && { stats }) },
      },
    };
  } catch (err) {
    const message = signal.aborted ? 'Stopped.' : (err as Error).message || 'The chat agent failed.';
    yield { type: 'error', message };
    // The answer so far is kept (with what went wrong), so nothing the model already wrote is lost.
    yield {
      type: 'done',
      message: {
        id: randomUUID(),
        role: 'assistant',
        text: answer,
        ...(madeImages.length && { images: madeImages.map((i) => i.path) }),
        createdAt: new Date().toISOString(),
        meta: { ...(model && { model }), level, error: message, ...(stats && { stats }) },
      },
    };
  }
}
