import { expect, it } from 'vitest';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

// The user answered "Yes, it may run", the small model only wrote the question once more, and nothing ran.
it('R358: after a yes the skill starts, also when the model only talks', async () => {
  const ran: unknown[] = [];
  const planned: string[] = [];
  const tool: AgentTool = {
    def: { type: 'function', function: { name: 'run_skill', description: 'x', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
    label: () => 'Running',
    run: async (a: Record<string, unknown>) => (ran.push(a), { text: 'I see a robot', event: { type: 'ask', question: 'Is this right?', buttons: ['Yes, go on', 'No'] } }),
  } as never;
  const call = { skill: 'to-3d', job: 'robot', command: 'scripts/make.py start PICTURE OUT' };
  const pin = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const d: ChatAgentDeps = {
    settings: () => ({ ...DEFAULT_CHAT_MODEL_SETTINGS, locked: pin, unlocked: pin, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false } }),
    stream: async function* (_o: string, model: string) {
      planned.push(model);
      yield { type: 'token', text: 'The skill wants to run its own programs on the server.' };
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
    } as never,
    tools: () => [tool],
    skillCallAfterYes: (_c, buttons, now) => (buttons?.includes('Yes, it may run') && now === 'yes' ? call : undefined),
  };
  const at = new Date().toISOString();
  const say = (role: 'user' | 'assistant', text: string, meta?: object) => ({ id: `m${Math.random()}`, role, text, createdAt: at, ...(meta && { meta }) }) as never;
  const out: { type: string; question?: string; name?: string }[] = [];
  const chat = { id: 'c1', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as never;
  const history = [say('user', 'make a 3D model with the skill'), say('assistant', 'The skill wants to run its own programs.', { buttons: ['Yes, it may run', 'No'] })];
  for await (const e of chatAgentTurn({ ownerId: 'u1', chat, history, message: say('user', 'yes'), attachments: [{ kind: 'mode', id: 'normal', name: 'Normal' }], signal: new AbortController().signal }, d)) out.push(e as never);
  expect(ran).toEqual([expect.objectContaining({ command: call.command })]);
  expect(out.find((e) => e.type === 'ask')?.question).toBe('Is this right?');
  expect(planned).not.toContain('p/plan'); // no waiting for the planner
}, 30_000);
