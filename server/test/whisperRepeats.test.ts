import { describe, expect, it } from 'vitest';
import { dropRepeats } from '../src/services/whisper.js';

describe('whisper repeat filter', () => {
  it('cuts a phrase whisper got stuck on to two copies', () => {
    const stuck = `Hey, we have a photo ${'of a photo '.repeat(40)}The second time it worked.`;
    expect(dropRepeats(stuck.replace(/\s+/g, ' ').trim())).toBe('Hey, we have a photo of a photo of a photo The second time it worked.');
  });
  it('leaves normal speech alone', () => {
    const t = 'I told it to keep the fifth position, very very important, and only change the hair.';
    expect(dropRepeats(t)).toBe(t);
  });
});
