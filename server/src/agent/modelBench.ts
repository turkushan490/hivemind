// Model benchmark: run every LOCAL model through two probes and score it 0-100%, so the user can see — on one page,
// one button — which model actually works for the coding agent and which does not. Nothing leaves the box.
//
//   Coding probe (streamed): "write a one-file HTML Snake game". Captures first-token latency, the biggest pause
//     between tokens (a stall — the "GPU stops" symptom), total time, output size, and whether real code came out.
//   Tool probe (streamed): give it a write_file tool and ask it to create index.html. A real tool_call chunk = it can
//     drive the agent ("native"); printing the call as plain text = HiveMind ignores it ("text"); neither = "none".
//
// Runs on the Tower's own models through the same provider+GPU-lock path the chat uses (streamModel), so it waits
// politely while the user is chatting instead of fighting for the GPU. The run is a background loop; progress and
// results are kept in one DB setting so the page can poll and survive reloads.
import type { User } from '../api/auth.js';
import type { ChatRequest } from '../providers/types.js';
import { streamModel } from './chatAgentDeps.js';
import { usableRows, allowedModelsOf } from '../api/providers.js';
import { allowedFor } from '../services/access.js';
import { getSetting, setSetting } from '../db/index.js';

const STALL_MS = 120_000;   // no token for this long = a stall; abort the probe
const CODE_MS = 300_000;    // hard cap for the coding probe
const TOOL_MS = 180_000;    // hard cap for the tool probe
const SKIP = /vl|vision|embed|whisper|tts|lyria|orpheus|qwen-image|[-/]image|guardian|prompt-guard|robotics|transcribe|native-audio|-live|realtime/i;

const WRITE_FILE_TOOL: NonNullable<ChatRequest['tools']> = [
  { type: 'function', function: { name: 'write_file', description: 'Write a file to a project.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
];

export interface BenchResult {
  model: string;
  tool: 'native' | 'text' | 'none' | 'timeout' | 'error';
  validArgs: boolean;
  hasCode: boolean;
  chars: number;
  firstMs: number;
  maxGapMs: number;
  totalMs: number;
  stalled: boolean;
  timeout: boolean;
  pct: number;
  note: string;
  codeSample: string;
  toolSample: string;
}
export interface BenchState {
  status: 'idle' | 'running' | 'done';
  total: number;
  done: number;
  current: string;
  startedAt: string | null;
  finishedAt: string | null;
  results: BenchResult[];
}

const KEY = 'models.bench';
const EMPTY: BenchState = { status: 'idle', total: 0, done: 0, current: '', startedAt: null, finishedAt: null, results: [] };
let state: BenchState | null = null;

function load(): BenchState {
  if (state) return state;
  try {
    const raw = getSetting(KEY);
    state = raw ? { ...EMPTY, ...(JSON.parse(raw) as BenchState) } : { ...EMPTY };
    if (state.status === 'running') state.status = 'done'; // a run never survives a restart
  } catch {
    state = { ...EMPTY };
  }
  return state;
}
function save() { setSetting(KEY, JSON.stringify(state)); }

export function getBench(): BenchState { return load(); }

// ---- scoring (0-100, "percent of the job it did") -------------------------
function score(c: Coding, t: Tool): number {
  let s = 0;
  if (t.mode === 'native') s += t.validArgs ? 40 : 25;   // can really drive the agent
  else if (t.mode === 'text') s += 10;                    // tries, but wrong format (fixable with a parser)
  if (c.hasCode) s += 30;                                 // produced a real page
  else if (c.chars > 800) s += 15;                        // produced substantial output
  if (c.firstMs && c.firstMs < 10_000) s += 15;           // responsive
  else if (c.firstMs && c.firstMs < 25_000) s += 8;
  if (!c.stalled && !c.timeout) s += 15;                  // did not hang the GPU
  return s;
}

interface Coding { firstMs: number; maxGapMs: number; totalMs: number; chars: number; hasCode: boolean; stalled: boolean; timeout: boolean; sample: string }
interface Tool { mode: BenchResult['tool']; validArgs: boolean; sample: string }

async function codingProbe(uid: string, modelId: string): Promise<Coding> {
  const ctl = new AbortController();
  const t0 = Date.now();
  let first = 0, maxGap = 0, lastTok = t0, text = '', stalled = false, timeout = false;
  const stallT = setInterval(() => { if (Date.now() - lastTok > STALL_MS) { stalled = true; ctl.abort(); } }, 2000);
  const hardT = setTimeout(() => { timeout = true; ctl.abort(); }, CODE_MS);
  try {
    const req: ChatRequest = { model: modelId, maxTokens: 1200, messages: [{ role: 'user', content: 'Write a COMPLETE single-file HTML document for a playable Snake game (HTML + CSS + JavaScript in one file). Output only the code, no explanation.' }] };
    for await (const ch of streamModel(uid, modelId, req, ctl.signal)) {
      if (ch.type === 'token' || ch.type === 'thinking') {
        const now = Date.now();
        if (!first) first = now - t0;
        const gap = now - lastTok; if (gap > maxGap) maxGap = gap;
        lastTok = now;
        if (ch.type === 'token') text += ch.text;
      }
    }
  } catch { /* aborted / provider error — recorded via flags below */ }
  clearInterval(stallT); clearTimeout(hardT);
  const hasCode = /<html[\s>]/i.test(text) && /<script[\s>]/i.test(text);
  return { firstMs: first, maxGapMs: maxGap, totalMs: Date.now() - t0, chars: text.length, hasCode, stalled, timeout, sample: text.slice(0, 600) };
}

const looksLikeToolText = (s: string) => /"?name"?\s*:\s*"?write_file/i.test(s) || /write_file\s*\(/.test(s);

async function toolProbe(uid: string, modelId: string): Promise<Tool> {
  const ctl = new AbortController();
  const hardT = setTimeout(() => ctl.abort(), TOOL_MS);
  let sawCall = false, args = '', text = '';
  try {
    const req: ChatRequest = { model: modelId, maxTokens: 500, tools: WRITE_FILE_TOOL, toolChoice: 'auto', messages: [{ role: 'user', content: 'Create a file named index.html containing a minimal "Hello World" HTML page. Use the write_file tool to write it.' }] };
    for await (const ch of streamModel(uid, modelId, req, ctl.signal)) {
      if (ch.type === 'tool_call') { sawCall = true; if (ch.arguments) args += ch.arguments; }
      else if (ch.type === 'token') text += ch.text;
    }
  } catch { /* recorded below */ }
  clearTimeout(hardT);
  let mode: Tool['mode'] = 'none', validArgs = false;
  if (sawCall) {
    mode = 'native';
    try { const a = JSON.parse(args || '{}'); validArgs = typeof a.path === 'string' && typeof a.content === 'string'; } catch { validArgs = false; }
  } else if (looksLikeToolText(text)) {
    mode = 'text';
  }
  return { mode, validArgs, sample: (sawCall ? args : text).slice(0, 300) };
}

async function listModels(user: User): Promise<string[]> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.local && !/comfyui/i.test(r.preset));
  const ids: string[] = [];
  for (const row of rows) {
    const models = await allowedModelsOf(row, access).catch(() => []);
    for (const m of models) {
      const id = `${row.id}/${m.model}`;
      if (SKIP.test(id)) continue;
      if (id.startsWith('ollama-cpu/') && !/hivemind-desk/i.test(id)) continue; // CPU dups are the same model, slower
      ids.push(id);
    }
  }
  return [...new Set(ids)];
}

