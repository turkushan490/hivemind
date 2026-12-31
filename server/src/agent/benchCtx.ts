// R145: long context, tested for real. Lengths 4K, 16K, 32K, 64K (and with "Big memory" 128K to 1M) up to the model's own maximum and what fits in
// GPU + RAM. Each length is ONE call with a varied text (no repeated filler) that hides facts at the start, the middle
// and the end, two facts that must be combined, and a question whose answer is NOT in the text (ideas from RULER and
// NoLiMa: several depths, multi-hop, "not in the text"; the questions use other words than the facts).
//
// The server must really read the whole text: Ollama silently cuts the START off when num_ctx is smaller than the
// prompt. The tokens it reports (prompt_eval_count) and the context of the loaded model (/api/ps) are checked; a cut
// text is "cut off by the server", never the model's mistake. The ladder stops at the first length that fails twice.
import type { BenchCase } from './modelBench.js';
import type { Level } from './benchScore.js';
import { NotRun, rng, type Ask } from './benchItems.js';

export const CTX_LENGTHS = [4096, 16_384, 32_768, 65_536];
/** R303: "Big memory (slow)", only when ticked. Its steps say how far the memory goes; they are not in the rating, or a
 *  model that was asked for more would score lower than one that never was. */
export const BIG_LENGTHS = [131_072, 200_000, 262_144, 400_000, 524_288, 1_000_000];
/** Time for one step (both tries together): reading a million tokens partly from RAM takes long. */
export const stepCapMs = (tokens: number) => (tokens <= 65_536 ? 10 : tokens <= 131_072 ? 15 : tokens <= 262_144 ? 25 : tokens <= 524_288 ? 40 : 60) * 60_000;
/** Characters per token used to size the text (English prose is about 4; the check allows for less). */
const CHARS_PER_TOKEN = 4;
/** The text fills this share of the context: the questions and the answer need the rest. */
const FILL = 0.8;

const levelOf = (tokens: number): Level => (tokens <= 4096 ? 'easy' : tokens <= 16_384 ? 'normal' : 'hard');
const kTok = (n: number) => (n >= 1_000_000 ? '1M' : n % 1000 === 0 ? `${n / 1000}K` : `${Math.round(n / 1024)}K`);

// A varied text: sentences built from templates and word lists (seeded), so no two lines repeat and nothing in it
// looks like one of the facts.
const SUBJ = ['The committee', 'A delivery driver', 'The old librarian', 'Two students', 'The night porter', 'A group of cyclists', 'The orchestra', 'The baker on the corner', 'A visiting engineer', 'The ferry crew', 'The gardeners', 'A young painter', 'The school choir', 'The harbour pilot', 'A team of surveyors', 'The museum guide'];
const VERB = ['reviewed', 'repaired', 'photographed', 'discussed', 'measured', 'painted', 'cleaned', 'described', 'rebuilt', 'inspected', 'sketched', 'catalogued', 'moved', 'tested', 'sorted', 'polished'];
const OBJ = ['the wooden benches', 'a set of brass lamps', 'the quarterly figures', 'the stone bridge', 'a box of old maps', 'the station clock', 'the greenhouse roof', 'a row of bicycles', 'the spring timetable', 'the copper kettles', 'a stack of letters', 'the garden fence', 'the narrow staircase', 'a crate of apples', 'the market stalls', 'the lighthouse lens'];
const WHEN = ['early in the morning', 'after the rain stopped', 'before lunch', 'late on Friday', 'during the long holiday', 'while the market was busy', 'in the quiet afternoon', 'just after sunrise', 'on a windy evening', 'at the end of the season'];
const TAIL = ['and nobody complained.', 'and wrote a short note about it.', 'while a radio played softly.', 'because the weather was mild.', 'and then went home.', 'with more care than usual.', 'and the neighbours watched.', 'as the bells rang twice.', 'and found nothing unusual.', 'before the lights went out.'];

export interface CtxText {
  text: string;
  questions: string[];
  /** Per question: a test of the answer line. */
  judge: ((line: string) => boolean)[];
  expected: string[];
}

