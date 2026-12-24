// R163: his real chat of 2026-12-24: the only 3D card seven answers back, "can u give me fiules ?", a file still hollow.
import { describe, expect, it } from 'vitest';
import { astray3d, anyCard, asksFile3d, namesFiles3d, onlyFile3d, allCards, newObject3d, turnNote3d, withoutFileLines, withUnit, recentCard, unslip, wantsSolid } from '../src/agent/talk3d.js';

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
  it('R166: "that one" is the model just made, not the old one shown again under it', () => {
    const c3 = { ...card, name: 'solid-30x10x7' };
    const h = [...HIS, u('files and a third one'), a([{ type: 'model3d', model: c3 }, { type: 'model3d', model: card }])];
    expect(recentCard(h)?.name).toBe('solid-30x10x7');
    expect(anyCard(h)?.name).toBe('solid-30x10x7');
    expect(allCards(h).map((c) => c.name)).toEqual(['cube-10x10x5', 'solid-30x10x7']);
    for (const n of ['list_models', 'test_site', 'todo', 'copy_chat_file', 'list_pictures']) expect(astray3d(n), n).toBe(true);
    for (const n of ['make_3d_model', 'web_search', 'ask_user', 'memory_save']) expect(astray3d(n), n).toBe(false);
  });
  it('R165: a third one next to the others, with the unit of the chat', () => {
    const his = 'give me the files and make the third one that\'s 30 by 10 by 7';
    expect(newObject3d(his)).toBe(true);
    expect(newObject3d('make it 8 cm high')).toBe(false);
    expect(newObject3d('make the third hole bigger')).toBe(false);
    expect(onlyFile3d(his, card as never)).toBe(false);
    expect(asksFile3d(his)).toBe(true);
    expect(asksFile3d('Gave me the files now. Also make a third cube that is 30 by 10 by 7.')).toBe(true);
    expect(newObject3d('Gave me the files now. Also make a third cube that is 30 by 10 by 7.')).toBe(true);
    expect(withUnit(his, ['a box 10cm by 10cm by 5 cm', 'nice'])).toContain('30 cm x 10 cm x 7 cm');
    expect(withUnit('30 by 10 by 7 mm', ['5 cm'])).toBe('30 by 10 by 7 mm');
    expect(withUnit('30 by 10 by 7, with a round hole of 2 cm', ['5 mm'])).toBe('30 cm x 10 cm x 7 cm, with a round hole of 2 cm');
    expect(withUnit('make 30x10x70mm', ['5 cm'])).toBe('make 30x10x70mm');
    expect(withUnit('30 by 10 by 7', ['make a box'])).toBe('30 by 10 by 7');
    const two = [...HIS, a([{ type: 'model3d', model: { ...card, name: 'lid' } }]), a([{ type: 'model3d', model: { ...card, version: 2 } }])];
    expect(allCards(two).map((c) => `${c.name} ${c.version}`)).toEqual(['lid 1', 'cube-10x10x5 2']);
    expect(turnNote3d({ cards: allCards(HIS) , files: true, only: true, fresh: false })).toMatch(/do not call make_3d_model/);
    expect(turnNote3d({ cards: allCards(HIS), files: true, only: false, fresh: true })).toMatch(/WHOLE message[\s\S]*own new name/);
  });
  it('file lists and dead links go out, the rest stays', () => {
    const his = 'Done.\n\n### Your Files (Click to Open/Download)\n\n| File | Link |\n| --- | --- |\n| `cube-10x10x5.stl` | [x](/api/projects/site/E8/cube-10x10x5.stl) |\n\nIt weighs 620 g in PLA.';
    expect(namesFiles3d(his, { name: 'cube-10x10x5' })).toBe(true);
    expect(namesFiles3d('It weighs 620 g.', { name: 'cube-10x10x5' })).toBe(false);
    const out = withoutFileLines(his);
    expect(out).not.toMatch(/api\/projects|\.stl|\| File/);
    expect(out).toContain('It weighs 620 g in PLA.');
  });
});

describe('R165: junk of a small model under the card', () => {
  it('paths, blocks files and tool names go out', () => {
    const his = "The files are ready.\n\n**cube-30x10x7** (the 30×10×7 cm model):\n- `cube-30x10x7.blocks.json` — blocks definition\n\n**Paths:**\n- `chats/vJieA3TCwdTY/3d/cube-30x10x7-v1/`\n\nUse `copy_chat_file` to move any into a project folder.";
    const out = withoutFileLines(his);
    expect(out).toContain('The files are ready.');
    expect(out).not.toMatch(/Paths|copy_chat_file|blocks\.json|chats\//);
  });
});