let running = false;

/** Start a full sweep in the background (no-op if one is already running). */
export async function startBench(user: User): Promise<BenchState> {
  const st = load();
  if (running || st.status === 'running') return st;
  running = true;
  state = { status: 'running', total: 0, done: 0, current: '', startedAt: new Date().toISOString(), finishedAt: null, results: [] };
  save();
  void (async () => {
    try {
      const models = await listModels(user);
      state!.total = models.length; save();
      for (const model of models) {
        state!.current = model; save();
        let c: Coding, t: Tool;
        try { c = await codingProbe(user.id, model); } catch { c = { firstMs: 0, maxGapMs: 0, totalMs: 0, chars: 0, hasCode: false, stalled: false, timeout: true, sample: '' }; }
        try { t = await toolProbe(user.id, model); } catch { t = { mode: 'error', validArgs: false, sample: '' }; }
        const pct = score(c, t);
        const note = [c.stalled && 'stalled', c.timeout && 'timeout', t.mode === 'text' && 'tool-call as text (ignored)'].filter(Boolean).join('; ');
        state!.results.push({ model, tool: t.mode, validArgs: t.validArgs, hasCode: c.hasCode, chars: c.chars, firstMs: c.firstMs, maxGapMs: c.maxGapMs, totalMs: c.totalMs, stalled: c.stalled, timeout: c.timeout, pct, note, codeSample: c.sample, toolSample: t.sample });
        state!.results.sort((a, b) => b.pct - a.pct || a.firstMs - b.firstMs);
        state!.done += 1; save();
      }
    } catch { /* leave whatever we have */ } finally {
      state!.status = 'done'; state!.current = ''; state!.finishedAt = new Date().toISOString(); save();
      running = false;
    }
  })();
  return state;
}
