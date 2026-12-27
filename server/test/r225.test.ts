// R225 (2026-12-27): a man, a cat and a dog in three scenes: characters defined where they do not play, words nobody asked
// for, "${main} and pets", <Picture 1> twice.
import { describe, expect, it } from 'vitest';
import { promptFaults, tidyPrompt } from '../src/agent/promptWork.js';

const SINGLE =
  '## Format\n\n${main=[description]}\n${main2=[description]}\n\n${main} in <Picture 1> [action] ${main2} in <Picture 2>. ${main} [next action] and says, <d>[spoken words]<d>\n\n## Rules\n\n- Replace every [ ] with content from the user\'s request. Never output the brackets.\n- Use only what the user gives. Leave out any part they do not give.';
const TRIPLE = `${SINGLE}\n- Write exactly three video prompts with a line containing only \`---\` between them.`;
const ASK = 'main is a man walking to the cat, main pets it. the second scene is main goes to main 3 that is a dog that is outside of the picture and picks it up. the third one he walks onto the street towards the beach. main 2 is the cat';

describe('R225', () => {
  it('three scenes: each defines who plays in it, no words, one picture mark', () => {
    const raw = [
      '${main=a man}\n${main2=a cat}\n${main3=a dog}\n\n${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} pets ${main2} and says, <d>"hello little one"<d>',
      '${main} in <Picture 1> walks to ${main3} outside of <Picture 1> and picks it up. ${main} says, <d>come here<d>',
      '${main=a man}\n${main2=a cat}\n${main3=a dog}\n${main} in <Picture 1> walks onto the street towards the beach holding the dog, near the edge of <Picture 1>',
    ].join('\n---\n');
    const t = tidyPrompt(raw, TRIPLE, ASK);
    expect(t.split('\n\n---\n\n')).toEqual([
      '${main=a man}\n${main2=a cat}\n\n${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} pets ${main2}.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> walks to ${main3} outside of the picture and picks it up.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> walks onto the street towards the beach holding ${main3}, near the edge of the picture.',
    ]);
    expect(promptFaults(t, { rules: TRIPLE, asked: ASK })).toEqual([]);
  });
  it('"main 3" is no picture 3, and a mark stands after its own character', () => {
    const p = '${main=a man}\n${main3=a dog}\n\n${main} walks onto the street with ${main3} in <Picture 3> in <Picture 1>.';
    const f = promptFaults(p, { rules: SINGLE, asked: ASK }).join();
    expect(f).toMatch(/no picture 3/);
    expect(f).toMatch(/directly after the character/);
    expect(promptFaults(p.replace(' in <Picture 1>', ''), { rules: SINGLE, asked: 'the dog is in picture 3' }).join()).not.toMatch(/no picture/);
  });
  it('what the models did wrong is put right by code, without a second try', () => {
    // Definitions on one line, once more inside the scene, a picture for main 3, two pictures in a row.
    const raw = [
      '${main=man} ${main2=cat} ${main3=dog}\n${main=man} walks towards ${main2=cat} in <Picture 2> in <Picture 1>. ${main} pets the cat.',
      '${main=man}\n${main2=cat}\n${main3=dog}\n${main=man}\n\n${main} in <Picture 1> walks toward ${main3} in <Picture 3> that is outside of the picture. ${main} picks up ${main3}.',
      '${main=man}\n${main3=dog}\n\n${main} in <Picture 1> walks onto the street toward the beach with ${main3}.',
    ].join('\n---\n');
    const live = 'make one with 3, where the main is a man walking to the cat, main pets it. the second scene is main goes to main 3 that is a dog that is outside of the picture and picks it up. and the third one he walks onto the street towards the beach';
    const t = tidyPrompt(raw, TRIPLE, live);
    expect(t.split('\n\n---\n\n')).toEqual([
      '${main=man}\n${main2=cat}\n\n${main} in <Picture 1> walks towards ${main2} in <Picture 2>. ${main} pets ${main2}.',
      '${main=man}\n${main3=dog}\n\n${main} in <Picture 1> walks toward ${main3} that is outside of the picture. ${main} picks up ${main3}.',
      '${main=man}\n${main3=dog}\n\n${main} in <Picture 1> walks onto the street toward the beach with ${main3}.',
    ]);
    expect(promptFaults(t, { rules: TRIPLE, asked: live })).toEqual([]);
  });
  it('scenes without --- between them, and definitions only inside the sentences', () => {
    const want = [
      '${main=a man}\n${main2=a cat}\n\n${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} pets ${main2}.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> walks to ${main3} who is outside of the picture.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> walks to the beach with ${main3}.',
    ];
    const once = '${main=a man}\n${main2=a cat}\n${main3=a dog}\n\n**Scene 1:** ${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} pets ${main2}.\n\nScene 2: ${main} walks to ${main3} who is outside of the picture.\n\nScene 3: ${main} walks to the beach with ${main3}.';
    const again = '${main=a man}\n${main2=a cat}\n${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} pets ${main2}.\n\n${main=a man}\n${main3=a dog}\n${main} walks to ${main3} who is outside of the picture.\n\n${main=a man}\n${main3=a dog}\n${main} walks to the beach with ${main3}.';
    const inside = '${main=a man} in <Picture 1> walks to ${main2=a cat} in <Picture 2>. ${main=a man} pets ${main2=a cat}.\n---\n${main=a man} walks to ${main3=a dog} who is outside of the picture.\n---\n${main=a man} walks to the beach with ${main3=a dog}.';
    for (const raw of [once, again, inside]) {
      const t = tidyPrompt(raw, TRIPLE, ASK);
      expect(t.split('\n\n---\n\n')).toEqual(want);
      expect(promptFaults(t, { rules: TRIPLE, asked: ASK })).toEqual([]);
    }
  });
  it('the whole story in every prompt is cut into its scenes; plain quotes and a fourth prompt go', () => {
    const defs = '${main=a man}\n${main2=a cat}\n${main3=a dog}\n\n';
    const story = (v: string) => `${defs}\${main} in <Picture 1> ${v} to \${main2} and pets it. \${main} waits\n\n\${main} goes to \${main3} that is outside of the picture.\n\n\${main} walks to the beach with \${main3}.`;
    const want = [
      '${main=a man}\n${main2=a cat}\n\n${main} in <Picture 1> walks to ${main2} in <Picture 2> and pets it. ${main} waits.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> goes to ${main3} that is outside of the picture.',
      '${main=a man}\n${main3=a dog}\n\n${main} in <Picture 1> walks to the beach with ${main3}.',
    ];
    expect(tidyPrompt(['walks', 'moves', 'goes'].map(story).join('\n---\n'), TRIPLE, ASK).split('\n\n---\n\n')).toEqual(want);
    const four = [`${want[0]} "You are so soft."`, `${want[1]} "Come here."`, `${want[2]} "Let us go."`, `${want[2]} "Nice sand."`].join('\n---\n');
    expect(tidyPrompt(four, TRIPLE, ASK).split('\n\n---\n\n')).toEqual(want);
  });
  it('the joining word of an empty place goes too', () => {
    expect(tidyPrompt('${main=a man}\n${main2=a cat}\n\n${main} in <Picture 1> walks to ${main2} in <Picture 2>. ${main} [next action] and pets ${main2}.', SINGLE, ASK)).toMatch(/\$\{main\} pets \$\{main2\}\.$/);
  });
  it('words the user asks for stay, also without the exact words', () => {
    const p = '${main=a man}\n${main2=a cat}\n\n${main} in <Picture 1> pets ${main2} in <Picture 2> and says, <d>Where is the cat<d>';
    expect(tidyPrompt(p, SINGLE, 'a man pets a cat and talks to it')).toBe(p);
    expect(tidyPrompt(p, SINGLE, 'een man aait een kat en zegt iets liefs')).toBe(p);
  });
});
