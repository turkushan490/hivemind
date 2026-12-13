import { describe, expect, it, vi } from 'vitest';
import { isSkillFile, saveFileAsSkill } from './skillSave';

describe('R89 save to HiveMind skills', () => {
  it('knows skill-like files', () => {
    expect(isSkillFile('SKILL.md')).toBe(true);
    expect(isSkillFile('haiku.skill.md')).toBe(true);
    expect(isSkillFile('my-skill.zip')).toBe(true);
    expect(isSkillFile('pack.skill')).toBe(true);
    expect(isSkillFile('notes.md')).toBe(false);
    expect(isSkillFile('picture.png')).toBe(false);
  });

  it('imports a SKILL.md as text, hidden in an unlocked chat', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) =>
      url.startsWith('/api/files/raw') ? new Response('---\nname: x\n---\nhi') : new Response(JSON.stringify({ skill: { name: 'x' }, _url: url, _body: init?.body }), { status: 200 }),
    );
    expect(await saveFileAsSkill('chats/c1/SKILL.md', 'SKILL.md', true, f as unknown as typeof fetch)).toBe('x');
    const [url, init] = f.mock.calls[1];
    expect(url).toBe('/api/skills/import?name=SKILL.md&hidden=1');
    expect(JSON.parse(String(init!.body))).toEqual({ text: '---\nname: x\n---\nhi', name: 'SKILL' });
  });

  it('sends a zip as raw bytes and shows the server error', async () => {
    const f = vi.fn(async (url: string) => (url.startsWith('/api/files/raw') ? new Response(new Uint8Array([80, 75])) : new Response(JSON.stringify({ error: 'No SKILL.md found' }), { status: 400 })));
    await expect(saveFileAsSkill('chats/c1/a.zip', 'a.zip', false, f as unknown as typeof fetch)).rejects.toThrow('No SKILL.md found');
    expect((f.mock.calls[1] as unknown as [string, RequestInit])[1].headers).toEqual({ 'content-type': 'application/zip' });
  });
});
