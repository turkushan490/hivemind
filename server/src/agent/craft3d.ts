// R301 E: the craft of building a creature, short enough for a local 9B model and in the words of our own helpers. Read
// for this: github.com/arjun988/blender-skills and github.com/RobLe3/cc-blender-skill (both MIT, credit in docs/chat-and-talk.md).
// Nothing of them is copied or run; these are our own words. What the AI learns by measuring (lessons3d.ts) comes on top.

export const CRAFT_3D: readonly string[] = [
  'A NAMED CHARACTER (also written in small letters) is never built from memory: call find_references with its name first, unless pictures of it are in the chat already. Nothing found: say so in the answer.',
  'BASE: count in head heights. A grown person is 7 to 8 heads high, a cartoon hero 4 to 6, a cute one 2 to 3. Shoulders 2 to 2.5 heads wide, hips 1.5 to 2; hanging hands reach the middle of the thigh.',
  'FOUR LEGS: the front elbow points back and the knee of the back leg points to the front, with the heel high above the ground behind it. The neck leaves the shoulders at a slant. A hunter is heavy at the shoulders, a grazer at the hips.',
  'WINGS grow from the shoulder blades, high on the back, with a deep chest under them.',
  'ORDER: big masses first (body, head, limbs, tail), then the forms on them (muzzle, thighs, brow), then details (eyes, claws, spikes). Never make details while a mass is still wrong: they move with it.',
  'OUTLINE: a good figure is known by its black outline alone. Get front and side right before anything else.',
  'COMPARE: change the part with the biggest measured difference, one or two parts a build, by exactly the measured mm; then build and measure again. Fix place first, then length, then thickness.',
  'VIEWS THAT DISAGREE: one model cannot follow two pictures with other proportions. Take the height from the front, the depth from the side, and say which picture you followed.',
  'JOINS: every limb starts well inside its neighbour, a third of its own thickness at least, and gets thinner to its end; thick to thin looks grown, the same thickness looks like a pipe.',
  'SKIN: put all masses in ONE blend, with soft about a tenth of the thinnest limb; small sharp things (claws, teeth, horns) keep a small soft, or they melt away. blend remeshes, so do it once, at the end, and mirror before it.',
  'DETAIL belongs on face, hands and feet; keep the belly and the back calm.',
];

export const craftNote = () => `\n\nHOW FIGURES ARE BUILT (for a creature, animal or character; the user's sizes and pictures come first):\n${CRAFT_3D.map((l) => `- ${l}`).join('\n')}`;
