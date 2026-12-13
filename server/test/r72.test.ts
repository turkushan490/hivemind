// R72: small asks are not coding because of old file tools; a later "check picture N" finds the saved references.
import { describe, expect, it } from 'vitest';
import { codingFromHistory, savedReferences, smallAsk } from '../src/agent/chatAgent.js';

const turn = (...tools: string[]) => ({ role: 'assistant', events: tools.map((name) => ({ type: 'tool', name, status: 'done' })) });
const user = { role: 'user' };

describe('R72 small asks', () => {
  it('show, list, check, yes/no and short questions are small asks', () => {
    for (const t of ['check picture 26', 'show me the pictures', 'yes', 'nee', 'which one is best?', 'list the pictures', 'toon foto 3', 'hoeveel foto’s zijn er'])
      expect(smallAsk(t), t).toBe(true);
  });
  it('build, fix or code words are never small asks', () => {
    for (const t of ['fix the site', 'can you rebuild the game?', 'show me the html', 'make the website darker'])
      expect(smallAsk(t), t).toBe(false);
  });
});

describe('R72 coding from history', () => {
  it('an old Link-to-project or picture copy does not make later turns coding', () => {
    const h = [user, turn('Linking to project Gengar'), user, turn('copy_chat_picture'), user, turn('Checking picture 3')];
    expect(codingFromHistory(h, 'make 2 more of him sitting')).toBe(false);
  });
  it('a file tool long ago does not count — only the LAST assistant turn', () => {
    const h = [user, turn('write_file'), user, turn('Making 4 pictures of Snorlax')];
    expect(codingFromHistory(h, 'make it bigger')).toBe(false);
  });
  it('the last turn wrote code and this message continues it: coding', () => {
    expect(codingFromHistory([user, turn('write_file', 'test_site')], 'now make the header blue and add a footer')).toBe(true);
  });
  it('the last turn wrote code but this is a small ask: not coding', () => {
    expect(codingFromHistory([user, turn('write_file')], 'check picture 26')).toBe(false);
    expect(codingFromHistory([user, turn('write_code')], 'did it work?')).toBe(false);
  });
});

describe('R72 saved references', () => {
  const note = (subject: string, n = 10) => ({ role: 'assistant', events: [{ type: 'watch', note: `${n} reference pictures of ${subject} saved in the chat — reading them in one batch (tags + caption)…` }] });
  const files = (k: number, n = 3) => Array.from({ length: n }, (_, i) => `chats/c1/reference-${i + 1}${k > 1 ? ` (${k})` : ''}.png`);

  it('one subject searched: its files', () => {
    const got = savedReferences([user, note('Snorlax pokemon')], files(1), 'check picture 26');
    expect(got).toEqual({ subject: 'Snorlax pokemon', paths: files(1) });
  });
  it('two subjects: the one the check names, with its own suffix', () => {
    const h = [user, note('Snorlax pokemon'), user, note('Gengar pokemon')];
    const all = [...files(1), ...files(2)];
    expect(savedReferences(h, all, 'snorlax sitting in a field')?.paths).toEqual(files(1));
    expect(savedReferences(h, all, 'gengar, smile')?.paths).toEqual(files(2));
  });
  it('two subjects and the check names neither: no references (never the wrong subject)', () => {
    const h = [user, note('Snorlax pokemon'), user, note('Gengar pokemon')];
    expect(savedReferences(h, [...files(1), ...files(2)], 'a cat')).toBeUndefined();
  });
  it('the same subject searched twice: the newest files', () => {
    const h = [user, note('Snorlax'), user, note('Snorlax')];
    expect(savedReferences(h, [...files(1), ...files(2)], 'snorlax')?.paths).toEqual(files(2));
  });
  it('no files or no search in the chat: none', () => {
    expect(savedReferences([user, note('Snorlax')], [], 'snorlax')).toBeUndefined();
    expect(savedReferences([user, turn('write_file')], files(1), 'snorlax')).toBeUndefined();
  });
});
