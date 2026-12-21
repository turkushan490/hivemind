// R139: the Nidoking chat of 2026-12-21: 49 pictures, none good, because the references were of "Oké" and "Continue".
import { describe, expect, it } from 'vitest';
import { promptOnlyAsk, remakePrompt } from '../src/agent/chatAgent.js';
import { comfyError } from '../src/agent/chatImages.js';
import { usableLoraName } from '../src/agent/loraDownload.js';
import { chatSubjects } from '../src/agent/subjects.js';

const ASK = "Oké I want you to make 4 images of nidoking do a online search for  nidoking lora aura If We don't have One already and need to be cloarpainting and resolution is to be 512x512";

describe('R139 — who is in the picture', () => {
  it('"Oké" and "Continue" are never the character', () => {
    expect(chatSubjects(ASK, [], [], 'Nidoking pokemon, standing')).not.toContain('Oké');
    expect(chatSubjects('▶ Continue', [ASK], [], 'Nidoking in a still life')).toEqual([]);
    expect(chatSubjects('Keep going', [ASK], [], 'Nidoking')).toEqual([]);
  });
  it('any other word that only starts the sentence must be in the prompt too', () => {
    expect(chatSubjects('Kijk ik wil nidoking', [], [], 'Nidoking, standing')).toEqual([]);
    expect(chatSubjects('Snorlax eating a cake', [], [], 'Snorlax, eating, cake')).toEqual(['Snorlax']);
    expect(chatSubjects('Snorlax eating a cake', [], [], 'big round bear, cake')).toEqual(['Snorlax']);
  });
});

describe('R139 — the rest of what went wrong', () => {
  it('the ComfyUI error is the real one, never the negative prompt', () => {
    const m = [['execution_start', {}], ['execution_error', { exception_message: 'Fault failed: 2\n', exception_type: 'RuntimeError', node_type: 'KSampler', current_inputs: { text: ['nude, naked, sexual'] } }]];
    expect(comfyError(m)).toMatch(/^Fault failed: 2 \(in KSampler\) — a graphics card problem/);
    expect(comfyError(m)).not.toMatch(/nude/);
    expect(comfyError(undefined)).toMatch(/no reason/);
  });
  it('a LoRA in a folder this chat may not use is not "installed"', () => {
    const listed = ['char/good/nidoking.safetensors', 'HiveMind/Moebius.safetensors'];
    const normal = (n: string) => n.startsWith('HiveMind/');
    expect(usableLoraName('HiveMind/nidoking.safetensors', listed, normal)).toBeUndefined();
    expect(usableLoraName('HiveMind/nidoking.safetensors', listed, () => true)).toBe('char/good/nidoking.safetensors');
    expect(usableLoraName('HiveMind/Moebius.safetensors', listed, normal)).toBe('HiveMind/Moebius.safetensors');
  });
  it('a remake keeps the character and the scene', () => {
    expect(remakePrompt('Nidoking on a beach, solo', 'claws, black eyes, solo')).toBe('Nidoking on a beach, solo, claws, black eyes');
    expect(remakePrompt('Nidoking on a beach', 'Nidoking at night')).toBe('Nidoking at night');
  });
  it('"send me the prompt you made" is text, no pictures', () => {
    expect(promptOnlyAsk("Can you send me the prompt that you made and also like there's more than one LoRa probably from Nidoking maybe another one too but send me first of all the prompt you made let me check real fast")).toBe(true);
    expect(promptOnlyAsk('send me 4 pictures of Snorlax')).toBe(false);
  });
});
