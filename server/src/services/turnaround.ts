// R195: the four sides of one figure, for Pixal3D (which takes 1-4 views: front, left, back, right). Pure: the prompts
// for the chat's own picture tool (a picture changed with the source as reference, so the subject stays), the vision
// question that checks each side, and the reading of its answers. Code reads only fixed answer lines; it never decides
// what a picture shows itself. Directions: "left" is the figure's OWN left side, so in a true profile it faces the
// left edge of the picture; "right" faces the right edge.
export const SIDES = ['front', 'left', 'back', 'right'] as const;
export type Side = (typeof SIDES)[number];
export type SeenView = Side | 'three-quarter' | 'other';

const WHERE: Record<Side, string> = {
  front: 'straight from the front: the camera looks at the figure head-on, both eyes and both arms visible, the body symmetrical in the picture',
  left: "exactly from its LEFT side, a true 90 degree side profile: the figure faces the left edge of the picture, only one eye is visible, its left arm (the near arm) is toward the camera. Not a three-quarter view",
  back: 'straight from behind: the back of the head and the back of the body, no face visible',
  right: "exactly from its RIGHT side, a true 90 degree side profile: the figure faces the right edge of the picture, only one eye is visible, its right arm (the near arm) is toward the camera. Not a three-quarter view",
};

const KEEP =
  'The camera moves around the figure, the figure itself does not change: the same character with the same proportions, colours, clothes and details, a neutral standing pose with the arms a little away from the body, the whole body from head to feet in the picture at the same scale and height in the frame, centred, plain light grey background, even soft light, no other objects, no text, no shadow on the ground.';

/** The picture prompt for one side (the source picture goes along as the reference). */
export function sidePrompt(side: Side, subject = ''): string {
  const who = subject.replace(/\s+/g, ' ').trim().slice(0, 300);
  return `The same character as in the reference picture${who ? ` (${who})` : ''}, seen ${WHERE[side]}. ${KEEP}`;
}

/** The framing for a NEW picture of a figure that will get its sides: straight front, neutral pose, whole body. */
export function figurePicturePrompt(subject: string): string {
  return `${subject.replace(/\s+/g, ' ').trim().slice(0, 600)}. One single character, the whole body from head to feet in the picture, centred, seen straight from the front, neutral standing pose with the arms a little away from the body, plain light grey background, soft even light, no other objects, no text, no shadow on the ground.`;
}

/** The vision question for one side picture. Code reads only the three answer lines. */
export function sideCheckQuestion(side: Side, subject = ''): string {
  const who = subject.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `Picture 1 is a character${who ? ` (${who})` : ''}. Picture 2 should show the SAME character seen ${WHERE[side].split(':')[0]}.
Look at picture 2 and answer in exactly three lines:
VIEW: front, left, back, right, three-quarter or other (left = a side profile where the figure faces the LEFT edge of picture 2; right = it faces the RIGHT edge; three-quarter = turned only partly)
SAME: yes or no (the same character as picture 1: shape, colours, clothes, details)
WHOLE: yes or no (one figure, the whole body from head to feet, nothing cut off)`;
}

export interface SideCheck {
  view?: SeenView;
  same?: boolean;
  whole?: boolean;
}

const yes = (s: string | undefined) => (s === undefined ? undefined : /^y/i.test(s) ? true : /^n/i.test(s) ? false : undefined);

