// R229 (2026-12-27): "/image-prompt …" and "use the image prompt skill" were ignored, and a picture was made.
import { describe, expect, it } from 'vitest';
import { skillsNamed } from '../src/agent/skillNames.js';
import { writerSystem } from '../src/agent/promptWork.js';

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
