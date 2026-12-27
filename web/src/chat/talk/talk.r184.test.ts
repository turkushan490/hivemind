import type { ChatEvent } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { readAlongStep } from './readAlong';
import { SpeechQueue, type PieceSound } from './speechQueue';
import { BARGE_MS, SILENCE_MS, TalkLoop, type TalkState } from './talkLoop';
import { voiceChoices } from './ChatVoiceControls';
import { talkProblem } from './TalkView';

// R184: read aloud in the chat and conversation mode (page side).

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 6) {
  for (let i = 0; i < n; i++) await tick();
}

/** A fake player: every piece "plays" until finishNext() (or stop()). */
function fakeQueue() {
  const fetched: string[] = [];
  const started: string[] = [];
  const stopped: string[] = [];
  const playing: { text: string; end: () => void }[] = [];
  const q = new SpeechQueue({
    clean: (p) => p.replace(/```[\s\S]*?```/g, ' ').trim(),
    prepare: async (text) => {
      fetched.push(text);
      return async (): Promise<PieceSound> => {
        started.push(text);
        let end!: () => void;
        const done = new Promise<void>((r) => (end = r));
        playing.push({ text, end });
        return {
          done,
          stop: () => {
            stopped.push(text);
            end();
          },
        };
      };
    },
  });
  const finishNext = async () => {
    playing.shift()?.end();
    await settle();
  };
  return { q, fetched, started, stopped, finishNext };
}

describe('speech queue: sentence streaming', () => {
  it('starts with the first sentence while the answer is still written, and fetches the next one ahead', async () => {
    const f = fakeQueue();
    f.q.feed('t1', 'Hello there, this is the first sentence. And the ');
    await settle();
    expect(f.started).toEqual(['Hello there, this is the first sentence.']);
    f.q.feed('t1', 'Hello there, this is the first sentence. And the second one is here now. More');
    await settle();
    // The second is fetched while the first plays (no gap), not played yet.
    expect(f.fetched).toContain('And the second one is here now.');
    expect(f.started).toHaveLength(1);
    await f.finishNext();
    expect(f.started).toEqual(['Hello there, this is the first sentence.', 'And the second one is here now.']);
    f.q.end('t1');
    await f.finishNext();
    expect(f.started.at(-1)).toBe('More');
    await f.finishNext();
    expect(f.q.state).toBe('idle');
  });

  it('leaves code blocks out', async () => {
    const f = fakeQueue();
    f.q.say('Here is the code.\n```js\nconst a = 1;\n```\nThat was it.');
    await settle();
    await f.finishNext();
    await f.finishNext();
    expect(f.started.join(' ')).not.toMatch(/const a/);
    expect(f.started.join(' ')).toMatch(/That was it/);
  });

  it('never reads the same text twice after a reconnect (the same answer is sent again)', async () => {
    const f = fakeQueue();
    f.q.feed('t1', 'One sentence is here for you. Two ');
    await settle();
    // A reconnect / live join replays the answer from its start, then goes on.
    f.q.feed('t1', 'One sentence is here for you. Two ');
    f.q.feed('t1', 'One sentence is here for you. Two sentences now. ');
    f.q.end('t1'); // a short sentence waits for the next one or the end
    await settle();
    await f.finishNext();
    await f.finishNext();
    expect(f.started.filter((s) => s.startsWith('One sentence'))).toHaveLength(1);
    expect(f.started).toContain('Two sentences now.');
  });
});

describe('speech queue: stop and one voice at a time', () => {
  it('Stop ends the piece now and the rest of that answer is not read', async () => {
    const f = fakeQueue();
    f.q.feed('t1', 'First one is long enough to say. Second one is also long enough. ');
    await settle();
    f.q.stop();
    await settle();
    expect(f.stopped).toEqual(['First one is long enough to say.']);
    f.q.feed('t1', 'First one is long enough to say. Second one is also long enough. Third one comes later on. ');
    f.q.end('t1');
    await settle();
    expect(f.started).toEqual(['First one is long enough to say.']);
    expect(f.q.state).toBe('idle');
  });

  it('a new text stops the old one, and its onDone runs', async () => {
    const f = fakeQueue();
    let done = 0;
    f.q.say('The first answer is read now.', () => done++);
    await settle();
    f.q.say('Another answer.');
    await settle();
    expect(done).toBe(1);
    expect(f.stopped).toEqual(['The first answer is read now.']);
    expect(f.started.at(-1)).toBe('Another answer.');
  });
});

