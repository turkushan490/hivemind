import { describe, expect, it } from 'vitest';
import { buildChatBody, CHAT_MODES, modeVars, type ChatTarget, type ChatTurn } from './request';

const transcript: ChatTurn[] = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'hello' },
];

describe('chat modeVars', () => {
  it('always carries the stable session id and the mode', () => {
    expect(modeVars('unlocked', 's1')).toEqual({ session: 's1', mode: 'unlocked', locked: 'false' });
  });
  it('sets locked only for the locked mode', () => {
    expect(modeVars('locked', 's1').locked).toBe('true');
    expect(modeVars('picture', 's1').locked).toBe('false');
  });
});

describe('buildChatBody — agents (canvases)', () => {
  const hivebot: ChatTarget = { id: 'hivebot', isAgent: true, isHiveBot: true };
  const plain: ChatTarget = { id: 'kitchen', isAgent: true };

  it('sends only the new message and the session id (history lives server-side)', () => {
    const body = buildChatBody({ target: hivebot, mode: 'unlocked', session: 'sess', transcript, question: 'what next?' });
    expect(body.model).toBe('hivebot');
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([{ role: 'user', content: 'what next?' }]);
    expect(body.hivemind_vars.session).toBe('sess');
  });

  it('routes a HiveBot brain by character (auto by default)', () => {
    expect(buildChatBody({ target: hivebot, mode: 'unlocked', session: 's', transcript: [], question: 'q' }).hivemind_vars.character).toBe('auto');
    expect(buildChatBody({ target: hivebot, character: 'jev', mode: 'unlocked', session: 's', transcript: [], question: 'q' }).hivemind_vars.character).toBe('jev');
  });

  it('does not set a character on a plain canvas', () => {
    expect(buildChatBody({ target: plain, character: 'jev', mode: 'unlocked', session: 's', transcript: [], question: 'q' }).hivemind_vars.character).toBeUndefined();
  });

  it('passes the lock flag for the locked mode', () => {
    expect(buildChatBody({ target: hivebot, mode: 'locked', session: 's', transcript: [], question: 'q' }).hivemind_vars.locked).toBe('true');
  });
});

describe('buildChatBody — raw models', () => {
  const model: ChatTarget = { id: 'colibri/qwen', isAgent: false };

  it('sends the whole transcript plus the new question (no server session)', () => {
    const body = buildChatBody({ target: model, mode: 'unlocked', session: 's', transcript, question: 'and then?' });
    expect(body.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'and then?' },
    ]);
  });

  it('prepends the mode instruction as a system message when the mode has one', () => {
    const body = buildChatBody({ target: model, mode: 'picture', session: 's', transcript: [], question: 'a cat' });
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toBe(CHAT_MODES.find((m) => m.id === 'picture')!.system);
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'a cat' });
  });

  it('adds no system message for the unlocked mode', () => {
    const body = buildChatBody({ target: model, mode: 'unlocked', session: 's', transcript: [], question: 'q' });
    expect(body.messages.every((m) => m.role !== 'system')).toBe(true);
  });
});
