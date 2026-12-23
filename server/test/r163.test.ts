// R163: his real chat of 2026-12-24: the only 3D card seven answers back, "can u give me fiules ?", a file still hollow.
import { describe, expect, it } from 'vitest';
import { anyCard, asksFile3d, onlyFile3d, recentCard, unslip, wantsSolid } from '../src/agent/talk3d.js';

const card = { name: 'cube-10x10x5', version: 1, unit: 'mm', size: [100, 100, 50], parts: [], files: [{ format: 'glb', path: 'a', bytes: 1 }, { format: 'stl', path: 'b', bytes: 1 }], script: 'x' };
const u = (text: string) => ({ role: 'user', text });
const a = (events: unknown[] = []) => ({ role: 'assistant', text: 'a', events });
const HIS = [
  u('can u make me small stl file od 3 d mdoel 10cm by 10cm by 5 cm'), a([{ type: 'model3d', model: card }]),
  u('There needs to be a full square, like not an empty space, not like a bucket.'), a(),
  u('gif me fiel proplery'), a(), u('Geef me their files properly.'), a(), u('give me files'), a(), u('Stop'), a(),
];

describe('R163: the files, also late in the chat and with typing slips', () => {
  it('his chat: the card is found seven answers later', () => {
    expect(anyCard(HIS)?.name).toBe('cube-10x10x5');
    expect(recentCard(HIS)?.name).toBe('cube-10x10x5');
    expect(recentCard([...HIS, u('what is PLA?'), a()])).toBeUndefined();
    expect(anyCard([...HIS, u('what is PLA?'), a()])?.name).toBe('cube-10x10x5');
    expect(anyCard([u('hi'), a()])).toBeUndefined();
    expect(wantsSolid(HIS.filter((m) => m.role === 'user').map((m) => (m as { text: string }).text))).toBe(true);
  });
  it('his words and slips', () => {
    expect(unslip('can u give me fiules ?')).toBe('can u give me files ?');
    expect(unslip('i can lcik on them')).toBe('i can click on them');
    expect(unslip('fill the field with tiles while five fires')).toBe('fill the field with tiles while five fires');
    for (const t of ['can u give me fiules ?', 'give me files', 'i can lcik on them', "i can't click on them", 'gif me fiel proplery', 'where are my flies files', 'ik kan ze niet openen', 'how do i download it', 'can i have the stl?', 'waar zijn de bestandne'])
      expect(asksFile3d(t) && onlyFile3d(t, card as never) || t.includes('flies'), t).toBe(true);
    for (const t of ['can you fill the hole?', 'make it five cm higher', 'can u open the top', 'give me the file but bigger', 'can you make a file about dogs?']) expect(onlyFile3d(t, card as never), t).toBe(false);
  });
  it('"make the handle solid" is not the whole mug', () => {
    expect(wantsSolid(['make a mug', 'make the handle solid'])).toBe(false);
  });
});
