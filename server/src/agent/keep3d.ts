// R217: "keep going until it is perfect" stopped by itself: after 2 rounds without improvement, 6 looks, 15 minutes, 3
// pushes, or because the AI wrote "I fixed it" without calling a tool. When the user says to go on until it is right, code
// starts every round fresh (the script that stands, the faults, what was tried) and only a check from every side without
// faults ends it, or the Stop button, or KEEP_MS.
import type { Round3d } from './lessons3d.js';

export const KEEP_MS = 3 * 60 * 60_000;
export const KEEP_STEPS = 1500;
/** Rounds in a row that only failed to do anything (no tool, the same script): then something is really broken. */
export const KEEP_IDLE = 12;
/** The lessons are written down now and then, so a Stop after an hour does not lose them. */
export const LEARN_EVERY = 6;

/** "keep going until it's perfect", "keep editing till it is", "ga door totdat het klopt", "stop niet voordat het goed is". */
const UNTIL =
  /\b(?:keep|continue|go(?:ing)? on|carry on|repeat|ga|blijf|doorgaan|door|verder)\b[^.!?\n]{0,60}\b(?:un)?till?\b(?!\s*(?:\d|tomorrow|tonight|monday))|\b(?:ga|blijf|doorgaan|door|verder)\b[^.!?\n]{0,60}\btot(?:\s?dat)?\b(?!\s*(?:\d|morgen|vanavond|straks|zo\b))|\b(?:don'?t|do not|never|not) stop\b[^.!?\n]{0,30}\b(?:until|till?|before|unless)\b|\bniet\b[^.!?\n]{0,20}\bstoppen\b[^.!?\n]{0,30}\b(?:tot|voor)(?:\s?dat)?\b|\bstop niet\b[^.!?\n]{0,30}\b(?:tot|voor)(?:\s?dat)?\b/i;
export const untilGood = (text: string) => UNTIL.test(text);
/** Said in this message, or in the one a Continue / "keep going" goes on with. */
export const keeps3d = (text: string, goesOn: boolean, earlier: readonly string[]) => untilGood(text) || (goesOn && earlier.slice(-3).some(untilGood));

/** The line "Still off on X version 3 (found by the check): …" is written by code; the AI copied it instead of building. */
const LEFT = /(?:^|\n)[ \t]*\*\*(?:Still off on|Nog niet goed aan|Checklist of|Lijst van) [^\n]*\n(?:[ \t]*[-*•][^\n]*(?:\n|$))*/g;
export const withoutLeft = (text: string) => text.replace(LEFT, '\n').replace(/\n{3,}/g, '\n\n').trim();

export function nextRound3d(o: { name: string; version: number; round: number; script: string; faults: readonly string[]; tries: readonly Round3d[]; why?: string; /** R301: false: nobody said "until it is right", it goes on because it gets better. */ asked?: boolean }): string {
  const tries = o.tries.slice(-6).map((r) => `- ${r.verdict}: ${r.changed.replace(/\s+/g, ' ').slice(0, 260)} => ${r.result.slice(0, 220)}`);
  if (!o.script.trim())
    return [
      `ROUND ${o.round}. ${o.why ?? `Start ${o.name} over from zero.`}`,
      ...(o.faults.length ? [`What was wrong with the old one:\n${o.faults.map((f) => `- ${f}`).join('\n')}`] : []),
      ...(tries.length ? [`What was tried before (do not do it the same way):\n${tries.join('\n')}`] : []),
      `Now make ONE real make_3d_model call: name "${o.name}", change_of "${o.name}", with a whole new "script". Do not write an answer: only the tool call counts.`,
    ].join('\n\n');
  const bad = o.tries.slice(-3).filter((r) => r.verdict === 'worse' || r.verdict === 'same').length === 3;
  return [
    `ROUND ${o.round}. ${o.asked === false ? 'It still gets better, so go on' : 'The user told you to go on until it is right, and it is not yet'}. ${o.name} version ${o.version} stands; every version you wrote about but did not build does not exist.${o.why ? ` ${o.why}` : ''}`,
    o.faults.length ? `What the check still sees on version ${o.version}:\n${o.faults.map((f) => `- ${f}`).join('\n')}` : 'The user says it is not right yet: compare it with what was asked and improve the weakest part.',
    ...(tries.length ? [`Your last tries (do not repeat one that failed or was worse):\n${tries.join('\n')}`] : []),
    `The script of version ${o.version}:\n${o.script}`,
    `Now make ONE real make_3d_model call: name "${o.name}", change_of "${o.name}", with "edit" for the parts you change (or the whole new script for a bigger change). Fix the biggest fault first and change the numbers clearly, not by a few percent.${bad ? ' Small changes did not help three times in a row: build the worst part in a completely different way now.' : ''} Leave out a fault that goes against the user's own words. Do not write an answer and do not say what you fixed: only the tool call counts.`,
  ].join('\n\n');
}
