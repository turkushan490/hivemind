import { describe, expect, it } from 'vitest';
import { DEFAULT_STT_WORDS, sttPrompt } from '../src/services/voice.js';

describe('speech to text word hints', () => {
  it('always has the default names', () => {
    expect(sttPrompt()).toBe(`${DEFAULT_STT_WORDS.join(', ')}.`);
  });

  it('puts the user words first, without doubles, and stays under the prompt limit', () => {
    expect(sttPrompt(' Bulbasaur ,gengar;;\nPony ').startsWith('Bulbasaur, gengar, Pony, Nidoking, Pokémon')).toBe(true);
    const long = sttPrompt(Array.from({ length: 200 }, (_, i) => `Name${i}`).join(','));
    expect(long.length).toBeLessThanOrEqual(351);
    expect(long.startsWith('Name0, Name1')).toBe(true);
  });
});
