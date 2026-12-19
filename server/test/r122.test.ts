// R122 (2026-12-19): "make a prompt for a video" got its prompt, then ended "Stuck — pictures still missing".
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, heuristicPlan, intentsOf, promptOnlyAsk, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

describe('R122: promptOnlyAsk', () => {
  it.each([
    'Make a prompt for a video of a dragon flying over a city',
    'I want a video prompt, the first frame is a picture of a castle',
    'Write me a prompt for an image of a fox',
    'make 3 image prompts of a fox',
    'Create a prompt I can use to make a picture of a fox',
    'Maak een prompt voor een video met een draak',
  ])('only the prompt: %s', (t) => {
    expect(promptOnlyAsk(t)).toBe(true);
    expect(heuristicPlan(t, false).action).toBe('answer');
    expect(intentsOf(t)).not.toContain('picture');
    expect(intentsOf(t)).not.toContain('pictures');
  });
  it.each([
    'Make a picture of a fox',
    'Make a prompt and a picture of a fox',
    'Write a prompt for a fox and then make it',
    'Write a prompt for a fox. Then generate the image',
    'Make a picture with this prompt: fox, snow',
    'Use this prompt to make an image',
  ])('the picture too: %s', (t) => expect(promptOnlyAsk(t)).toBe(false));
});

const at = new Date().toISOString();
const m = { locked: 'p/plan', unlocked: 'p/plan' };
const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/9b', normal: 'p/9b', hard: 'p/9b' }, unlocked: { easy: 'p/9b', normal: 'p/9b', hard: 'p/9b' }, planner: m, pictureReader: m, pictureChecker: m };

describe('R122: a prompt saved as .md is a finished turn', () => {
  it('no pictures made, no "Not finished", no site test, even when the planner reads a picture in it', async () => {
    const offered: string[] = [];
    let step = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (req.tools?.length) {
        offered.push(...req.tools.map((t) => t.function.name));
        if (++step === 1) yield { type: 'tool_call', index: 0, id: 'c1', name: 'write_file', arguments: '{"project":"p1","path":"prompt.md","content":"dragon"}' } as never;
        else yield { type: 'token', text: 'Saved in prompt.md:\n\n```prompt\na dragon, flying over a city, sunset, slow camera push in\n```' };
      } else if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"images","intents":["picture"],"count":1,"steps":["Write the video prompt","Generate the picture"],"why":"a new image generation"}' };
      yield { type: 'done' };
    };
    const tools = (): AgentTool[] => [
      { def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => ({ text: 'Wrote prompt.md', link: '/api/projects/site/p1/' }) },
    ];
    const rendered: string[] = [];
    const chat: Chat = { id: 'r122', title: 'Prompt', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    const message: ChatTurnMessage = { id: 'u1', role: 'user', text: 'Make a prompt for a video of a dragon flying over a city and save it as an md file', createdAt: at };
    const evs: ChatEvent[] = [];
    const deps: ChatAgentDeps = { settings: () => SETTINGS, stream, tools, makeImages: async (o) => void rendered.push(...o.prompts), pollMs: 5 };
    for await (const e of chatAgentTurn({ ownerId: 'u1', chat, history: [], message, attachments: [], signal: new AbortController().signal }, deps)) evs.push(e);
    const all = JSON.stringify(evs);
    expect(step).toBeGreaterThan(1);
    expect(offered).not.toContain('make_pictures');
    expect(rendered).toEqual([]);
    expect(all).not.toMatch(/Not finished|site not tested|I got stuck/);
    expect(all).toMatch(/Done check: ✓/);
  });
});