/** The text and the five questions for one length; `variant` gives other facts and other filler (the second try). */
export function ctxText(tokens: number, variant = 0): CtxText {
  const r = rng(`ctx|${tokens}|${variant}`);
  const pick = <T>(l: readonly T[]) => l[Math.floor(r() * l.length)];
  const num = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const code = `${pick(['KITE', 'OWL', 'MAPLE', 'RIVER', 'COMET'])}-${num(1000, 9999)}`;
  const doc = pick(['Varga', 'Okafor', 'Lindqvist', 'Moreau', 'Tanaka']);
  const locker = num(100, 999);
  const island = pick(['Texel', 'Vlieland', 'Ameland', 'Terschelling']);
  const ferry = `${num(6, 9)}:${pick(['05', '20', '35', '50'])}`;
  const person = pick(['Ilse', 'Marco', 'Femke', 'Yusuf']);
  const town = pick(['Oosterwold', 'Brakel', 'Hindeloopen', 'Vianen']);
  const hour = num(7, 11);
  const facts: [number, string][] = [
    [0.02, `Before anything else: the access code for the archive is ${code}.`],
    [0.25, `Later that year ${person} moved to the town of ${town}.`],
    [0.5, `Dr. ${doc} keeps the spare key in locker number ${locker}.`],
    [0.75, `The public library of ${town} opens every day at ${hour} o'clock.`],
    [0.93, `The first ferry to ${island} leaves at ${ferry}.`],
  ];
  // R303: a big text hides more facts, so one lucky find says nothing about the rest of it.
  const boxes = tokens > 65_536 ? ([['red', 0.12], ['green', 0.37], ['white', 0.62], ['yellow', 0.86]] as const).map(([c, at]) => ({ c, at, n: num(1000, 9999) })) : [];
  for (const b of boxes) facts.push([b.at, `The ${b.c} suitcase in the cellar weighs exactly ${b.n} grams.`]);
  facts.sort((a, b) => a[0] - b[0]);
  const target = Math.floor(tokens * FILL * CHARS_PER_TOKEN);
  const lines: string[] = [];
  let chars = 0;
  let next = 0;
  while (chars < target) {
    while (next < facts.length && chars >= facts[next][0] * target) {
      lines.push(facts[next][1]);
      chars += facts[next][1].length + 1;
      next++;
    }
    const s = `${pick(SUBJ)} ${pick(VERB)} ${pick(OBJ)} ${pick(WHEN)} ${pick(TAIL)}`;
    lines.push(s);
    chars += s.length + 1;
  }
  for (; next < facts.length; next++) lines.push(facts[next][1]);
  const has = (x: string | number) => (l: string) => l.toLowerCase().includes(String(x).toLowerCase());
  return {
    text: lines.join('\n'),
    questions: [
      'What is the archive access code?',
      `Which locker number holds the spare key of Dr. ${doc}?`,
      `At what time does the first boat to ${island} depart?`,
      `At what hour does the library open in the town ${person} moved to?`,
      'What is the phone number of the harbour master?',
      ...boxes.map((b) => `How heavy is the ${b.c} suitcase, in grams?`),
    ],
    judge: [
      has(code),
      has(locker),
      (l) => l.replace('.', ':').includes(ferry),
      (l) => new RegExp(`(^|\\D)${hour}(\\D|$)`).test(l),
      (l) => /not (in|mentioned|given|stated|found)|no (phone )?number|unknown|does ?n[o']t (say|mention)|cannot (be )?f|n\/a|\bnone\b|not provided/i.test(l) && !/\d{5,}/.test(l),
      ...boxes.map((b) => (l: string) => l.replace(/[.,\s](?=\d{3}\b)/g, '').includes(String(b.n))),
    ],
    expected: [code, String(locker), ferry, String(hour), 'not in the text', ...boxes.map((b) => String(b.n))],
  };
}

/** The answer line of question `n` (1-based): "n. ..." / "n) ..." lines. */
export function answerLine(text: string, n: number): string {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  return new RegExp(`^\\s*\\**${n}\\s*[.):]\\**\\s*(.*)$`, 'm').exec(t)?.[1]?.trim() ?? '';
}

export interface CtxDeps {
  ask: Ask;
  /** The model's own maximum context (from the server), when known. */
  maxCtx?: number;
  /** Fits this context in GPU + RAM? false/a reason = "not run: does not fit". */
  fits(tokens: number): Promise<true | string>;
  /** R308: the card that does this length and the longer ones, when they do not fit on the one that tests now. */
  later?(tokens: number): string | undefined;
  /** The context the server loaded the model with right now (Ollama /api/ps), when known. */
  realCtx?(): Promise<number | undefined>;
  now(): number;
  stop(): boolean;
  /** Steps finished before a pause, by id ("ctx.<tokens>"), and where a finished one is kept. */
  prior?: Record<string, BenchCase>;
  keep?(id: string, c: BenchCase): void;
}
export interface CtxReport {
  asked: number;
  real?: number;
  /** `notRun` = not tried (does not fit, cut off, no time): no failure. */
  tested: { tokens: number; pct: number; note?: string; notRun?: boolean; ms?: number }[];
  good?: number;
  /** R308: from this length on it still has to be done, by a card with more memory. */
  later?: number;
}
/** The steps a result has already, for the job that does the rest. */
export const stepsOf = (cases: BenchCase[] = []): Record<string, BenchCase> =>
  Object.fromEntries(CTX_LENGTHS.flatMap((n) => cases.filter((c) => c.max && c.name === `long.${kTok(n)}`).map((c) => [`ctx.${n}`, c])));

/** Was the text cut by the server? The tokens it read, or the context it loaded, are clearly less than the text. */
export function cutOff(o: { tokens: number; textChars: number; inputTokens?: number; realCtx?: number }): number | undefined {
  if (o.realCtx !== undefined && o.realCtx < o.tokens) return o.realCtx;
  // Real tokenizers give 3-5 characters per token; less than 60% of chars/4 read means the start was dropped.
  if (o.inputTokens !== undefined && o.inputTokens < (o.textChars / CHARS_PER_TOKEN) * 0.6) return o.inputTokens;
  return undefined;
}

/** The lengths a ladder asks: up to the first one past the model's own maximum. */
export function ladderLengths(maxCtx: number | undefined, o: { quick?: boolean; big?: boolean }): number[] {
  const base = (o.quick ? CTX_LENGTHS.slice(0, 2) : CTX_LENGTHS).filter((n) => maxCtx === undefined || n <= Math.max(maxCtx, 4096) || n === CTX_LENGTHS.find((x) => x > maxCtx));
  return o.big && !o.quick ? [...base, ...BIG_LENGTHS] : [...base];
}

/** Runs the ladder: one case per length (its level: 4K easy, 16K normal, longer hard), plus the `ctx` report. */
export async function runLadder(d: CtxDeps, o: { quick?: boolean; budgetMs: number; big?: boolean }): Promise<{ cases: BenchCase[]; ctx: CtxReport }> {
  const t0 = d.now();
  const lengths = ladderLengths(d.maxCtx, o);
  const cases: BenchCase[] = [];
  const ctx: CtxReport = { asked: 0, tested: [] };
  const add = (tokens: number, c: BenchCase) => void (tokens <= 65_536 && cases.push(c));
  let stopWhy: { notRun: boolean; why: string } | undefined;
  for (const tokens of lengths) {
    const big = tokens > 65_536;
    const base = { name: `long.${kTok(tokens)}`, level: levelOf(tokens), asked: `${kTok(tokens)} tokens: facts at start, middle, end, two to combine, one not in the text`, expected: '5 of 5 (4 to pass)' };
    if (big && stopWhy) break; // the reason is already in the report
    if (big && d.maxCtx !== undefined && tokens > d.maxCtx) {
      ctx.tested.push({ tokens, pct: 0, notRun: true, note: `does not fit here: the model's own maximum is ${d.maxCtx} tokens` });
      break;
    }
    if (stopWhy) {
      add(tokens, { ...base, ok: false, ...(stopWhy.notRun ? { notRun: true } : { points: 0, max: 5 }), why: stopWhy.why });
      continue;
    }
    // Longer than the model's own maximum: it cannot hold this much text. That is the model, not the harness.
    if (d.maxCtx !== undefined && tokens > d.maxCtx) {
      add(tokens, { ...base, ok: false, points: 0, max: 5, why: `the model's own maximum is ${d.maxCtx} tokens` });
      continue;
    }
    if (d.stop()) {
      stopWhy = { notRun: true, why: 'not run: the test was stopped' };
      add(tokens, { ...base, ok: false, notRun: true, why: stopWhy.why });
      continue;
    }
    if (!big && d.now() - t0 > o.budgetMs) {
      stopWhy = { notRun: true, why: 'not run: the time budget for long context was used up' };
      add(tokens, { ...base, ok: false, notRun: true, why: stopWhy.why });
      continue;
    }
    const had = d.prior?.[`ctx.${tokens}`];
    if (had?.max) {
      const pct = Math.round(((had.points ?? 0) / had.max) * 100);
      add(tokens, had);
      ctx.asked = tokens;
      ctx.tested.push({ tokens, pct, ...(!had.ok && { note: 'failed twice' }) });
      if (had.ok) ctx.good = tokens;
      else stopWhy = { notRun: false, why: `not asked: failed twice at ${kTok(tokens)}` };
      continue;
    }
    const card = d.later?.(tokens);
    if (card) {
      stopWhy = { notRun: true, why: `not run yet: this length waits for the ${card}` };
      add(tokens, { ...base, ok: false, notRun: true, why: stopWhy.why });
      ctx.later = tokens;
      continue;
    }
    const fit = await d.fits(tokens);
    if (fit !== true) {
      stopWhy = { notRun: true, why: `not run: does not fit (${fit})` };
      add(tokens, { ...base, ok: false, notRun: true, why: stopWhy.why });
      ctx.tested.push({ tokens, pct: 0, notRun: true, note: big ? `does not fit here: ${fit}` : 'does not fit' });
      continue;
    }
    ctx.asked = tokens;
    let last: { right: number; ms: number; got: string } | undefined;
    let passed = false;
    let cut: number | undefined;
    let fail: string | undefined;
    let of = 5;
    const began = d.now();
    for (const variant of [0, 1]) {
      const left = stepCapMs(tokens) - (d.now() - began);
      if (variant && (left < 30_000 || d.stop())) {
        fail = d.stop() ? 'the test was stopped' : `no time left for the second try (${stepCapMs(tokens) / 60_000} min a step)`;
        break;
      }
      const t = ctxText(tokens, variant);
      of = t.questions.length;
      const prompt = `${t.text}\n\nAnswer these questions about the text above. One line per question, as "1. ..." to "${of}. ...". If the text does not say, write "not in the text".\n${t.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`;
      const s = d.now();
      try {
        const r = await d.ask({ maxTokens: big ? 400 : 220, numCtx: tokens, capMs: left, messages: [{ role: 'user', content: prompt }] });
        const real = await d.realCtx?.().catch(() => undefined);
        cut = cutOff({ tokens, textChars: prompt.length, inputTokens: r.inputTokens, realCtx: real });
        if (cut !== undefined) break;
        const right = t.judge.filter((j, i) => j(answerLine(r.text, i + 1))).length;
        last = { right, ms: d.now() - s, got: t.questions.map((_, i) => answerLine(r.text, i + 1)).join(' | ') };
        if (right >= Math.ceil(of * 0.75)) {
          passed = true;
          break;
        }
      } catch (e) {
        fail = e instanceof NotRun ? e.message : `harness error: ${(e as Error).message}`;
        break;
      }
    }
    if (cut !== undefined) {
      ctx.real = Math.min(ctx.real ?? Infinity, cut);
      stopWhy = { notRun: true, why: `not run: the server cuts the context at about ${cut} tokens` };
      add(tokens, { ...base, ok: false, notRun: true, why: `not run: cut off by the server (it read about ${cut} of ${kTok(tokens)} tokens)` });
      ctx.tested.push({ tokens, pct: 0, notRun: true, note: `cut off by the server at ${cut}` });
      continue;
    }
    if (fail || !last) {
      stopWhy = { notRun: true, why: `not run: ${fail ?? 'no answer'} at a shorter length` };
      add(tokens, { ...base, ok: false, notRun: true, why: `not run: ${fail ?? 'no answer'}` });
      ctx.tested.push({ tokens, pct: 0, notRun: true, note: `not run: ${fail ?? 'no answer'}` });
      continue;
    }
    const pct = Math.round((last.right / of) * 100);
    const done: BenchCase = { ...base, ok: passed, points: last.right, max: of, ms: last.ms, why: passed ? `${last.right}/${of} right` : `${last.right}/${of} right, failed twice (two different texts)`, got: last.got.slice(0, 160) };
    add(tokens, done);
    d.keep?.(`ctx.${tokens}`, done);
    ctx.tested.push({ tokens, pct, ...(big && { ms: d.now() - began }), ...(!passed && { note: 'failed twice' }) });
    if (passed) ctx.good = tokens;
    else stopWhy = { notRun: false, why: `not asked: failed twice at ${kTok(tokens)}` };
  }
  return { cases, ctx };
}

/** A later test without "Big memory" keeps what an earlier one found, as long as the model still passes the 64K before it. */
export function keepBig(now: CtxReport, before?: CtxReport): CtxReport {
  const old = before?.tested.filter((t) => t.tokens > 65_536) ?? [];
  if (!old.length || now.tested.some((t) => t.tokens > 65_536)) return now;
  // The rest of the ladder comes later: kept until that is known.
  if (now.later) return { ...now, tested: [...now.tested, ...old] };
  if (now.good !== 65_536) return now;
  return { ...now, asked: Math.max(now.asked, before!.asked), tested: [...now.tested, ...old], good: Math.max(now.good, before!.good ?? 0) };
}