describe('read along: the read_aloud event and joining', () => {
  const tok = (text: string): ChatEvent => ({ type: 'token', text });
  const opts = { auto: true, lastAnswer: () => 'The answer from before.' };

  it('plays a read_aloud event once, also when the events come again', async () => {
    const f = fakeQueue();
    const handled = new Set<string>();
    const evs: ChatEvent[] = [{ type: 'model', model: 'm', level: 'easy', reason: '' }];
    readAlongStep(f.q, handled, 'k', evs, { ...opts, auto: false });
    evs.push({ type: 'read_aloud', what: 'last_answer' });
    readAlongStep(f.q, handled, 'k', evs, { ...opts, auto: false });
    readAlongStep(f.q, handled, 'k', [...evs], { ...opts, auto: false });
    await settle();
    expect(f.started).toEqual(['The answer from before.']);
  });

  it('a page that joins half way reads only what comes next, and no old read_aloud', async () => {
    const f = fakeQueue();
    const handled = new Set<string>();
    const evs: ChatEvent[] = [{ type: 'read_aloud', what: 'text', text: 'Old one.' }, tok('Already written before joining. ')];
    readAlongStep(f.q, handled, 'k', evs, opts);
    await settle();
    expect(f.started).toEqual([]);
    evs.push(tok('This part is new and gets read. '));
    readAlongStep(f.q, handled, 'k', evs, opts);
    evs.push({ type: 'done', message: { id: 'a', role: 'assistant', text: '', createdAt: '' } });
    readAlongStep(f.q, handled, 'k', evs, opts);
    await settle();
    expect(f.started).toEqual(['This part is new and gets read.']);
  });

  it('auto off: the answer is not read', async () => {
    const f = fakeQueue();
    const handled = new Set<string>();
    readAlongStep(f.q, handled, 'k', [], { ...opts, auto: false });
    readAlongStep(f.q, handled, 'k', [tok('Some answer text here. More. ')], { ...opts, auto: false });
    await settle();
    expect(f.started).toEqual([]);
  });
});

describe('conversation loop with a fake mic and player', () => {
  it('R215: tapping starts and sends, also when the microphone is too quiet to notice', async () => {
    const { s, loop } = rig();
    loop.tap();
    expect(loop.state).toBe('hearing');
    for (let i = 0; i < 60; i++) {
      s.now += 50;
      loop.tick();
    }
    expect(loop.state).toBe('hearing');
    loop.tap();
    await new Promise((r) => setTimeout(r, 5));
    expect(s.sent).toEqual(['what is the weather']);
  });

  function rig() {
    const s = { level: 0, now: 0, speaking: false, answering: false, recording: false, sent: [] as string[], states: [] as TalkState[], stops: 0, text: 'what is the weather' };
    const loop = new TalkLoop({
      level: () => s.level,
      now: () => s.now,
      startRecording: () => void (s.recording = true),
      stopRecording: async () => {
        s.recording = false;
        return new Blob(['x'.repeat(600)]);
      },
      transcribe: async () => s.text,
      send: (t) => void s.sent.push(t),
      speaking: () => s.speaking,
      stopSpeaking: () => {
        s.stops++;
        s.speaking = false;
      },
      answering: () => s.answering,
      onState: (st) => void s.states.push(st),
    });
    const run = async (ms: number, level: number) => {
      s.level = level;
      for (let t = 0; t < ms; t += 50) {
        s.now += 50;
        loop.tick();
        await tick();
      }
      await settle();
    };
    return { s, loop, run };
  }

  it('listens, hears the pause, sends into the chat, speaks, and listens again', async () => {
    const { s, loop, run } = rig();
    await run(300, 0.2); // talking
    expect(loop.state).toBe('hearing');
    expect(s.recording).toBe(true);
    await run(SILENCE_MS + 200, 0); // the pause
    expect(s.sent).toEqual(['what is the weather']);
    expect(loop.state).toBe('thinking');
    s.answering = true;
    s.speaking = true;
    await run(100, 0);
    expect(loop.state).toBe('speaking');
    s.speaking = false;
    s.answering = false;
    await run(100, 0);
    expect(loop.state).toBe('listening');
  });

  it('talking through the voice stops it (barge-in), a short noise does not', async () => {
    const { s, loop, run } = rig();
    s.speaking = true;
    s.answering = true;
    await run(100, 0);
    expect(loop.state).toBe('speaking');
    await run(100, 0.3); // shorter than BARGE_MS: the voice's echo or a cough
    await run(50, 0);
    expect(s.stops).toBe(0);
    await run(BARGE_MS + 100, 0.3);
    expect(s.stops).toBe(1);
    expect(loop.state).toBe('hearing');
    expect(s.recording).toBe(true);
  });

  it('nothing heard (empty text): listens again without sending', async () => {
    const { s, loop, run } = rig();
    s.text = '  ';
    await run(300, 0.2);
    await run(SILENCE_MS + 200, 0);
    expect(s.sent).toEqual([]);
    expect(loop.state).toBe('listening');
  });

  it('mute stops listening; end stops the voice', async () => {
    const { s, loop, run } = rig();
    loop.mute(true);
    await run(500, 0.3);
    expect(loop.state).toBe('muted');
    expect(s.recording).toBe(false);
    loop.mute(false);
    expect(loop.state).toBe('listening');
    loop.end();
    expect(loop.state).toBe('ended');
    expect(s.stops).toBe(1);
  });
});

describe('plain messages and the voice list', () => {
  it('says plainly why it cannot listen', () => {
    expect(talkProblem({ sttReady: true, mic: { ok: false, problem: 'insecure' } })).toMatch(/https/);
    expect(talkProblem({ sttReady: false, mic: { ok: true } })).toMatch(/Settings → Voice/);
    expect(talkProblem({ sttReady: true, mic: { ok: true } })).toBeUndefined();
  });
  it('lists the locally made voices with ids the server takes', () => {
    const c = voiceChoices({ builtin: [{ id: 'bm_george' }], cloned: [{ id: 'v1', name: 'jarvis' }], piper: [{ id: 'piper:anna', name: 'anna' }] });
    expect(c.map((x) => x.id)).toEqual(['', 'piper:anna', 'clone:jarvis', 'bm_george']);
  });
});
