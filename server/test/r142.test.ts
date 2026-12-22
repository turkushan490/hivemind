// R142 (2026-12-22): a question with typos about the pictures was answered with the pictures, four times.
import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '@hivemind/shared';
import { exactPrompts, heuristicPlan, promptOnlyAsk } from '../src/agent/chatAgent.js';
import { otherWords } from '../src/agent/pictureClosing.js';

const Q = 'wy is there food in back of image ? give me promp u made ?';
const pics = [55, 67, 69].map((n) => ({ n, path: `picture-${n}.png`, prompt: `Nidoking ${n}, in a still life of food` }));

describe('R142', () => {
  it('a word it does not know means there is a question to read', () => {
    expect(otherWords(Q)).toEqual(expect.arrayContaining(['wy', 'food', 'promp']));
    expect(otherWords('give me the image that u made that ar good till now')).toEqual([]);
  });
  it('"promp" is the prompt: text, no new picture', () => {
    expect(promptOnlyAsk(Q)).toBe(true);
    expect(heuristicPlan(Q, false).action).toBe('answer');
  });
  it('the exact prompt: of the picture named, else the ones just shown, else the newest', () => {
    const card = [{ type: 'gallery', gallery: { rows: [{ n: 67, path: '', name: '', replaced: [] }] } }] as ChatEvent[];
    expect(exactPrompts(Q, pics, card)).toContain('Picture 67: Nidoking 67, in a still life of food');
    expect(exactPrompts(Q, pics, card)).not.toContain('Picture 69');
    expect(exactPrompts('send me the prompt of picture 55', pics, card)).toContain('Picture 55:');
    expect(exactPrompts(Q, pics)).toContain('Picture 69:');
    expect(exactPrompts('hello', pics)).toBe('');
  });
});
