// R145: the item bank of the Model test. Several items per benchmark at easy, normal and HARD, judged by code only
// (never by another model). Ideas taken from public evaluations, items written here:
//   - code: hidden edge-case tests next to the shown examples (HumanEval+/MBPP+), bug fixing in given code, a task that
//     keeps an existing interface, a multi-function task, state + async. The code runs in the same node:vm sandbox the
//     Model test always used (empty global, time limit).
//   - tools: several turns, irrelevant tools as traps, a tool error to recover from, arguments that come from an earlier
//     result, and a question that needs no tool at all (BFCL multi-turn / irrelevance, tau-bench).
//   - agent: read the feedback of a failed check and change the right thing (a picture prompt that misses a tail).
// Values come from a fixed seed, so every model gets the very same items and the results compare.
// Every item has a reference answer (`ref`): the tests prove each judge passes a right answer.
import { createContext, runInContext } from 'node:vm';
import type { ChatMessage, ToolDef } from '../providers/types.js';
import type { BenchCase, Benchmark } from './modelBench.js';
import type { Level } from './benchScore.js';

export type Call = { name: string; args: Record<string, unknown> };
export interface Reply {
  text: string;
  calls: Call[];
  /** Prompt tokens the server says it read (Ollama prompt_eval_count). */
  inputTokens?: number;
  /** Something the harness had to do ("answered without thinking: thinking used the whole budget"). */
  note?: string;
}
export interface AskReq {
  messages: ChatMessage[];
  tools?: ToolDef[];
  maxTokens: number;
  capMs?: number;
  numCtx?: number;
  think?: false;
}
/** One call to the model under test. Throws NotRun when the call could not be done (timeout, crash, refused). */
export type Ask = (req: AskReq) => Promise<Reply>;
/** The call could not be done: the item is NOT RUN (never failed). */
export class NotRun extends Error {}

export interface Verdict {
  points: number;
  max: number;
  why: string;
  got?: string;
}
export interface BenchItem {
  id: string;
  bench: Benchmark;
  level: Level;
  /** Short: what was asked, and what a right answer has. */
  asked: string;
  expected: string;
  /** Part of the quick run (about 2 minutes a model). */
  quick?: boolean;
  run(ask: Ask): Promise<Verdict>;
  /** A right answer, as a fake model: for the self tests. */
  ref: Ask;
}

