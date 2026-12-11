import { describe, expect, it } from 'vitest';
import { lastRecipe, pictureTotal, picturesStillNeeded, recipeLabel, recipeOf, styleOfRecipe, switchNeedsAsk } from '../src/agent/pictureRecipe.js';

const style = { model: 'waiIllustrious.safetensors', loras: [{ name: 'blastoise_v2.safetensors', strength: 0.8 }], negative: 'text', width: 832, height: 1216, steps: 28, cfg: 5 };

describe('picture recipes (R33)', () => {
  it('stores the exact recipe and draws again with the same look (not the same seed)', () => {
    const r = recipeOf(style, { subject: 'Blastoise', seed: 1234 })!;
    expect(r).toMatchObject({ model: style.model, loras: style.loras, negative: 'text', width: 832, height: 1216, steps: 28, cfg: 5, seed: 1234, subject: 'Blastoise' });
    const again = styleOfRecipe(r);
    expect(again).toMatchObject(style);
    expect(again).not.toHaveProperty('seed');
    expect(recipeOf(undefined)).toBeUndefined();
    expect(recipeLabel(r)).toBe('waiIllustrious + blastoise_v2 0.8');
  });

  it('the newest picture with a recipe is the look the user last saw', () => {
    const a = recipeOf(style)!;
    const b = recipeOf({ model: 'other.safetensors' })!;
    expect(lastRecipe([{ recipe: a }, { recipe: b }, {}])).toBe(b);
    expect(lastRecipe([{}])).toBeUndefined();
  });
});

describe('no silent model switch (R32)', () => {
  const kept = recipeOf(style)!;
  it('asks before another model or LoRA set the user did not ask for', () => {
    const ask = switchNeedsAsk(kept, { model: 'ponyRealism.safetensors' }, 'make it 6 pictures and use Blastoise colours');
    expect(ask).toMatch(/Do NOT switch/);
    expect(ask).toMatch(/Keep waiIllustrious/);
    expect(switchNeedsAsk(kept, { ...style, loras: [] }, 'change the theme')).toMatch(/Do NOT switch/);
  });
  it('lets the same recipe, or a switch the user asked for, through', () => {
    expect(switchNeedsAsk(kept, { model: style.model }, 'one more')).toBeUndefined();
    expect(switchNeedsAsk(kept, style, 'one more')).toBeUndefined();
    expect(switchNeedsAsk(kept, { model: 'ponyRealism.safetensors' }, 'try another model')).toBeUndefined();
    expect(switchNeedsAsk(kept, { model: 'ponyRealism.safetensors' }, 'make them anime')).toBeUndefined();
    expect(switchNeedsAsk(undefined, { model: 'x' }, 'hi')).toBeUndefined();
  });
});

describe('count the pictures a site has (R29)', () => {
  it('reads a total from the request', () => {
    expect(pictureTotal('make it six pictures')).toBe(6);
    expect(pictureTotal('Make it 6 pictures and use Blastoise colours')).toBe(6);
    expect(pictureTotal('I want 6 pictures in total')).toBe(6);
    expect(pictureTotal('6 instead of 5')).toBe(6);
    expect(pictureTotal('make 6 more pictures')).toBeUndefined();
    expect(pictureTotal('make 6 new pictures')).toBeUndefined();
    expect(pictureTotal('use Blastoise colours')).toBeUndefined();
  });
  it('makes only the missing ones, none when there are enough, all when new ones are asked for', () => {
    expect(picturesStillNeeded('make it six pictures', 5)).toBe(1);
    expect(picturesStillNeeded('make it six pictures', 6)).toBe(0);
    expect(picturesStillNeeded('make it six pictures', undefined)).toBeUndefined();
    expect(picturesStillNeeded('make it six pictures, all new pictures', 5)).toBeUndefined();
    expect(picturesStillNeeded('use Blastoise colours', 5)).toBeUndefined();
  });
});
