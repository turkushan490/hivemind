import { describe, expect, it } from 'vitest';
import { cardHidden, listCards, saveCard } from '../src/agent/loraCardStore.js';
import { lockedLoraVisible } from '../src/agent/loraDownload.js';
import { forLock } from '../src/agent/picturePlan.js';
import { testApp } from './helpers.js';

const card = (name: string) => ({ name, title: name, modelId: 1, versionId: 1, page: '', baseModel: 'Illustrious', triggers: [], groups: [], examples: [] }) as never;

describe('R101: LoRAs and picture models behind the lock', () => {
  it('shows only the preferred model and HiveMind’s own LoRAs while locked', () => {
    const m = { checkpoints: ['waiIllustriousSDXL_v150.safetensors', 'pony/other.safetensors'], unets: ['flux2.safetensors'], loras: ['HiveMind/pikachu.safetensors', 'HiveMind/Hidden/x.safetensors', 'style/lindongstyle_v2.safetensors'] };
    expect(forLock(m, { unlocked: false, preferred: 'waiIllustriousSDXL_v150' })).toEqual({ checkpoints: ['waiIllustriousSDXL_v150.safetensors'], unets: [], loras: ['HiveMind/pikachu.safetensors'] });
    expect(forLock(m, { unlocked: true })).toBe(m);
    expect(lockedLoraVisible('HiveMind\\a.safetensors')).toBe(true);
    expect(lockedLoraVisible('HiveMind/Hidden/a.safetensors')).toBe(false);
  });

  it('keeps cards from hidden chats and other ComfyUI LoRAs out of the locked list', async () => {
    const { app } = await testApp('lora-lock', [['l1', 'admin']]);
    saveCard('l1', card('HiveMind/pikachu.safetensors'));
    saveCard('l1', card('HiveMind/jarvis.safetensors'), true);
    saveCard('l1', card('style/lindongstyle_v2.safetensors'));
    expect(listCards('l1', false).map((c) => c.name)).toEqual(['HiveMind/pikachu.safetensors']);
    expect(listCards('l1', true)).toHaveLength(3);
    // Once hidden it stays hidden, also when read again for a normal chat.
    saveCard('l1', card('HiveMind/jarvis.safetensors'));
    expect(cardHidden('l1', 'HiveMind/jarvis.safetensors')).toBe(true);
    await app.close();
  });
});
