import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { tidyMarkdown } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, systemPrompt, type ChatAgentDeps, type TurnContext } from '../src/agent/chatAgent.js';
import { chatRules, FORMAT_GUIDE } from '../src/agent/chatRules.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

// R155: answers looked flat. The model gets a SHORT layout guide, only where a person reads the answer in the chat;
// tidyMarkdown mends the layout mistakes small models make, and never touches code, callouts or task lists.

const now = new Date().toISOString();
const chat = (preset = 'agent'): Chat => ({ id: 'c155', title: 'T', lock: 'unlocked', preset, attachments: [], artifacts: [], createdAt: now, updatedAt: now }) as Chat;
const ctx = (skills: { name: string; text: string }[] = []) => ({ skills, notes: [] }) as unknown as TurnContext;
const plan = (action: 'answer' | 'images' | 'ask' = 'answer') => ({ level: 'normal', action, count: 1, intents: ['answer'], why: 't' }) as never;

describe('R155 — the format guide', () => {
  it('is short (at most ~120 words) and says the essentials', () => {
    expect(FORMAT_GUIDE.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(120);
    for (const rx of [/Start with the answer/i, /short question.*no headings/i, /Headings.*long answer/i, /table/i, /numbered list/i, /Bold only/i, /one callout/i, /\[!WARNING\]/, /fenced blocks with the language/i]) expect(FORMAT_GUIDE).toMatch(rx);
    // The user's own wishes win.
    expect(FORMAT_GUIDE).toMatch(/user's own format wishes.*always win/i);
  });

  it('is in the chat system prompt for an answer, for small and big models, before the mode and the skills', () => {
    for (const small of [true, false]) {
      const sys = systemPrompt(chat('chat'), ctx([{ name: 'house-style', text: 'Always answer in one table.' }]), plan('answer'), '', [], '', small);
      expect(sys).toContain(FORMAT_GUIDE);
      const at = sys.indexOf(FORMAT_GUIDE);
      expect(at).toBeLessThan(sys.indexOf('Mode: '));
      expect(at).toBeLessThan(sys.indexOf('<skill name="house-style">'));
      expect(sys.split('LAYOUT OF YOUR ANSWER')).toHaveLength(2); // once
    }
    // A question the agent asks back is read by the person too.
    expect(systemPrompt(chat(), ctx(), plan('ask'), '', [], '', true)).toContain(FORMAT_GUIDE);
  });

  it('is not sent when the answer is picture prompts, nor in the bare rules the helpers get', () => {
    expect(systemPrompt(chat(), ctx(), plan('images'), '', [], '', true)).not.toContain('LAYOUT OF YOUR ANSWER');
    for (const small of [true, false]) expect(chatRules(small)).not.toContain('LAYOUT OF YOUR ANSWER');
  });

  it('in a real turn only the answer call has it: planner, JSON and checker calls do not', async () => {
    const SETTINGS: ChatModelSettings = {
      ...DEFAULT_CHAT_MODEL_SETTINGS,
      locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      planner: { locked: 'p/plan', unlocked: 'p/plan' },
    };
    const seen: { json: boolean; system: string; withGuide: boolean }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req: ChatRequest) {
      const system = req.messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
      const all = req.messages.map((m) => String(m.content)).join('\n');
      seen.push({ json: !!req.json, system, withGuide: all.includes('LAYOUT OF YOUR ANSWER') });
      const text = system.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : req.json ? '{"ok":true,"problems":[]}' : 'Use **npm ci**.';
      yield { type: 'token', text } as StreamChunk;
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
    };
    const d = { settings: () => SETTINGS, stream } as unknown as ChatAgentDeps;
    const mode: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
    const msg: ChatTurnMessage = { id: 'm1', role: 'user', text: 'how do I install deps on a build server?', createdAt: now };
    const out: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: [], message: msg, attachments: mode, signal: new AbortController().signal }, d)) out.push(ev);
    expect(out.some((e) => e.type === 'done')).toBe(true);
    const answer = seen.filter((s) => s.withGuide);
    expect(answer.length).toBeGreaterThanOrEqual(1);
    for (const s of answer) expect(s.json).toBe(false);
    // Every other call (the planner, a JSON reply, a checker) goes without it.
    for (const s of seen.filter((x) => x.json || x.system.startsWith('You plan ONE turn'))) expect(s.withGuide).toBe(false);
  });

  it('only the chat prompt uses it: not /v1, voice/HiveBot or other routes', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(join(__dirname, '../src'));
    const users = files.filter((f) => /FORMAT_GUIDE/.test(readFileSync(f, 'utf8'))).map((f) => f.replace(/\\/g, '/').replace(/^.*\/src\//, ''));
    expect(users.sort()).toEqual(['agent/chatAgent.ts', 'agent/chatRules.ts']);
    // And in chatAgent.ts only inside systemPrompt().
    const src = readFileSync(join(__dirname, '../src/agent/chatAgent.ts'), 'utf8');
    const uses = [...src.matchAll(/FORMAT_GUIDE/g)].map((m) => m.index!);
    const fn = src.indexOf('export function systemPrompt(');
    const end = src.indexOf('\n}\n', fn);
    expect(uses.filter((i) => i > fn && i < end)).toHaveLength(1);
  });
});