/** The answer lines of a side check (the last of each counts; anything else in the answer is ignored). */
export function readSideCheck(said: string): SideCheck {
  const text = String(said ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const last = (re: RegExp) => [...text.matchAll(re)].at(-1)?.[1]?.toLowerCase();
  const v = last(/VIEW:\s*\**\s*(front|left|back|right|three[- ]?quarter|3\/4|other)\b/gi);
  const view: SeenView | undefined = !v ? undefined : /three|3\/4/.test(v) ? 'three-quarter' : (v as SeenView);
  return { ...(view && { view }), ...(yes(last(/SAME:\s*\**\s*(yes|no)\b/gi)) !== undefined && { same: yes(last(/SAME:\s*\**\s*(yes|no)\b/gi)) }), ...(yes(last(/WHOLE:\s*\**\s*(yes|no)\b/gi)) !== undefined && { whole: yes(last(/WHOLE:\s*\**\s*(yes|no)\b/gi)) }) };
}

/** Is it the side that was asked? Every line must be there and right; a missing line is not a pass. */
export function sideVerdict(side: Side, c: SideCheck): { ok: boolean; why: string } {
  const why: string[] = [];
  if (!c.view) why.push('the viewer did not say which side it shows');
  else if (c.view !== side) why.push(`it shows ${c.view === 'three-quarter' ? 'a three-quarter view' : c.view === 'other' ? 'another view' : `the ${c.view}`}, not the ${side}`);
  if (c.same === false) why.push('it is not the same character');
  else if (c.same === undefined) why.push('the viewer did not say whether it is the same character');
  if (c.whole === false) why.push('the figure is not whole');
  else if (c.whole === undefined) why.push('the viewer did not say whether it is whole');
  return { ok: !why.length, why: why.join('; ') };
}

/** Sides that passed, in Pixal3D's order; front is needed for Pixal3D, so without a good front only TRELLIS.2 is left. */
export function usableSides<T>(got: Partial<Record<Side, { ok: boolean; pic: T }>>): { views?: { front: T; left?: T; back?: T; right?: T }; good: Side[]; left_out: Side[] } {
  const good = SIDES.filter((s) => got[s]?.ok);
  const left_out = SIDES.filter((s) => got[s] && !got[s]!.ok);
  if (!got.front?.ok || good.length < 2) return { good, left_out };
  const views: { front: T; left?: T; back?: T; right?: T } = { front: got.front.pic };
  for (const s of ['left', 'back', 'right'] as const) if (got[s]?.ok) views[s] = got[s]!.pic;
  return { views, good, left_out };
}

/** The renders of a finished model per side (mesh3d VIEWS: "side" turns the model 90°, so it faces right). */
export const RENDER_OF: Record<Side, 'front' | 'side' | 'back' | 'other_side'> = { front: 'front', right: 'side', back: 'back', left: 'other_side' };

/** The vision question that compares each side picture with the render of the model from that side. */
export function sideCompareQuestion(sides: readonly Side[]): string {
  return `These pictures come in pairs, one pair per side: ${sides.map((s, i) => `pictures ${2 * i + 1}-${2 * i + 2} = ${s.toUpperCase()}`).join(', ')}. In each pair the first picture shows a character from that side and the second is a render of a 3D model made from it, from the same side (a side render may be mirrored; colours of a render can be flatter).
For each side write one line: "<SIDE>: good", "<SIDE>: fair - <what differs>" or "<SIDE>: bad - <what is wrong or missing>", judging shape, proportions and every part (head, limbs, tail, ears, accessories).
Last line exactly: "WORST: <side>".`;
}

export type SideScore = 'good' | 'fair' | 'bad';
/** The per-side answers and the worst side (only the fixed lines are read). */
export function readSideCompare(said: string, sides: readonly Side[]): { scores: Partial<Record<Side, { score: SideScore; why: string }>>; worst?: Side } {
  const text = String(said ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const scores: Partial<Record<Side, { score: SideScore; why: string }>> = {};
  for (const s of sides) {
    const m = [...text.matchAll(new RegExp(`^\\W*${s}\\W*:\\s*\\**\\s*(good|fair|bad)\\b\\**\\s*[-–:]?\\s*(.*)$`, 'gim'))].at(-1);
    if (m) scores[s] = { score: m[1].toLowerCase() as SideScore, why: m[2].trim().slice(0, 200) };
  }
  const w = [...text.matchAll(/WORST:\s*\**\s*(front|left|back|right)\b/gi)].at(-1)?.[1]?.toLowerCase() as Side | undefined;
  return { scores, ...(w && sides.includes(w) && { worst: w }) };
}

/** One line for the card and the AI: "front good · left fair (tail too short) · worst: left". */
export function sideCompareLine(r: ReturnType<typeof readSideCompare>, sides: readonly Side[]): string {
  const parts = sides.flatMap((s) => (r.scores[s] ? [`${s} ${r.scores[s]!.score}${r.scores[s]!.why && r.scores[s]!.score !== 'good' ? ` (${r.scores[s]!.why.slice(0, 80)})` : ''}`] : []));
  return [...parts, ...(r.worst ? [`worst: ${r.worst}`] : [])].join(' · ');
}
