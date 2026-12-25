// R184: reading the running answer aloud while it is written (the chat's 🔈 toggle, and conversation mode), and the
// agent's read_aloud tool. The queue only reads text it did not take in before, so a reconnect or a live join never
// reads anything twice; joining an answer half way reads only what comes next.
import type { ChatEvent } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { answerSoFar } from '../hivebotChatApi';
import type { SpeechQueue } from './speechQueue';

type Queue = Pick<SpeechQueue, 'feed' | 'skip' | 'end' | 'say'> & { voice: string | undefined };

/** What this page did with each turn already (lives as long as the page, so a chat switch or reconnect keeps it). */
const handledOnPage = new Set<string>();

export interface ReadAlongOpts {
  /** Read the answer while it is written. */
  auto: boolean;
  voice?: string;
  /** The answer before this turn (read_aloud "last_answer" when the server sent no text). */
  lastAnswer: () => string;
}

/**
 * One step for the live events of turn `key`: plays read_aloud events once, feeds the answer text to the queue
 * (auto), and ends it when the turn is over. The first time a turn is seen with text in it (a join or a page reload),
 * that text and earlier read_aloud events are taken as already heard.
 */
export function readAlongStep(q: Queue, handled: Set<string>, key: string, events: ChatEvent[], o: ReadAlongOpts) {
  const text = answerSoFar(events);
  const first = !handled.has(`${key}:seen`);
  handled.add(`${key}:seen`);
  events.forEach((ev, i) => {
    if (ev.type !== 'read_aloud') return;
    const id = `${key}:ra${i}`;
    if (handled.has(id)) return;
    handled.add(id);
    if (first) return; // from before this page joined
    const say = ev.text?.trim() || o.lastAnswer().trim();
    if (!say) return;
    // The turn's own short line after the tool is not read over it.
    handled.add(`${key}:noauto`);
    q.voice = o.voice || undefined;
    q.say(say);
  });
  if (!o.auto || handled.has(`${key}:noauto`)) return;
  q.voice = o.voice || undefined;
  if (first && text) q.skip(key, text);
  else q.feed(key, text);
  if (events.some((e) => e.type === 'done' || e.type === 'error')) q.end(key);
}

/** Runs readAlongStep on every change of the live events (null = no turn running). */
export function useReadAlong(q: Queue, key: string | undefined, events: ChatEvent[] | null, o: ReadAlongOpts) {
  const { auto, voice } = o;
  useEffect(() => {
    if (!key || !events) return;
    readAlongStep(q, handledOnPage, key, events, o);
    // o.lastAnswer is read at the moment of a read_aloud only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, key, events, auto, voice]);
}

const AUTO_KEY = 'hm.chat.readAloud';

/** "Read answers aloud" on/off, remembered per browser. */
export function useAutoRead(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(AUTO_KEY) === '1';
    } catch {
      return false;
    }
  });
  const set = (v: boolean) => {
    setOn(v);
    try {
      localStorage.setItem(AUTO_KEY, v ? '1' : '0');
    } catch {
      /* a convenience only */
    }
  };
  return [on, set];
}