describe('R155 — tidyMarkdown mends small-model layout mistakes', () => {
  it('a heading without its space; #1 and #hashtags stay', () => {
    expect(tidyMarkdown('##Setup\ntext\n###Step two')).toBe('## Setup\ntext\n### Step two');
    expect(tidyMarkdown('#1 pick\n#hashtag\n## Fine')).toBe('#1 pick\n#hashtag\n## Fine');
  });
  it('a table glued to the text above gets its empty line (else it shows as text)', () => {
    expect(tidyMarkdown('Prices:\n| a | b |\n|---|---|\n| 1 | 2 |')).toBe('Prices:\n\n| a   | b   |\n| --- | --- |\n| 1   | 2   |');
    // Already apart, or only pipes without a --- row: unchanged in that respect.
    expect(tidyMarkdown('Prices:\n\n| a | b |\n|---|---|')).toBe('Prices:\n\n| a   | b   |\n| --- | --- |');
    expect(tidyMarkdown('x | y\n| a | b |')).toBe('x | y\n| a | b |');
  });
  it('a code block that never closes is closed when final, and left open while it streams', () => {
    expect(tidyMarkdown('Run:\n```bash\nnpm i')).toBe('Run:\n```bash\nnpm i\n```');
    expect(tidyMarkdown('Run:\n```bash\nnpm i', { closeFences: false })).toBe('Run:\n```bash\nnpm i');
    expect(tidyMarkdown('````md\n```js\nx\n```\n')).toBe('````md\n```js\nx\n```\n\n````');
    expect(tidyMarkdown('~~~\ncode')).toBe('~~~\ncode\n~~~');
    const ok = '```js\nx\n```';
    expect(tidyMarkdown(ok)).toBe(ok);
  });
  it('a whole answer in bold is plain text again; normal bold stays', () => {
    expect(tidyMarkdown('**Sure! Here is the plan for your build server and how to keep it fast.**')).toBe('Sure! Here is the plan for your build server and how to keep it fast.');
    expect(tidyMarkdown('**First part.\n\nSecond part.**')).toBe('First part.\n\nSecond part.');
    expect(tidyMarkdown('**One.**\n**Two.**\n**Three.**')).toBe('One.\nTwo.\nThree.');
    for (const keep of ['**Note:** use npm ci.', '**Done.**', 'Use **npm ci** and **cache**.', '**A**\n\ntext', '- **Name**: x\n- **Size**: y\n- **Age**: z']) expect(tidyMarkdown(keep)).toBe(keep);
    // Bold inside code is code.
    expect(tidyMarkdown('**Look:\n```py\nx = "**"\n```\nend**')).toBe('Look:\n```py\nx = "**"\n```\nend');
  });
  it('never changes text inside code', () => {
    const code = '```md\n##NoSpace\nPrices:\n| a | b |\n|---|---|\n**all bold**\n1. 1. 1.\n```';
    expect(tidyMarkdown(code)).toBe(code);
    const tilde = '~~~\n##x\n```\n##y\n~~~';
    expect(tidyMarkdown(tilde)).toBe(tilde);
  });
  it('callouts and task lists pass unchanged, and it is safe to run twice', () => {
    const md = '> [!WARNING]\n> Do not unplug it.\n> - [ ] check\n\n- [x] lint\n- [ ] test\n- [x] build\n\n> [!TIP] Faster\n> Use the cache.';
    expect(tidyMarkdown(md)).toBe(md);
    const messy = 'Intro:\n| a | b |\n|---|---|\n| 1 | 2 |\n##Next\n```js\nopen';
    const once = tidyMarkdown(messy);
    expect(tidyMarkdown(once)).toBe(once);
  });
});
