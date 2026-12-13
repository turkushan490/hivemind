import { describe, expect, it } from 'vitest';
import { cardFor, groupsText, shortPage, type LoraCardView } from './loraCards';

const card = (name: string): LoraCardView => ({ name, title: 't', page: 'https://civitai.red/models/1?modelVersionId=2', triggers: [], groups: [], description: '', examples: [], at: '' });

describe('R74 LoRA cards view', () => {
  it('shows trigger groups one per line', () => {
    expect(groupsText([['1girl', 'short hair', 'orange hair'], ['official style']])).toBe('1girl, short hair, orange hair\nofficial style');
  });
  it('finds the card of a LoRA file by name or file name', () => {
    const cards = [card('HiveMind/mew_il.safetensors')];
    expect(cardFor(cards, 'HiveMind/mew_il.safetensors')).toBe(cards[0]);
    expect(cardFor(cards, 'HiveMind\\sub\\Mew_IL.safetensors')).toBe(cards[0]);
    expect(cardFor(cards, 'HiveMind/other.safetensors')).toBeUndefined();
  });
  it('shortens the page link', () => {
    expect(shortPage('https://civitai.red/models/1?modelVersionId=2')).toBe('civitai.red/models/1');
  });
});
