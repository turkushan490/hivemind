// R229 (2026-12-27): "/image-prompt …" and "use the image prompt skill" were ignored, and a picture was made.
import { describe, expect, it } from 'vitest';
import { skillsNamed } from '../src/agent/skillNames.js';
import { promptFaults, sureOfPrompt, tidyPrompt, writerSystem } from '../src/agent/promptWork.js';

const MINE = ['image-prompt', 'video-prompt-single', 'video-prompt-triple', 'sfw', 'my-skill', 'frontend-design'];

describe('R229: a skill named in the message', () => {
  it('"/name" and "/skill name" at the start', () => {
    expect(skillsNamed('/image-prompt a squirrel walks on the ice', MINE)).toEqual(['image-prompt']);
    expect(skillsNamed('/skill video-prompt-triple a squirrel', MINE)).toEqual(['video-prompt-triple']);
    expect(skillsNamed('/sfw /image-prompt a squirrel', MINE)).toEqual(['sfw', 'image-prompt']);
    expect(skillsNamed('look in /image-prompt/files', MINE)).toEqual([]);
  });
  it('in plain words, also dictated', () => {
    expect(skillsNamed('hey, use the skill image prompt. main is a squirrel', MINE)).toEqual(['image-prompt']);
    expect(skillsNamed('use the Video Prompt Triple skill for this', MINE)).toEqual(['video-prompt-triple']);
    expect(skillsNamed('gebruik de skill sfw', MINE)).toEqual(['sfw']);
  });
  it('not a skill: no skill word, a skill that is changed, one plain word', () => {
    expect(skillsNamed('make an image prompt of a squirrel', MINE)).toEqual([]);
    expect(skillsNamed('change the image-prompt skill: shorter', MINE)).toEqual([]);
    expect(skillsNamed('he has a lot of skill and keeps it sfw', MINE)).toEqual([]);
  });
  it('the writer knows how to tell a small story', () => {
    expect(writerSystem({ skills: [] })).toMatch(/one story in order/);
  });
});

const RULES = '${main=[description]}\n${main2=[description]}\n\n${main} in <Picture 1> [action] ${main2} in <Picture 2>. ${main} [next action] and says, <d>[spoken words]<d>\n\n- Replace every [ ]. Never output the brackets.\n- Leave out any part they do not give.\n- Exactly three prompts, with --- between them.';
const SEA = 'main is a squirrel that is walking on the water, main 2 is a bear. squirrel is going to meet bear. make a small story with three prompts';