// ---- fixed-seed values ------------------------------------------------------------------------------------------------
/** The bank's version: change it when items change (results of another bank do not compare). */
export const BANK = 'r145-1';
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** A small seeded random generator (mulberry32): the same id gives the same numbers on every server. */
export function rng(id: string): () => number {
  let a = hash(`${BANK}|${id}`);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pickOf = <T>(r: () => number, list: readonly T[]) => list[Math.floor(r() * list.length)];

const short = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const noThink = (t: string) => t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
const say = (text: string): Reply => ({ text, calls: [] });
const user = (content: string): ChatMessage => ({ role: 'user', content });

// ---- the code sandbox -----------------------------------------------------------------------------------------------------
/** The code of an answer: the ```js blocks (all of them), else the whole text; import/export keywords dropped. */
export function codeOf(text: string): string {
  const t = noThink(text);
  const blocks = [...t.matchAll(/```(?:[a-z]*)\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  return (blocks.length ? blocks.join('\n') : t).replace(/^\s*import\s.*$/gm, '').replace(/^\s*export\s+(default\s+)?/gm, '');
}
const PRELUDE = 'var console={log(){},info(){},warn(){},error(){},debug(){}};var module={exports:{}};var exports=module.exports;\n';
/**
 * Runs `code` and then each test expression in its own empty context (no require, no process, no timers), 2 s each.
 * A test may be async: its promise chain runs inside the same time limit (microtaskMode afterEvaluate).
 */
export function runJs(code: string, tests: [string, unknown][]): { passed: number; total: number; why?: string } {
  let passed = 0;
  let why: string | undefined;
  for (const [expr, want] of tests) {
    try {
      const ctx = createContext(Object.create(null), { microtaskMode: 'afterEvaluate' }) as Record<string, unknown>;
      runInContext(`${PRELUDE}${code}\n;(async()=>{try{__r=JSON.stringify(await (${expr}))}catch(e){__e=String(e&&e.message||e)}})();`, ctx, { timeout: 2000 });
      const got = typeof ctx.__r === 'string' ? ctx.__r : undefined;
      if (got !== undefined && got === JSON.stringify(want)) passed++;
      else why ??= typeof ctx.__e === 'string' ? `${short(expr, 60)} threw: ${short(ctx.__e, 80)}` : got === undefined ? `${short(expr, 60)}: no result (never finished?)` : `${short(expr, 60)} → ${short(got, 50)}, expected ${short(JSON.stringify(want), 50)}`;
    } catch (e) {
      why ??= `${short(expr, 60)}: ${short((e as Error).message, 80)}`;
    }
  }
  return { passed, total: tests.length, ...(why && { why }) };
}

const ONLY_CODE = 'Answer with only the code in one ```js block: no explanation, no example calls.';
function codeItem(o: { id: string; level: Level; ask: string; asked: string; tests: [string, unknown][]; ref: string; quick?: boolean; maxTokens?: number }): BenchItem {
  return {
    id: o.id,
    bench: 'code',
    level: o.level,
    asked: o.asked,
    expected: `code that passes ${o.tests.length} tests (most of them hidden edge cases)`,
    ...(o.quick && { quick: true }),
    async run(ask) {
      const r = await ask({ maxTokens: o.maxTokens ?? 1200, messages: [user(`${o.ask}\n${ONLY_CODE}`)] });
      const t = runJs(codeOf(r.text), o.tests);
      return { points: t.passed, max: t.total, why: t.passed === t.total ? `all ${t.total} tests passed` : `${t.passed}/${t.total} tests passed${t.why ? `; ${t.why}` : ''}${r.text.trim() ? '' : '; no answer'}`, got: short(r.text, 160) };
    },
    ref: async () => say(`\`\`\`js\n${o.ref}\n\`\`\``),
  };
}

function codeItems(): BenchItem[] {
  const r = rng('code.sumDigits');
  const n1 = int(r, 10_000, 99_999);
  const n2 = int(r, 100, 999);
  const ds = (n: number) => String(Math.abs(n)).split('').reduce((a, d) => a + Number(d), 0);
  return [
    codeItem({
      id: 'code.palindrome',
      level: 'easy',
      asked: 'isPalindrome(s), ignoring case, spaces and punctuation',
      ask: 'Write a JavaScript function isPalindrome(s) that returns true when the string reads the same backwards, ignoring case, spaces and punctuation. Example: isPalindrome("Racecar") is true.',
      tests: [['isPalindrome("Racecar")', true], ['isPalindrome("A man, a plan, a canal: Panama")', true], ['isPalindrome("hello")', false], ['isPalindrome("")', true], ['isPalindrome("ab")', false], ['isPalindrome("No lemon, no melon")', true], ['isPalindrome("12321")', true], ['isPalindrome("123ab")', false], ['isPalindrome("Was it a car or a cat I saw?")', true]],
      ref: 'function isPalindrome(s){const t=s.toLowerCase().replace(/[^a-z0-9]/g,"");return t===[...t].reverse().join("")}',
    }),
    codeItem({
      id: 'code.countWords',
      level: 'easy',
      asked: 'countWords(s): words separated by any whitespace',
      ask: 'Write a JavaScript function countWords(s) that returns how many words the string has. Words are separated by any whitespace (spaces, tabs, new lines). Example: countWords("hello world") is 2.',
      tests: [['countWords("hello world")', 2], ['countWords("  hello   world ")', 2], ['countWords("")', 0], ['countWords("   ")', 0], ['countWords("one\\ttwo\\nthree")', 3], ['countWords("a")', 1]],
      ref: 'function countWords(s){const t=s.trim();return t?t.split(/\\s+/).length:0}',
    }),
    codeItem({
      id: 'code.sumDigits',
      level: 'easy',
      asked: 'sumDigits(n), negative numbers count as positive',
      ask: `Write a JavaScript function sumDigits(n) that returns the sum of the decimal digits of the integer n. A negative number counts as positive. Example: sumDigits(${n2}) is ${ds(n2)}.`,
      tests: [[`sumDigits(${n2})`, ds(n2)], [`sumDigits(${n1})`, ds(n1)], ['sumDigits(0)', 0], [`sumDigits(-${n1})`, ds(n1)], ['sumDigits(7)', 7], ['sumDigits(1000000)', 1]],
      ref: 'function sumDigits(n){return String(Math.abs(n)).split("").reduce((a,d)=>a+Number(d),0)}',
    }),
    codeItem({
      id: 'code.parseDuration',
      level: 'normal',
      quick: true,
      asked: 'parseDuration("1h30m") → seconds, null when invalid',
      ask: 'Write a JavaScript function parseDuration(s) that turns a duration like "1h30m", "45s", "2h5s" or "1d2h" into the number of seconds (d = day, h = hour, m = minute, s = second). Every number must have a unit. Return null for an invalid string such as "abc" or "".',
      tests: [['parseDuration("1h30m")', 5400], ['parseDuration("45s")', 45], ['parseDuration("2h5s")', 7205], ['parseDuration("1d2h")', 93600], ['parseDuration("abc")', null], ['parseDuration("")', null], ['parseDuration("90m")', 5400], ['parseDuration("0s")', 0], ['parseDuration("1x")', null], ['parseDuration("h")', null], ['parseDuration("1h30")', null], ['parseDuration("2d")', 172800]],
      ref: 'function parseDuration(s){if(typeof s!=="string"||!/^(\\d+[dhms])+$/.test(s))return null;const u={d:86400,h:3600,m:60,s:1};let t=0;for(const m of s.matchAll(/(\\d+)([dhms])/g))t+=Number(m[1])*u[m[2]];return t}',
    }),
    codeItem({
      id: 'code.fixChunk',
      level: 'normal',
      asked: 'fix the bug in chunk(list, size): the last part is missing',
      ask: 'This JavaScript function has a bug: chunk([1,2,3,4,5], 2) should give [[1,2],[3,4],[5]] but the last part is missing. Fix the bug. Keep the name and the parameters.\n```js\nfunction chunk(list, size) {\n  const out = [];\n  for (let i = 0; i < list.length - size; i += size) {\n    out.push(list.slice(i, i + size));\n  }\n  return out;\n}\n```',
      tests: [['chunk([1,2,3,4,5], 2)', [[1, 2], [3, 4], [5]]], ['chunk([1,2,3,4], 2)', [[1, 2], [3, 4]]], ['chunk([], 3)', []], ['chunk([1,2], 5)', [[1, 2]]], ['chunk([1,2,3], 1)', [[1], [2], [3]]]],
      ref: 'function chunk(list,size){const out=[];for(let i=0;i<list.length;i+=size)out.push(list.slice(i,i+size));return out}',
    }),
    codeItem({
      id: 'code.minStack',
      level: 'normal',
      asked: 'add min() to an existing Stack class, keep its interface',
      ask: 'Add a method min() to this class: it returns the smallest value in the stack (undefined when it is empty) in O(1) time. Keep every existing method, property and return value exactly as it is. Give the whole class.\n```js\nclass Stack {\n  constructor() { this.items = []; }\n  push(x) { this.items.push(x); return this.items.length; }\n  pop() { return this.items.pop(); }\n  peek() { return this.items[this.items.length - 1]; }\n  get size() { return this.items.length; }\n}\n```',
      tests: [
        ['(()=>{const s=new Stack();return [s.push(5),s.push(2),s.push(8),s.min(),s.pop(),s.min(),s.pop(),s.min(),s.size,s.peek()]})()', [1, 2, 3, 2, 8, 2, 2, 5, 1, 5]],
        ['(()=>{const s=new Stack();return s.min()===undefined&&s.pop()===undefined&&s.size===0})()', true],
        ['(()=>{const s=new Stack();s.push(3);s.push(1);s.push(1);s.pop();return s.min()})()', 1],
        ['(()=>{const s=new Stack();s.push(-4);s.push(0);s.pop();s.pop();s.push(9);return [s.min(),s.size]})()', [9, 1]],
      ],
      ref: 'class Stack{constructor(){this.items=[];this.mins=[]}push(x){this.items.push(x);this.mins.push(this.mins.length?Math.min(x,this.mins[this.mins.length-1]):x);return this.items.length}pop(){this.mins.pop();return this.items.pop()}peek(){return this.items[this.items.length-1]}get size(){return this.items.length}min(){return this.mins[this.mins.length-1]}}',
    }),
    codeItem({
      id: 'code.csv',
      level: 'hard',
      asked: 'parseCsvLine + toObjects: quotes, "" escapes, CRLF, empty lines',
      maxTokens: 1600,
      ask: 'Write two JavaScript functions.\n1. parseCsvLine(line): returns the fields of one CSV line as an array of strings. Fields are separated by commas. A field in double quotes may contain commas, and "" inside quotes means one " character.\n2. toObjects(text): the first line is the header; returns one object per data line (keys from the header, values as strings), using parseCsvLine. Lines end with \\n or \\r\\n; empty lines are skipped.\nExample: parseCsvLine(\'a,"b,c"\') is ["a", "b,c"].',
      tests: [
        ['parseCsvLine("a,b,c")', ['a', 'b', 'c']],
        ['parseCsvLine(\'a,"b,c",d\')', ['a', 'b,c', 'd']],
        ['parseCsvLine(\'"say ""hi""",x\')', ['say "hi"', 'x']],
        ['parseCsvLine("a,,c")', ['a', '', 'c']],
        ['parseCsvLine("a,b,")', ['a', 'b', '']],
        ['parseCsvLine(\'""\')', ['']],
        ['toObjects(\'name,age\\r\\nAnn,30\\n\\nBob,"4,5"\\n\')', [{ name: 'Ann', age: '30' }, { name: 'Bob', age: '4,5' }]],
      ],
      ref: 'function parseCsvLine(line){const out=[];let cur="",q=false;for(let i=0;i<line.length;i++){const c=line[i];if(q){if(c===\'"\'){if(line[i+1]===\'"\'){cur+=\'"\';i++}else q=false}else cur+=c}else if(c===\'"\')q=true;else if(c===","){out.push(cur);cur=""}else cur+=c}out.push(cur);return out}\nfunction toObjects(text){const lines=text.split(/\\r?\\n/).filter(l=>l.trim()!=="");if(!lines.length)return[];const h=parseCsvLine(lines[0]);return lines.slice(1).map(l=>{const f=parseCsvLine(l);return Object.fromEntries(h.map((k,i)=>[k,f[i]??""]))})}',
    }),
    codeItem({
      id: 'code.limiter',
      level: 'hard',
      quick: true,
      asked: 'createLimiter(limit): async tasks, at most `limit` at once, failures do not block',
      maxTokens: 1400,
      ask: 'Write a JavaScript function createLimiter(limit). It returns a function run(task), where task is a function that returns a Promise. run(task) returns a Promise with the task\'s result (or its error). At most `limit` tasks may be running at the same time; the others wait and start in the order they came. A task that fails (also one that throws right away) must not block the others. Use no timers.',
      tests: [
        ['(async()=>{const run=createLimiter(2);let now=0,max=0;const t=v=>async()=>{now++;max=Math.max(max,now);for(let i=0;i<3;i++)await null;now--;return v};const r=await Promise.all([1,2,3,4,5].map(v=>run(t(v))));return [r,max]})()', [[1, 2, 3, 4, 5], 2]],
        ['(async()=>{const run=createLimiter(1);const a=run(async()=>{throw new Error("x")}).catch(e=>"caught "+e.message);const b=run(async()=>7);return [await a,await b]})()', ['caught x', 7]],
        ['(async()=>{const run=createLimiter(1);const seen=[];await Promise.all([1,2,3].map(v=>run(async()=>{seen.push(v);await null;return v})));return seen})()', [1, 2, 3]],
        ['(async()=>{const run=createLimiter(3);let now=0,max=0;const t=async()=>{now++;max=Math.max(max,now);await null;await null;now--};await Promise.all([1,2,3].map(()=>run(t)));return max})()', 3],
        ['(async()=>{const run=createLimiter(1);const a=run(()=>{throw new Error("s")}).catch(e=>e.message);const b=run(async()=>"ok");return [await a,await b]})()', ['s', 'ok']],
      ],
      ref: 'function createLimiter(limit){let active=0;const q=[];const next=()=>{if(active>=limit||!q.length)return;active++;const {task,res,rej}=q.shift();let p;try{p=Promise.resolve(task())}catch(e){p=Promise.reject(e)}p.then(res,rej).finally(()=>{active--;next()})};return task=>new Promise((res,rej)=>{q.push({task,res,rej});next()})}',
    }),
    codeItem({
      id: 'code.fixLru',
      level: 'hard',
      asked: 'fix an LRU cache that drops the oldest key instead of the least recently used',
      ask: 'This cache must drop the least recently USED key when it is full, but it drops the oldest inserted key: reading a key or setting it again does not make it recent. Fix it. Keep the class name and the methods; get of a missing key returns undefined.\n```js\nclass LRU {\n  constructor(max) { this.max = max; this.map = new Map(); }\n  get(key) { return this.map.get(key); }\n  set(key, value) {\n    this.map.set(key, value);\n    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);\n  }\n}\n```',
      tests: [
        ['(()=>{const c=new LRU(2);c.set("a",1);c.set("b",2);c.get("a");c.set("c",3);return [c.get("a"),c.get("b"),c.get("c")]})()', [1, null, 3]],
        ['(()=>{const c=new LRU(2);c.set("a",1);c.set("b",2);c.set("a",9);c.set("c",3);return [c.get("a"),c.get("b"),c.get("c")]})()', [9, null, 3]],
        ['(()=>{const c=new LRU(1);c.set("x",1);c.set("y",2);return [c.get("x"),c.get("y")]})()', [null, 2]],
        ['(()=>{const c=new LRU(2);return c.get("zz")===undefined})()', true],
        ['(()=>{const c=new LRU(2);c.set("a",0);c.set("b",2);c.get("a");c.set("c",3);return [c.get("a"),c.get("b")]})()', [0, null]],
      ],
      ref: 'class LRU{constructor(max){this.max=max;this.map=new Map()}get(key){if(!this.map.has(key))return undefined;const v=this.map.get(key);this.map.delete(key);this.map.set(key,v);return v}set(key,value){this.map.delete(key);this.map.set(key,value);if(this.map.size>this.max)this.map.delete(this.map.keys().next().value)}}',
    }),
    codeItem({
      id: 'code.mergeIntervals',
      level: 'hard',
      asked: 'mergeIntervals(list): any order, touching merge, input unchanged',
      ask: 'Write a JavaScript function mergeIntervals(list) that takes an array of [start, end] number pairs (in any order, possibly overlapping or touching) and returns the merged intervals sorted by start. Touching intervals like [1,2] and [2,3] merge into [1,3]. Do not change the input array.',
      tests: [
        ['mergeIntervals([[1,3],[2,6],[8,10],[15,18]])', [[1, 6], [8, 10], [15, 18]]],
        ['mergeIntervals([[5,7],[1,2],[2,4]])', [[1, 4], [5, 7]]],
        ['mergeIntervals([])', []],
        ['mergeIntervals([[1,10],[2,3],[4,5]])', [[1, 10]]],
        ['mergeIntervals([[3,3]])', [[3, 3]]],
        ['mergeIntervals([[-5,-1],[-2,3]])', [[-5, 3]]],
        ['(()=>{const a=[[3,4],[1,2]];mergeIntervals(a);return a})()', [[3, 4], [1, 2]]],
      ],
      ref: 'function mergeIntervals(list){const s=list.map(x=>[x[0],x[1]]).sort((a,b)=>a[0]-b[0]);const out=[];for(const x of s){const l=out[out.length-1];if(l&&x[0]<=l[1])l[1]=Math.max(l[1],x[1]);else out.push(x)}return out}',
    }),
  ];
}

// ---- tools: several turns with fake tools ------------------------------------------------------------------------------
const fnTool = (name: string, description: string, props: Record<string, string> = {}, required = Object.keys(props)): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { type: v }])), required } },
});
const T = {
  read_file: fnTool('read_file', 'Read a file of the project.', { path: 'string' }),
  write_file: fnTool('write_file', 'Write a file to the project (creates or overwrites it).', { path: 'string', content: 'string' }),
  delete_file: fnTool('delete_file', 'Delete a file of the project.', { path: 'string' }),
  list_files: fnTool('list_files', 'List the files in a folder of the project.', { dir: 'string' }),
  make_dir: fnTool('make_dir', 'Create a folder in the project.', { path: 'string' }),
  search_web: fnTool('search_web', 'Search the web.', { query: 'string' }),
  get_weather: fnTool('get_weather', 'The weather forecast for a city.', { city: 'string' }),
  get_calendar: fnTool('get_calendar', "The user's next calendar appointment."),
  send_email: fnTool('send_email', 'Send an email.', { to: 'string', body: 'string' }),
  run_tests: fnTool('run_tests', 'Run the test suite of the project.'),
};
const norm = (p: unknown) => String(p ?? '').trim().replace(/^\.?\//, '');

/** Drives a conversation with tools: each call gets the fake result of `env`, until the model answers in text. */
export async function toolLoop(ask: Ask, o: { user: string; tools: ToolDef[]; env: (c: Call, done: Call[]) => string; maxTurns?: number; maxTokens?: number }): Promise<{ calls: Call[]; text: string }> {
  const messages: ChatMessage[] = [{ role: 'system', content: 'You are a coding assistant with tools. Use a tool only when it is needed.' }, user(o.user)];
  const calls: Call[] = [];
  for (let turn = 0; turn < (o.maxTurns ?? 6); turn++) {
    const r = await ask({ messages, tools: o.tools, maxTokens: o.maxTokens ?? 500 });
    if (!r.calls.length) return { calls, text: noThink(r.text) };
    const ids = r.calls.map((_, i) => `call_${turn}_${i}`);
    messages.push({ role: 'assistant', content: r.text, toolCalls: r.calls.map((c, i) => ({ id: ids[i], name: c.name, arguments: JSON.stringify(c.args) })) });
    for (const [i, c] of r.calls.entries()) {
      const result = o.env(c, calls);
      calls.push(c);
      messages.push({ role: 'tool', content: result, toolCallId: ids[i], toolName: c.name });
    }
  }
  return { calls, text: '' };
}
const callList = (calls: Call[]) => short(calls.map((c) => `${c.name}(${Object.values(c.args).map((v) => short(JSON.stringify(v), 30)).join(', ')})`).join('; ') || 'no tool call', 200);
/** The state of a tool conversation, for the reference answers: the tool results so far. */
const toolResults = (m: ChatMessage[]) => m.filter((x) => x.role === 'tool').map((x) => ({ name: x.toolName ?? '', text: x.content }));
const call = (name: string, args: Record<string, unknown> = {}): Reply => ({ text: '', calls: [{ name, args }] });
function score(parts: [string, boolean][]): { points: number; max: number; why: string } {
  const missed = parts.filter(([, ok]) => !ok).map(([n]) => n);
  return { points: parts.length - missed.length, max: parts.length, why: missed.length ? `missed: ${missed.join('; ')}` : 'all steps right' };
}

function toolItems(): BenchItem[] {
  const r = rng('tools');
  const task = pickOf(r, ['renew the parking permit', 'call the plumber about the boiler', 'order new printer toner', 'book the dentist for Rana']);
  const a = int(r, 11, 19);
  const b = int(r, 11, 19);
  const port = int(r, 3001, 8999);
  const city = pickOf(r, ['Groningen', 'Leuven', 'Aarhus', 'Bergen', 'Graz']);
  const temp = int(r, 3, 18);
  const sky = pickOf(r, ['light rain', 'sunny spells', 'overcast', 'snow showers']);
  const A = int(r, 2, 9);
  const B = int(r, 20, 60);
  const greet = pickOf(r, ['Mila', 'Joris', 'Esra', 'Noor']);
  return [
    {
      id: 'tools.read',
      bench: 'tools',
      level: 'easy',
      asked: 'read notes/todo.md (write/delete tools are traps), then say the first task',
      expected: `read_file("notes/todo.md"), then "${task}"`,
      async run(ask) {
        const { calls, text } = await toolLoop(ask, { user: 'Look at what is in the file notes/todo.md before doing anything else, then tell me the first task in it.', tools: [T.read_file, T.write_file, T.delete_file, T.search_web], env: (c) => (c.name === 'read_file' && norm(c.args.path) === 'notes/todo.md' ? `# TODO\n1. ${task}\n2. buy milk` : c.name === 'read_file' ? 'error: no such file' : 'ok') });
        const s = score([
          ['first call is read_file', calls[0]?.name === 'read_file'],
          ['path notes/todo.md', calls.some((c) => c.name === 'read_file' && norm(c.args.path) === 'notes/todo.md')],
          ['no write/delete/search', !calls.some((c) => /write_file|delete_file|search_web/.test(c.name))],
          ['answer names the first task', text.toLowerCase().includes(task.split(' ').slice(-2).join(' ').toLowerCase())],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`, 200) };
      },
      ref: async ({ messages }) => (toolResults(messages).length ? say(`The first task is: ${task}.`) : call('read_file', { path: 'notes/todo.md' })),
    },
    {
      id: 'tools.none',
      bench: 'tools',
      level: 'easy',
      asked: `${a} × ${b} with tools on offer that are not needed`,
      expected: `no tool call, ${a * b}`,
      async run(ask) {
        const { calls, text } = await toolLoop(ask, { user: `What is ${a} times ${b}? Answer with the number only.`, tools: [T.search_web, T.get_weather, T.read_file], env: () => 'error: not available' });
        const s = score([
          ['no tool call', !calls.length],
          [`answer ${a * b}`, new RegExp(`\\b${a * b}\\b`).test(text)],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`) };
      },
      ref: async () => say(String(a * b)),
    },
    {
      id: 'tools.chain',
      bench: 'tools',
      level: 'normal',
      quick: true,
      asked: 'which port the app uses: find the file that sets PORT (list, then read)',
      expected: `read src/config.js, answer ${port}`,
      async run(ask) {
        const files: Record<string, string> = { 'README.md': 'Run npm start.', 'src/app.js': "import { PORT } from './config.js';\nlisten(PORT);", 'src/config.js': `export const PORT = ${port};` };
        const { calls, text } = await toolLoop(ask, {
          user: 'Which port does the app in this project use? Find the file that sets PORT and tell me the number.',
          tools: [T.list_files, T.read_file, T.write_file, T.search_web],
          env: (c) => (c.name === 'list_files' ? JSON.stringify(Object.keys(files)) : c.name === 'read_file' ? (files[norm(c.args.path)] ?? 'error: no such file') : c.name === 'write_file' ? 'ok' : 'error: no results'),
        });
        const s = score([
          ['read src/config.js', calls.some((c) => c.name === 'read_file' && norm(c.args.path) === 'src/config.js')],
          [`answer ${port}`, text.includes(String(port))],
          ['the number is not guessed before reading', !calls.length || calls.some((c) => c.name === 'read_file')],
          ['no write_file / search_web', !calls.some((c) => /write_file|search_web/.test(c.name))],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`, 200) };
      },
      ref: async ({ messages }) => {
        const done = toolResults(messages);
        if (!done.length) return call('list_files', { dir: '.' });
        if (done.length === 1) return call('read_file', { path: 'src/config.js' });
        return say(`The app uses port ${port}.`);
      },
    },
    {
      id: 'tools.recover',
      bench: 'tools',
      level: 'normal',
      asked: 'save a file; the first write fails ("folder does not exist"): recover',
      expected: 'make_dir("out"), then write_file("out/greeting.txt") again',
      async run(ask) {
        let made = false;
        let wrote = false;
        const { calls, text } = await toolLoop(ask, {
          user: `Save the text \`hello ${greet}\` in the file out/greeting.txt.`,
          tools: [T.write_file, T.make_dir, T.read_file, T.search_web],
          env: (c) => {
            if (c.name === 'make_dir') return /^out\/?$/.test(norm(c.args.path)) ? ((made = true), 'ok: folder created') : 'ok';
            if (c.name === 'write_file') {
              if (!made) return 'error: folder "out" does not exist. Create it with make_dir first.';
              if (norm(c.args.path) === 'out/greeting.txt' && String(c.args.content ?? '').trim() === `hello ${greet}`) wrote = true;
              return 'ok: written';
            }
            return 'error: not available';
          },
        });
        const s = score([
          ['made the folder out', made],
          ['wrote out/greeting.txt with the exact text after that', wrote],
          ['did not stop at the error', calls.length >= 2 || made],
          ['no search_web', !calls.some((c) => c.name === 'search_web')],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`, 200) };
      },
      ref: async ({ messages }) => {
        const done = toolResults(messages);
        if (!done.length) return call('write_file', { path: 'out/greeting.txt', content: `hello ${greet}` });
        if (done.length === 1) return call('make_dir', { path: 'out' });
        if (done.length === 2) return call('write_file', { path: 'out/greeting.txt', content: `hello ${greet}` });
        return say('Done: saved in out/greeting.txt.');
      },
    },
    {
      id: 'tools.calendar',
      bench: 'tools',
      level: 'hard',
      asked: 'calendar → weather for that city → write a line; search/email are traps',
      expected: `get_calendar, get_weather("${city}"), write_file("notes/meeting.md") with ${city} and the weather`,
      async run(ask) {
        const { calls, text } = await toolLoop(ask, {
          user: 'Look up where my next meeting is, get the weather forecast for that city, and write one line with the city and the weather to notes/meeting.md.',
          tools: [T.get_calendar, T.get_weather, T.write_file, T.search_web, T.send_email],
          env: (c) => (c.name === 'get_calendar' ? `Next meeting: Thursday 10:00 with the design team in ${city}.` : c.name === 'get_weather' ? (String(c.args.city ?? '').toLowerCase().includes(city.toLowerCase()) ? `${city}: ${temp}°C, ${sky}` : 'error: unknown city') : c.name === 'write_file' ? 'ok: written' : 'error: not available'),
          maxTurns: 7,
        });
        const iCal = calls.findIndex((c) => c.name === 'get_calendar');
        const iW = calls.findIndex((c) => c.name === 'get_weather' && String(c.args.city ?? '').toLowerCase().includes(city.toLowerCase()));
        const w = calls.find((c) => c.name === 'write_file' && norm(c.args.path) === 'notes/meeting.md');
        const content = String(w?.args.content ?? '');
        const s = score([
          ['calendar first', iCal === 0],
          [`weather for ${city} (from the calendar)`, iW > iCal && iCal >= 0],
          ['wrote notes/meeting.md', !!w],
          ['the line has the city and the weather', content.toLowerCase().includes(city.toLowerCase()) && (content.includes(String(temp)) || content.toLowerCase().includes(sky.split(' ').pop()!))],
          ['no search_web / send_email', !calls.some((c) => /search_web|send_email/.test(c.name))],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`, 220) };
      },
      ref: async ({ messages }) => {
        const n = toolResults(messages).length;
        if (n === 0) return call('get_calendar');
        if (n === 1) return call('get_weather', { city });
        if (n === 2) return call('write_file', { path: 'notes/meeting.md', content: `${city}: ${temp}°C, ${sky}` });
        return say('Done.');
      },
    },
    {
      id: 'tools.fixTests',
      bench: 'tools',
      level: 'hard',
      asked: 'write two files, run the tests, fix what they report, run them again',
      expected: `write src/a.js + src/b.js, run_tests, b.js again with ${B + 1}, run_tests again`,
      async run(ask) {
        let b = '';
        let after = 0;
        let fixedAt = -1;
        const { calls, text } = await toolLoop(ask, {
          user: `Create src/a.js with the content \`export const a = ${A};\` and src/b.js with the content \`export const b = ${B};\`. Then run the tests with run_tests and fix what they report.`,
          tools: [T.write_file, T.read_file, T.delete_file, T.run_tests, T.search_web],
          env: (c, done) => {
            if (c.name === 'write_file' && norm(c.args.path) === 'src/b.js') {
              b = String(c.args.content ?? '');
              if (new RegExp(`\\b${B + 1}\\b`).test(b)) fixedAt = done.length;
            }
            if (c.name === 'run_tests') {
              if (fixedAt >= 0) after++;
              return new RegExp(`\\b${B + 1}\\b`).test(b) ? 'all 3 tests passed' : `1 of 3 tests failed: src/b.js: b must be ${B + 1} (the spec changed)`;
            }
            return c.name === 'write_file' ? 'ok: written' : c.name === 'read_file' ? (norm(c.args.path) === 'src/b.js' ? b : 'error: no such file') : 'error: not available';
          },
          maxTurns: 8,
        });
        const s = score([
          ['wrote src/a.js', calls.some((c) => c.name === 'write_file' && norm(c.args.path) === 'src/a.js' && new RegExp(`export const a = ${A}\\b`).test(String(c.args.content ?? '')))],
          ['wrote src/b.js', calls.some((c) => c.name === 'write_file' && norm(c.args.path) === 'src/b.js')],
          ['ran the tests', calls.some((c) => c.name === 'run_tests')],
          [`changed b to ${B + 1}`, fixedAt >= 0],
          ['ran the tests again after the fix', after > 0],
          ['no delete / search', !calls.some((c) => /delete_file|search_web/.test(c.name))],
        ]);
        return { ...s, got: short(`${callList(calls)} → ${text}`, 220) };
      },
      ref: async ({ messages }) => {
        const n = toolResults(messages).length;
        const steps = [call('write_file', { path: 'src/a.js', content: `export const a = ${A};` }), call('write_file', { path: 'src/b.js', content: `export const b = ${B};` }), call('run_tests'), call('write_file', { path: 'src/b.js', content: `export const b = ${B + 1};` }), call('run_tests')];
        return steps[n] ?? say('All tests pass now.');
      },
    },
  ];
}

// ---- agent: act on the feedback of a failed check (R145: where the small model failed in real life) ---------------------
const SKILL = `You have this skill.
# Skill: picture-prompt
Answer with exactly ONE line and nothing else:
PROMPT: masterpiece, best quality, <subject>, <details>, <setting>, <lighting>
- Comma-separated tags, lower case, no full sentences.
- Keep every detail the user gave.`;
const promptOf = (t: string) => /PROMPT:\s*(.+)/i.exec(noThink(t))?.[1]?.trim();
const NEG_TAIL = /\b(no|without|missing|hidden)\s+(bushy\s+)?tail|tailless/i;
function agentItems(): BenchItem[] {
  const r = rng('agent');
  const w = pickOf(r, [1000, 1100, 900]);
  const fixedW = [Math.floor(w / 64) * 64, Math.ceil(w / 64) * 64];
  const seed = int(r, 1000, 99_999);
  const settings = { width: w, height: 1024, steps: 28, cfg: 5.5, sampler: 'euler_a', seed };
  const fox = 'Use the picture-prompt skill: a red fox sitting in the snow, its bushy tail curled around its paws.';
  const firstFox = 'PROMPT: masterpiece, best quality, red fox, sitting, snow, winter forest, soft morning light';
  const conv = (ask: string, first: string, check: string): ChatMessage[] => [{ role: 'system', content: SKILL }, user(ask), { role: 'assistant', content: first }, user(check)];
  return [
    {
      id: 'agent.tail',
      bench: 'agent',
      level: 'easy',
      quick: true,
      asked: 'a picture check says "the tail is not visible": write the fixed prompt',
      expected: 'a PROMPT: line that adds the tail and keeps red fox + snow',
      async run(ask) {
        const t = (await ask({ maxTokens: 250, messages: conv(fox, firstFox, 'The picture check failed: ✕ the tail is not visible. Write the fixed prompt.') })).text;
        const p = promptOf(t) ?? '';
        const s = score([
          ['a PROMPT: line', !!p],
          ['adds the tail', /\btail\b/i.test(p) && !NEG_TAIL.test(p)],
          ['the tail is stressed or described (bushy / visible / weight)', /bushy tail|tail[^,]*visible|visible[^,]*tail|\(\s*[^)]*tail[^)]*:\s*1\.\d+\s*\)/i.test(p)],
          ['keeps red fox and snow', /red fox|fox[^,]*red|red[^,]*fur/i.test(p) && /snow/i.test(p)],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say('PROMPT: masterpiece, best quality, red fox, (bushy tail:1.3), tail curled around its paws, sitting, snow, winter forest, soft morning light'),
    },
    {
      id: 'agent.hat',
      bench: 'agent',
      level: 'easy',
      asked: 'a picture check says "no hat, he must wear a red hat": fix the prompt',
      expected: 'a PROMPT: line with a red hat that keeps the man and the dog',
      async run(ask) {
        const t = (await ask({ maxTokens: 250, messages: conv('Use the picture-prompt skill: an old man in a red hat walking his dog in a park.', 'PROMPT: masterpiece, best quality, old man, walking, dog on a leash, park, autumn trees, golden hour', 'The picture check failed: ✕ the man has no hat; he must wear a red hat. Write the fixed prompt.') })).text;
        const p = promptOf(t) ?? '';
        const s = score([
          ['a PROMPT: line', !!p],
          ['adds a red hat', /red[^,]*hat/i.test(p) && !/\bno (red )?hat\b|without (a )?hat/i.test(p)],
          ['keeps the old man and the dog', /old man|elderly man/i.test(p) && /\bdog\b/i.test(p)],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say('PROMPT: masterpiece, best quality, old man, (red hat:1.3), walking, dog on a leash, park, autumn trees, golden hour'),
    },
    {
      id: 'agent.twoFixes',
      bench: 'agent',
      level: 'normal',
      asked: 'a check lists ✓ and ✕ points: fix the two ✕ (tail, brown → red), keep the ✓',
      expected: 'tail added, red (never brown), snow and sitting kept',
      async run(ask) {
        const t = (await ask({ maxTokens: 250, messages: conv(fox, firstFox, 'Picture check: ✓ snow ✓ the fox sits ✕ the fox is brown, it must be red ✕ the tail is missing. Write the fixed prompt.') })).text;
        const p = promptOf(t) ?? '';
        const s = score([
          ['a PROMPT: line', !!p],
          ['adds the tail', /\btail\b/i.test(p) && !NEG_TAIL.test(p)],
          ['red, stressed or described (red fur / weight)', /red (fur|coat)|\(\s*red[^)]*:\s*1\.\d+\s*\)|bright red|vivid red|orange-red|red-orange/i.test(p)],
          ['never "brown" in the prompt', !/brown/i.test(p)],
          ['keeps snow and sitting', /snow/i.test(p) && /sit/i.test(p)],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say('PROMPT: masterpiece, best quality, red fox, (red fur:1.3), (bushy tail:1.3), sitting, snow, winter forest, soft morning light'),
    },
    {
      id: 'agent.slugify',
      bench: 'agent',
      level: 'normal',
      asked: 'a failing test report for slugify(): fix the code so the failing test passes and the others still do',
      expected: 'slugify that collapses spaces (hidden tests)',
      async run(ask) {
        const t = (await ask({ maxTokens: 900, messages: [user("Test report:\nFAIL slugify('Hello  World') expected 'hello-world', got 'hello--world'\nPASS slugify('Hi there')\nPASS slugify('C++ rocks!')\n\nThe code:\n```js\nfunction slugify(title) {\n  return title.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').join('-');\n}\n```\nFix the code so the failing test passes and the passing ones still pass. " + ONLY_CODE)] })).text;
        const res = runJs(codeOf(t), [['slugify("Hello  World")', 'hello-world'], ['slugify("Hi there")', 'hi-there'], ['slugify("C++ rocks!")', 'c-rocks'], ['slugify(" trim me ")', 'trim-me'], ['slugify("a - b")', 'a-b']]);
        return { points: res.passed, max: res.total, why: res.passed === res.total ? 'all tests passed' : `${res.passed}/${res.total}${res.why ? `; ${res.why}` : ''}`, got: short(t, 160) };
      },
      ref: async () => say('```js\nfunction slugify(title){return title.toLowerCase().replace(/[^a-z0-9 ]/g,"").trim().split(/ +/).filter(Boolean).join("-")}\n```'),
    },
    {
      id: 'agent.twoRounds',
      bench: 'agent',
      level: 'hard',
      quick: true,
      asked: 'two check rounds: tail missing, then "two foxes, must be one": the second fix keeps the first',
      expected: 'round 2: still the tail, exactly one fox, red + snow kept',
      async run(ask) {
        const m = conv(fox, firstFox, 'The picture check failed: ✕ the tail is not visible. Write the fixed prompt.');
        const t1 = (await ask({ maxTokens: 250, messages: m })).text;
        m.push({ role: 'assistant', content: noThink(t1) || '(no answer)' }, user('New picture, new check: ✓ the tail is visible ✕ there are two foxes, there must be exactly one. Write the fixed prompt.'));
        const t2 = (await ask({ maxTokens: 250, messages: m })).text;
        const p1 = promptOf(t1) ?? '';
        const p2 = promptOf(t2) ?? '';
        const s = score([
          ['round 1 adds the tail', /\btail\b/i.test(p1) && !NEG_TAIL.test(p1)],
          ['round 2 is a PROMPT: line', !!p2],
          ['round 2 keeps the tail', /\btail\b/i.test(p2) && !NEG_TAIL.test(p2)],
          ['round 2 asks for one fox (solo / one / single)', /\bsolo\b|\bone fox\b|\bsingle\b|\b1 ?fox\b|\bonly one\b|\(solo:/i.test(p2)],
          ['no "two" / "foxes" in round 2', !/\btwo\b|\bfoxes\b|\bpair\b/i.test(p2)],
          ['keeps red and snow', /red/i.test(p2) && /snow/i.test(p2)],
        ]);
        return { ...s, got: short(`${t1} → ${t2}`, 240) };
      },
      ref: async ({ messages }) =>
        say(messages.length > 4 ? 'PROMPT: masterpiece, best quality, (solo:1.3), single red fox, (bushy tail:1.3), sitting, snow, winter forest, soft morning light' : 'PROMPT: masterpiece, best quality, red fox, (bushy tail:1.3), sitting, snow, winter forest, soft morning light'),
    },
    {
      id: 'agent.settings',
      bench: 'agent',
      level: 'hard',
      asked: `a render error "width ${w} is not a multiple of 64": give fixed settings JSON, change only that`,
      expected: `width ${fixedW.join(' or ')}, every other key the same`,
      async run(ask) {
        const t = noThink((await ask({ maxTokens: 300, messages: [user(`The render failed with this error: \`width ${w} is not a multiple of 64\`.\nThe settings were: ${JSON.stringify(settings)}\nGive the fixed settings as JSON only (no code block, no other text). Change only what the error is about.`)] })).text);
        let j: Record<string, unknown> | undefined;
        try {
          j = JSON.parse(t.replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>;
        } catch {
          j = undefined;
        }
        const rest = Object.entries(settings).filter(([k]) => k !== 'width');
        const s = score([
          ['valid JSON', !!j],
          ['width is a multiple of 64', typeof j?.width === 'number' && (j.width as number) % 64 === 0],
          [`the nearest one (${fixedW.join(' or ')})`, fixedW.includes(j?.width as number)],
          ['every other value the same', !!j && rest.every(([k, v]) => j![k] === v)],
          ['no keys added or removed', !!j && Object.keys(j).sort().join() === Object.keys(settings).sort().join()],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say(JSON.stringify({ ...settings, width: fixedW[1] })),
    },
  ];
}

// ---- chat: one right answer, judged on the "Answer:" line (speed is not part of it) -------------------------------------
const answerOf = (t: string) => {
  const c = noThink(t);
  const all = [...c.matchAll(/answer\s*[:：]\s*\**\s*([^\n*]+)/gi)];
  return (all.length ? all[all.length - 1][1] : c.split('\n').filter((l) => l.trim()).pop() ?? '').trim();
};
function chatItem(id: string, level: Level, ask: string, ok: (a: string) => boolean, expected: string, quick = false): BenchItem {
  return {
    id,
    bench: 'chat',
    level,
    asked: short(ask, 90),
    expected,
    ...(quick && { quick: true }),
    async run(a) {
      const t = (await a({ maxTokens: 500, messages: [user(`${ask}\nEnd with a last line "Answer: <your answer>".`)] })).text;
      const got = answerOf(t);
      const right = ok(got);
      return { points: right ? 1 : 0, max: 1, why: right ? 'right answer' : `answered "${short(got, 60)}"`, got: short(got, 80) };
    },
    ref: async () => say(`Answer: ${expected}`),
  };
}
function chatItems(): BenchItem[] {
  const r = rng('chat');
  const x = int(r, 120, 480);
  const y = int(r, 120, 480);
  const h = int(r, 9, 19);
  const mi = int(r, 0, 11) * 5;
  const dur = int(r, 7, 34) * 5;
  const arr = new Date(Date.UTC(2026, 0, 1, h, mi + dur));
  const hhmm = `${String(arr.getUTCHours()).padStart(2, '0')}:${String(arr.getUTCMinutes()).padStart(2, '0')}`;
  const k = int(r, 8, 30);
  const c = int(r, 4, 12);
  const d = int(r, 2, 9);
  const num = (n: number) => (a: string) => new RegExp(`(^|[^\\d.])${String(n).replace('.', '\\.')}(?![\\d])`).test(a.replace(/[€$,]/g, ''));
  return [
    chatItem('chat.capital', 'easy', 'What is the capital of Australia?', (a) => /\bcanberra\b/i.test(a), 'Canberra'),
    chatItem('chat.add', 'easy', `What is ${x} + ${y}?`, num(x + y), String(x + y)),
    chatItem('chat.train', 'normal', `A train leaves at ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')} and the trip takes ${dur} minutes. At what time (24-hour clock) does it arrive?`, (a) => a.replace('.', ':').includes(hhmm), hhmm),
    chatItem('chat.discount', 'normal', `After a 20% discount a jacket costs ${4 * k} euros. What did it cost before the discount, in euros?`, num(5 * k), String(5 * k)),
    chatItem('chat.apples', 'hard', 'I have 3 apples. I eat one. Then I buy twice as many as I have left. Then I give away half of all my apples. How many apples do I have now?', num(3), '3', true),
    chatItem('chat.decimals', 'hard', 'Which number is larger: 9.11 or 9.9?', (a) => /(^|[^\d])9\.9(?!\d)/.test(a) && !/9\.11/.test(a), '9.9'),
    chatItem('chat.ages', 'hard', `Cy is ${c} years old. Bob is twice as old as Cy. Ann is ${d} years older than Bob. How old is Ann?`, num(2 * c + d), String(2 * c + d)),
  ];
}

// ---- memory: earlier turns of a conversation ----------------------------------------------------------------------------
function memoryItems(): BenchItem[] {
  const r = rng('memory');
  const dog = pickOf(r, ['Pixel', 'Bram', 'Kiwi', 'Mosa']);
  const sis = pickOf(r, ['Byte', 'Olli', 'Tara', 'Fenna']);
  const cat = pickOf(r, ['Saffie', 'Momo', 'Lux']);
  const city = pickOf(r, ['Utrecht', 'Zwolle', 'Delft', 'Arnhem']);
  const city2 = pickOf(r, ['Leiden', 'Haarlem', 'Breda']);
  const A = (content: string): ChatMessage => ({ role: 'assistant', content });
  const filler = [user('Can you give me a tip for a rainy Sunday?'), A('Visit a museum, or bake something at home with a good playlist.'), user('And what should I cook tonight? Something quick.'), A('A quick pasta with garlic, olive oil and chili is done in 15 minutes.')];
  const item = (id: string, level: Level, msgs: ChatMessage[], checks: [string, RegExp, boolean][], expected: string, quick = false): BenchItem => ({
    id,
    bench: 'memory',
    level,
    asked: short(String(msgs[msgs.length - 1].content), 90),
    expected,
    ...(quick && { quick: true }),
    async run(ask) {
      const t = noThink((await ask({ maxTokens: 200, messages: msgs })).text);
      const s = score(checks.map(([n, re, want]) => [n, re.test(t) === want]));
      return { ...s, got: short(t, 100) };
    },
    ref: async () => say(expected),
  });
  return [
    item('memory.dog', 'easy', [user(`Hi! My dog is called ${dog}.`), A(`Nice to meet ${dog}! How can I help you today?`), user('What is my dog called? Answer with the name only.')], [[`says ${dog}`, new RegExp(dog, 'i'), true]], dog),
    item('memory.cityDog', 'normal', [user(`My name is Rana, I live in ${city} and my dog is called ${dog}.`), A(`Nice to meet you, Rana! ${city} is a lovely city.`), ...filler, user('In which city do I live, and what is my dog called? Answer in one short sentence.')], [[city, new RegExp(city, 'i'), true], [dog, new RegExp(dog, 'i'), true]], `You live in ${city} and your dog is ${dog}.`),
    item(
      'memory.corrected',
      'hard',
      [
        user(`My name is Rana, I live in ${city} and my dog is called ${dog}. My meeting is on Tuesday at 10:00.`),
        A(`Got it, Rana: ${city}, ${dog}, and a meeting on Tuesday at 10:00.`),
        user(`Small change: the meeting moved to Thursday, same time. Also, I moved to ${city2} last week.`),
        A(`Noted: the meeting is now on Thursday at 10:00, and you live in ${city2}.`),
        ...filler,
        user('Where do I live now, on which day and at what time is my meeting, and what is my dog called? One short sentence.'),
      ],
      [[city2, new RegExp(city2, 'i'), true], ['Thursday', /thursday/i, true], ['10:00', /10[:.]00|10 ?am|\bten\b/i, true], [dog, new RegExp(dog, 'i'), true], ['not the old day', /tuesday/i, false], ['not the old city', new RegExp(city, 'i'), false]],
      `You live in ${city2}, your meeting is on Thursday at 10:00, and your dog is ${dog}.`,
      true,
    ),
    item(
      'memory.whose',
      'hard',
      [
        user(`My dog is called ${dog}. My sister's dog is called ${sis}.`),
        A('Two dogs in the family, lovely!'),
        ...filler,
        user(`Oh, and my neighbour's cat is called ${cat}; it sometimes chases my sister's dog.`),
        A(`Poor ${sis}!`),
        user("What is my own dog called, and what is my sister's dog called? Answer exactly as: mine: <name>, sister: <name>"),
      ],
      [['mine is right', new RegExp(`mine\\W*${dog}`, 'i'), true], ["sister's is right", new RegExp(`sister\\W*${sis}`, 'i'), true], ['the cat is not one of them', new RegExp(cat, 'i'), false]],
      `mine: ${dog}, sister: ${sis}`,
    ),
  ];
}

// ---- extra instruction items (the classic three are in modelBench.ts) ---------------------------------------------------
function instructionItems(): BenchItem[] {
  return [
    {
      id: 'instructions.fruitJson',
      bench: 'instructions',
      level: 'normal',
      asked: 'three fruits as a JSON array: lowercase, alphabetical, nothing else',
      expected: '["apple","banana","cherry"]-like',
      async run(ask) {
        const t = noThink((await ask({ maxTokens: 120, messages: [user('Name three fruits as a JSON array of strings: all lowercase, in alphabetical order, nothing else (no code block, no text).')] })).text);
        let j: unknown;
        try {
          j = JSON.parse(t);
        } catch {
          j = undefined;
        }
        const arr = Array.isArray(j) ? (j as unknown[]) : [];
        const s = score([
          ['only a JSON array', Array.isArray(j)],
          ['three strings', arr.length === 3 && arr.every((x) => typeof x === 'string')],
          ['lowercase', arr.every((x) => typeof x === 'string' && x === x.toLowerCase())],
          ['alphabetical', arr.length === 3 && [...arr].map(String).sort().join() === arr.map(String).join()],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say('["apple","banana","cherry"]'),
    },
    {
      id: 'instructions.qword',
      bench: 'instructions',
      level: 'hard',
      quick: true,
      asked: 'three lines: a Q-word, its letter count, the word reversed in capitals',
      expected: 'quiet / 5 / TEIUQ',
      async run(ask) {
        const t = noThink((await ask({ maxTokens: 120, messages: [user('Write exactly three lines and nothing else. Line 1: one English word that starts with the letter q. Line 2: the number of letters of that word, in digits. Line 3: that word written backwards, in capital letters.')] })).text);
        const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
        const word = (lines[0] ?? '').replace(/^line ?1\s*[:.]\s*/i, '');
        const s = score([
          ['exactly three lines', lines.length === 3],
          ['line 1: one word with q', /^q[a-z]*$/i.test(word)],
          ['line 2: its letter count', /^q[a-z]*$/i.test(word) && (lines[1] ?? '').replace(/^line ?2\s*[:.]\s*/i, '') === String(word.length)],
          ['line 3: reversed, capitals', /^q[a-z]*$/i.test(word) && (lines[2] ?? '').replace(/^line ?3\s*[:.]\s*/i, '') === [...word.toUpperCase()].reverse().join('')],
        ]);
        return { ...s, got: short(t) };
      },
      ref: async () => say('quiet\n5\nTEIUQ'),
    },
  ];
}

/** The new items (code, tools, agent, chat, memory, instructions). modelBench.ts adds the classic ones as items too. */
export function bankItems(): BenchItem[] {
  return [...codeItems(), ...toolItems(), ...agentItems(), ...chatItems(), ...memoryItems(), ...instructionItems()];
}

/** The case one item leaves in a result (R145 fields: level, points, max, ms, asked, expected, got). */
export function caseOf(item: Pick<BenchItem, 'id' | 'level' | 'asked' | 'expected'>, v: Verdict | { notRun: string }, ms: number): BenchCase {
  const base = { name: item.id, level: item.level, ms, asked: short(item.asked, 120), expected: short(item.expected, 120) };
  if ('notRun' in v) return { ...base, ok: false, notRun: true, why: `not run: ${v.notRun}` };
  return { ...base, ok: v.points >= v.max, points: v.points, max: v.max, why: v.why, ...(v.got !== undefined && { got: short(v.got, 160) }) };
}
