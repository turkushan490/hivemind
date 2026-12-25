import { describe, expect, it } from 'vitest';
import { SentenceCutter } from '@hivemind/shared';
import { readAloudTools, READ_ALOUD_MAX } from '../src/agent/readAloudTool.js';
import { isSpoken, SPOKEN_NOTE, spokenNote } from '../src/agent/spokenTurn.js';
import { SentenceCutter as LiveCutter } from '../src/services/liveSpeech.js';

// R184: read aloud in the chat and conversation mode (server parts).
const ctl = new AbortController();

describe('read_aloud tool', () => {
  it('hands the page a read_aloud event with the given text', async () => {
    const [t] = readAloudTools({});
    expect(t.def.function.name).toBe('read_aloud');
    const r = await t.run({ what: 'text', text: '  Hello there.  ' }, ctl.signal);
    expect(r.event).toEqual({ type: 'read_aloud', what: 'text', text: 'Hello there.' });
    expect(r.text).toMatch(/do not repeat/i);
  });

  it('refuses an empty text', async () => {
    const [t] = readAloudTools({});
    await expect(t.run({ what: 'text', text: ' ' }, ctl.signal)).rejects.toThrow(/give the text/i);
  });

  it('reads the last answer the server finds, cut to the limit', async () => {
    const [t] = readAloudTools({ lastAnswer: () => 'x'.repeat(READ_ALOUD_MAX + 50) });
    const r = await t.run({ what: 'last_answer' }, ctl.signal);
    expect(r.event).toMatchObject({ type: 'read_aloud', what: 'last_answer' });
    expect((r.event as { text: string }).text.length).toBe(READ_ALOUD_MAX);
  });

  it('leaves the last answer to the page when the server has none (or fails)', async () => {
    const [a] = readAloudTools({ lastAnswer: () => undefined });
    expect((await a.run({ what: 'last_answer' }, ctl.signal)).event).toEqual({ type: 'read_aloud', what: 'last_answer' });
    const [b] = readAloudTools({
      lastAnswer: () => {
        throw new Error('not this chat');
      },
    });
    expect((await b.run({}, ctl.signal)).event).toEqual({ type: 'read_aloud', what: 'last_answer' });
  });
});

describe('spoken turns', () => {
  it('only a real true counts', () => {
    expect(isSpoken(true)).toBe(true);
    for (const v of ['true', 1, {}, undefined, null, false]) expect(isSpoken(v)).toBe(false);
  });
  it('a spoken message gets the note, others nothing', () => {
    expect(spokenNote({ meta: { saidAloud: true } })).toBe(SPOKEN_NOTE);
    expect(spokenNote({ meta: {} })).toBe('');
    expect(spokenNote(undefined)).toBe('');
  });
});

describe('one sentence cutter', () => {
  it('live speech uses the shared cutter', () => {
    expect(LiveCutter).toBe(SentenceCutter);
    const c = new SentenceCutter();
    const first = c.push('Hello Mr. Smith, nice to meet you. Here ');
    expect(first.map((s) => s.trim())).toEqual(['Hello Mr. Smith, nice to meet you.']);
    expect(c.flush().map((s) => s.trim())).toEqual(['Here']);
  });
});
