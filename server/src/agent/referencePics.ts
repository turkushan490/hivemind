// R199: the reference pictures find_references saves are SHOWN (a numbered card with ticks) and used for 3D models.
// Before, they were saved silently and only their tags reached the model: right colours, no details.
import type { ChatEvent } from '@hivemind/shared';

export interface ReferenceSet {
  subject: string;
  paths: string[];
}

interface Turn {
  role: string;
  text?: string;
  events?: unknown;
}

/** The newest reference card of the chat, and the numbers the user ticked on it (the card's own button text). */
export function referencesIn(history: readonly Turn[]): { set?: ReferenceSet; chosen: number[] } {
  let set: ReferenceSet | undefined;
  let chosen: number[] = [];
  for (const m of history) {
    if (m.role === 'assistant') {
      for (const e of (Array.isArray(m.events) ? m.events : []) as ChatEvent[]) {
        if (e.type !== 'references' || !Array.isArray(e.paths) || !e.paths.length) continue;
        set = { subject: e.subject, paths: e.paths };
        chosen = [];
      }
    } else if (m.role === 'user' && set) {
      const nums = /^Use reference pictures? ([\d, ]+)\./.exec(m.text ?? '')?.[1];
      if (nums) chosen = validNumbers(nums.split(',').map(Number), set);
    }
  }
  return { ...(set && { set }), chosen };
}

export const validNumbers = (list: unknown, set: ReferenceSet): number[] =>
  [...new Set((Array.isArray(list) ? list : [list]).map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= set.paths.length);

/** What the AI is told right after the pictures were found. */
export const SHOWN_NOTE = (n: number, for3d: boolean) =>
  `\nTHE USER SEES these ${n} pictures now as a card, numbered 1-${n}, with ticks for the right ones.${
    for3d
      ? ' This is for a 3D model, which copies the references: when the user asked for pictures or references first, or did not say to go on without asking, STOP here: end your answer with one short question which numbers are right. Build after their answer.'
      : ' When the user asked to see or choose references, stop here and ask which numbers are right.'
  }`;

/** For the system prompt of a 3D turn: the references that exist and how to use them. */
export function referencesNote(set: ReferenceSet | undefined, chosen: readonly number[], pictureWay: boolean): string {
  if (!set) return '';
  return `\nREFERENCE PICTURES IN THIS CHAT: ${set.paths.length} of ${set.subject.slice(0, 80)}, numbered 1-${set.paths.length} on the card the user sees.${
    chosen.length ? ` The user ticked: ${chosen.join(', ')}. Use exactly those.` : ' The user may name the right ones in their message.'
  } They are the example for the 3D model: make_3d_model takes them as "references": [numbers]${
    pictureWay ? '; make_3d_from_picture takes ONE as "reference": number (with figure: true for a character: its sides are made from it). A character or animal that must look like its references: make_3d_from_picture, unless the user wants it built in Blender by hand' : ''
  }.`;
}

/** What the vision model lists from the references before anything is built. */
export const DETAILS_QUESTION = (subject: string) =>
  `These pictures all show: "${subject.slice(0, 200)}". Someone will build it as a 3D model and forgets details. List every visible feature that makes it recognisable, most important first, at most 14 lines, each starting with "- ": the part, its shape, where it sits (as a fraction of the height), how big (as a fraction of the height), how many, its colour. Include small parts: horns, ears, spikes, plates, claws, teeth, eyes, belly pattern, tail, clothing, markings. Only what you can see in the pictures. No intro.`;

export const detailLines = (said: string): string[] =>
  said
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .split('\n')
    .map((l) => /^\s*(?:[-*•]|\d+[.)])\s+(.{3,})$/.exec(l)?.[1]?.trim().slice(0, 180))
    .filter((x): x is string => !!x)
    .slice(0, 14);

/** The look at a figure next to a reference: which details are missing. */
export const detailQuestion = (want: string, parts: readonly string[], details: readonly string[]) =>
  `Picture 1 is a 3D model from the front, picture 2 the same model from a three-quarter angle. Picture 3 is a reference picture of what it must be: "${want.slice(0, 300)}". The pose may differ. Go through the features of the reference${
    details.length ? `:\n${details.map((d) => `- ${d}`).join('\n')}\n` : ' '
  }and name every one that is missing, far too plain or in the wrong place on the model. Start with "yes" only when all of them are clearly there. Otherwise at most 8 lines, the most important first, each starting with "- ", naming the part${parts.length ? ` (parts of the model: ${parts.join(', ').slice(0, 400)})` : ''} and what to add or change. Do not judge the background or the render style.`;
