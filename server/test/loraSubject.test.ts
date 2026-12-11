import { describe, expect, it } from 'vitest';
import { matchLoras, type LoraEntry } from '../src/agent/picturePlan.js';

const lora = (name: string, triggers: string[] = []): LoraEntry => ({ name, family: 'illustrious', triggers });
const LORAS = [
  lora('hairier_male_body.safetensors', ['hairy body']),
  lora('Smooth_Booster_v3.safetensors', ['smooth lighting']),
  lora('cinematic_lighting_XL.safetensors'),
  lora('minimax_h3_comfy_style_1.safetensors'),
  lora('minimax_h3_comfy_detail.safetensors'),
  lora('Gengar_Pokemon-000006.safetensors', ['gengar']),
];

describe('LoRAs only for the subject of the request (fix list 35)', () => {
  it('generic look words (body, smooth, lighting, comfy) never pick a LoRA', () => {
    expect(matchLoras('a strong man with a muscular body, smooth lighting, made in comfy', LORAS)).toEqual([]);
    expect(matchLoras('what is Comfy, list the models and everything we made with it', LORAS)).toEqual([]);
  });
  it('the subject still picks its LoRA', () => {
    const m = matchLoras('Gengar sitting on a roof at night, cinematic lighting', LORAS);
    expect(m.map((x) => x.lora.name)).toEqual(['Gengar_Pokemon-000006.safetensors']);
  });
});
