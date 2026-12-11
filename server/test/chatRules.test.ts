import { describe, expect, it } from 'vitest';
import type { Chat } from '@hivemind/shared';
import { chatRules, chatRulesFor, isSmallModel, LOCKED_NOTE } from '../src/agent/chatRules.js';
import { lightSiteEdit, picturesMadeIn, systemPrompt, type TurnContext } from '../src/agent/chatAgent.js';

const ctx = { skills: [], notes: [] } as unknown as TurnContext;
const plan = { level: 'normal', action: 'answer', count: 1, intents: ['answer'], why: '' } as never;
const chat = (lock: 'locked' | 'unlocked') => ({ id: 'c1', title: 't', lock, preset: 'agent', attachments: [] }) as unknown as Chat;

// Restriction wording that must not come back into the agent's rules (the user's own uncensored app).
const RESTRICTIONS = /\b(refuse|refusal|nsfw|sfw|clothing|clothes|dressed|censor\w*|copyright|harmful|inappropriate|policy)\b/i;

describe('chat agent rules (Brief 19)', () => {
  it('picks the short rules for 8-9B local models and the full rules for big or cloud models', () => {
    expect(isSmallModel('ollama/qwen3:8b')).toBe(true);
    expect(isSmallModel('ollama/zfujicute/OmniCoder-Qwen3.5-9B-Claude-4.6-Opus-Uncensored-v2-GGUF:latest')).toBe(true);
    expect(isSmallModel('ollama/gemma3-4b-it')).toBe(true);
    expect(isSmallModel('ollama/llama3.1:70b')).toBe(false);
    expect(isSmallModel('ollama/qwen3:30b-a3b')).toBe(false);
    expect(isSmallModel('anthropic/claude-opus-5-5')).toBe(false);
    expect(isSmallModel('openai/gpt-5.5-mini')).toBe(false);
    // No size in the name: the size on disk decides; unknown stays full.
    expect(isSmallModel('ollama/twil-hard', 5.5 * 1024 ** 3)).toBe(true);
    expect(isSmallModel('ollama/twil-hard', 20 * 1024 ** 3)).toBe(false);
    expect(isSmallModel('ollama/twil-hard')).toBe(false);
    expect(chatRulesFor('ollama/qwen3:8b')).toBe(chatRules(true));
    expect(chatRulesFor('anthropic/claude-opus-5-5')).toBe(chatRules(false));
  });

  it('the short variant stays small: numbered rules and one example, under ~1 500 tokens', () => {
    const short = chatRules(true);
    expect(short.length / 4).toBeLessThan(1500);
    expect(short).toMatch(/^1\. /m);
    expect(short).toMatch(/^15\. /m);
    expect(short.match(/^EXAMPLE$/gm)).toHaveLength(1);
    expect(chatRules(false).length).toBeGreaterThan(short.length);
  });

  it('both variants hold the key behaviour rules', () => {
    for (const r of [chatRules(true), chatRules(false)]) {
      expect(r).toMatch(/Assuming/); // act on the likely reading
      expect(r).toMatch(/STOP and wait|stop: wait for the reply/i); // a question waits
      expect(r).toMatch(/todo list/i); // plan only for multi-step work
      expect(r).toMatch(/Read a file before/i); // read before edit
      expect(r).toMatch(/copy_files|copy it with a tool/i); // copy, never retype
      expect(r).toMatch(/2-3 fail|two or three failed/i); // stop after a few failures
      expect(r).toMatch(/tool result from this turn|match a tool result/i); // no claims without evidence
      expect(r).toMatch(/"like"/); // reuse the picture recipe
      expect(r).toMatch(/never switch the model or LoRAs/i);
      expect(r).toMatch(/Memory/); // save/skip rules
      expect(r).toMatch(/sexual content involving minors/); // the one hard line
    }
  });

  it('carries no content restrictions, in the rules or in the built system prompt of an unlocked chat', () => {
    for (const r of [chatRules(true), chatRules(false)]) expect(r).not.toMatch(RESTRICTIONS);
    const sys = systemPrompt(chat('unlocked'), ctx, plan, '', [], '', false);
    expect(sys).not.toMatch(RESTRICTIONS);
    expect(sys).not.toMatch(/\bLOCKED\b|safe for work/i);
    expect(systemPrompt(chat('unlocked'), ctx, plan, '', [], '', true)).toContain('RULES (follow all of them)');
  });

  it("a locked chat only states the user's own safe-for-work choice", () => {
    const sys = systemPrompt(chat('locked'), ctx, plan, '', [], '', false);
    expect(sys).toContain(LOCKED_NOTE);
    expect(sys).not.toMatch(/\brefuse\b/i);
  });

  it('lists earlier pictures with their stored recipe and points at "like" (R33)', () => {
    const history = [
      {
        id: 'a1',
        role: 'assistant',
        text: 'here',
        createdAt: '',
        images: ['chats/c1/picture-1.png'],
        events: [{ type: 'image', path: 'chats/c1/picture-1.png', name: 'picture-1.png', prompt: 'blastoise', recipe: { model: 'waiIllustrious.safetensors', loras: [{ name: 'blastoise_v2.safetensors', strength: 0.8 }], seed: 42 } }],
      },
    ] as never;
    const pics = picturesMadeIn(history);
    expect(pics[0].recipe?.seed).toBe(42);
    const sys = systemPrompt(chat('unlocked'), ctx, plan, '', pics, '', false);
    expect(sys).toContain('[made with waiIllustrious + blastoise_v2 0.8]');
    expect(sys).toContain('"like"');
  });

  it('a light change to an existing site is not Deep thinking work (R31)', () => {
    expect(lightSiteEdit('make it 6 pictures and use Blastoise colours')).toBe(true);
    expect(lightSiteEdit('change the title and make the background darker')).toBe(true);
    expect(lightSiteEdit('fix the broken menu and the game logic')).toBe(false);
    expect(lightSiteEdit('rebuild the whole site from scratch with a shop')).toBe(false);
  });
});
