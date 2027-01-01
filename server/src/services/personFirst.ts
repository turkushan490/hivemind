// R194: a person goes before the night work. The moment a message comes in through a chat, HiveBot or the API, every
// night job (Model test, agent test, memory runs, nightly training, uncensoring) stops what it is doing and frees the
// GPU; it goes on where it was once nothing has happened for PERSON_QUIET_MS. Before, the tests only looked between two
// questions, only at web chats, and their model stayed on the card, so a question at night waited for the test.
// No imports: workTracker and the jobs use this, never the other way round.

/** This long nothing from a person before night work goes on (the user's choice, 2026-12-26). */
export const PERSON_QUIET_MS = 5 * 60_000;
let quietMs = PERSON_QUIET_MS;

let running = 0;
let lastAt = Number.NEGATIVE_INFINITY;
const subs = new Set<() => void>();

// R333: "No night work today" (services/nightOff.ts): until then night work stays away as if a person were there.
let offUntil = 0;
/** Until when (ms) the owner sent the night work away; 0 = not. */
export const nightOffUntil = () => (offUntil > Date.now() ? offUntil : 0);
export function setNightOffUntil(ms: number): void {
  offUntil = ms;
  if (nightOffUntil()) for (const s of [...subs]) s();
}

/** Work for a person begins (a chat turn, a HiveBot question, an API call); call the returned function when it ends. */
export function personBegins(): () => void {
  running++;
  lastAt = Date.now();
  for (const s of [...subs]) {
    try {
      s();
    } catch {
      /* one job's trouble never holds up the person */
    }
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    running = Math.max(0, running - 1);
    lastAt = Date.now();
  };
}

// R301: a 3D model that builds on by itself for an hour is a background job: another chat gets the GPU first.
let aside = 0;
/** This turn goes on by itself from here; call the returned function when it ends. */
export function goesAside(): () => void {
  aside++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    aside = Math.max(0, aside - 1);
  };
}
/** Is there a person waiting for an answer, apart from the work that goes on by itself? */
export const personWaits = () => running > aside;
/** The same, asked by a turn that is itself being answered for a person. */
export const othersWait = () => running > aside + 1;

/** Is something being answered for a person right now? */
export const personWorking = () => running > 0;
/** Something is being answered, or was less than five minutes ago: no night work now. */
export const personHere = () => running > 0 || nightOffUntil() > 0 || Date.now() - lastAt < quietMs;
/** Why night work waits, in words for the pages; undefined = it may run. */
export function personWhy(byHand = false): string | undefined {
  if (!byHand && nightOffUntil()) return 'you chose "No night work today"';
  if (running > 0) return 'a chat or HiveBot is answering';
  if (Date.now() - lastAt < quietMs) return `you used the chat or HiveBot a moment ago (it goes on after ${Math.round(quietMs / 60_000) || 1} quiet minutes)`;
  return undefined;
}

/**
 * A signal for one piece of night work: aborted by `outer`, and at once when a person comes in. `yielded()` tells the
 * two apart: then the piece is done again later. Call `done()` when the piece is over. R307: `mine` false = this piece
 * may go on beside the person (another card); `stop()` ends it all the same.
 */
export function personStops(outer: AbortSignal, mine: () => boolean = () => true): { signal: AbortSignal; yielded(): boolean; stop(): void; done(): void } {
  const ctl = new AbortController();
  let yielded = false;
  const stop = () => {
    if (ctl.signal.aborted) return;
    yielded = true;
    ctl.abort('person');
  };
  const onPerson = () => void (mine() && stop());
  const onOuter = () => ctl.abort(outer.reason);
  if (outer.aborted) onOuter();
  else outer.addEventListener('abort', onOuter, { once: true });
  subs.add(onPerson);
  if (running > 0) onPerson();
  return {
    signal: ctl.signal,
    yielded: () => yielded && !outer.aborted,
    stop,
    done: () => {
      subs.delete(onPerson);
      outer.removeEventListener('abort', onOuter);
    },
  };
}

/** Tests only. */
export function resetPerson(ms = PERSON_QUIET_MS) {
  running = 0;
  aside = 0;
  lastAt = Number.NEGATIVE_INFINITY;
  offUntil = 0;
  subs.clear();
  quietMs = ms;
}