describe('R229: a small story of two who meet', () => {
  it('main gets its definition and nobody speaks, also without "says"', () => {
    const t = tidyPrompt('${main2=a bear}\n\nIn <Picture 1> a squirrel that is walking on the water comes to the shore. The squirrel waves at ${main2} in <Picture 2>.\n<d>Hey, there you are!<d>\n\n---\n\n${main2=a bear}\n\nThe squirrel stops next to ${main2}. <d>Hello.<d>\n\n---\n\n${main2=a bear}\n\nThe squirrel and ${main2} look at the sun.', RULES, SEA, 3);
    expect(t).not.toMatch(/<d>|Hey|Hello/);
    expect(t.match(/\$\{main=a squirrel\}/g)).toHaveLength(3);
    expect(t).not.toMatch(/(?<!=)a squirrel|the squirrel/i);
  });
  it('a definition says who; the walking stays in the scene (and stays when it stands nowhere else)', () => {
    const one = SEA.replace(' with three prompts', '');
    expect(tidyPrompt('${main=a squirrel that is walking on the water}\n${main2=a bear}\n\n${main} walks on the water to ${main2}.', RULES, one, 1)).toMatch(/^\$\{main=a squirrel\}\n/);
    expect(tidyPrompt('${main=a squirrel that is walking on the water}\n${main2=a bear}\n\n${main} meets ${main2}.', RULES, one, 1)).toMatch(/walking on the water\}/);
  });
  it('swimming and a scene of five words go back; the picture places of the format are fine', () => {
    const p = (x: string) => '${main=a squirrel}\n${main2=a bear}\n\n${main} in <Picture 1> ' + x + ' ${main2} in <Picture 2>.';
    const long = 'walks on the calm water in small steps and looks up when it sees the shape in the distance. It walks a little faster and waves at';
    const f = (a: string[]) => promptFaults(a.join('\n\n---\n\n'), { rules: RULES, asked: SEA, count: 3 }).join(' | ');
    expect(f([p(long), p(long.replace('waves', 'smiles')), p(long.replace('waves', 'nods'))])).toBe('');
    expect(f([p(long), p('stops next to'), p(long.replace('walks on', 'swims in'))])).toMatch(/never swims.*prompt 2 is too thin|prompt 2 is too thin.*never swims/);
  });
  it('code puts right what a small model repeats: swimming, a name without its mark, the picture in front', () => {
    const d = '${main=a squirrel}\n${main2=a bear}\n\n';
    const t = tidyPrompt(d + 'In <Picture 1> a squirrel walks on the water to the shore where a bear stands waiting. The squirrel waves.\n\n---\n\n' + d + 'In <Picture 2> ${main} in <Picture 1> reaches ${main2}.\n\n---\n\n' + d + '${main2} in <Picture 2> ${main} in <Picture 1> and bear swim side by side. They hold hands underwater as they laugh.', RULES, SEA, 3);
    const scenes = t.split('---').map((x) => x.trim().split('\n').at(-1));
    expect(scenes).toEqual([
      '${main} in <Picture 1> walks on the water to the shore where ${main2} in <Picture 2> stands waiting. ${main} waves.',
      '${main} in <Picture 1> reaches ${main2} in <Picture 2>.',
      '${main} in <Picture 1> and ${main2} in <Picture 2> walk side by side. They hold hands as they laugh.',
    ]);
  });
  it('R231: a name stands once, and "toward" is not missing', () => {
    const one = SEA.replace(' with three prompts', ', one image');
    const d = '${main=a squirrel}\n${main2=a bear}\n\n';
    expect(tidyPrompt(d + '${main} in <Picture 1> walks on the water ${main2} in <Picture 2> ${main2} stands still. ${main2} ${main2} looks up.', RULES, one, 1)).toBe(d + '${main} in <Picture 1> walks on the water toward ${main2} in <Picture 2> stands still. ${main2} looks up.');
    expect(tidyPrompt(d + '${main} in <Picture 1> walks on the water toward ${main2} in <Picture 2>. ${main} and ${main2} smile.', RULES, one, 1)).toBe(d + '${main} in <Picture 1> walks on the water toward ${main2} in <Picture 2>. ${main} and ${main2} smile.');
  });
  it('"on the water" is never lost, and no sunset nobody asked for', () => {
    const one = SEA.replace(' with three prompts', ', one image');
    const t = tidyPrompt('${main=a squirrel that is walking on the water}\n${main2=a bear}\n\n${main} in <Picture 1> walking toward ${main2} in <Picture 2>. They are meeting on a calm lake at sunset. The sky is overcast, casting a soft light over the scene.', RULES, one, 1);
    expect(t).toBe('${main=a squirrel that is walking on the water}\n${main2=a bear}\n\n${main} in <Picture 1> walking toward ${main2} in <Picture 2>. They are meeting on a calm lake.');
    expect(tidyPrompt('${main=a squirrel}\n\n${main} sits at sunset.', RULES, 'main is a squirrel that sits outside at sunset', 1)).toMatch(/at sunset/);
  });
  it('"use the image prompt skill" is a new prompt, "use that prompt" is not', () => {
    const o = { chat: true, rough: false, follows: false, intents: [], newPrompt: false };
    expect(sureOfPrompt('use the image prompt skill. main is a squirrel on the water, main 2 is a bear', o)).toBe(true);
    expect(sureOfPrompt('hey, use the skill image prompt. main is a squirrel on the water, main 2 is a bear', o)).toBe(true);
    expect(sureOfPrompt('use that prompt and make the picture of the squirrel now for me', o)).toBe(false);
  });
});
