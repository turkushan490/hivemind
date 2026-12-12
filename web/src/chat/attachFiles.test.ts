// R59: any file from the PC in a chat (drop, paste, + button, "+ File").
import { CHAT_FILE_MAX, CHAT_FILES_PER_MESSAGE, fileSizeLabel } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { fileGlyph, isPicture, sortFiles } from './attachFiles';

const f = (name: string, type = '', size = 100) => ({ name, type, size });

describe('R59 attach files', () => {
  it('pictures stay pictures; everything else becomes a file', () => {
    const r = sortFiles([f('a.png', 'image/png'), f('about-turkushan.md', 'text/markdown'), f('b.zip', 'application/zip'), f('c.JPG')]);
    expect(r.pictures.map((x) => x.name)).toEqual(['a.png', 'c.JPG']);
    expect(r.files.map((x) => x.name)).toEqual(['about-turkushan.md', 'b.zip']);
    expect(r.problem).toBeUndefined();
    // An SVG or HEIC is not a picture the models read: it goes as a file.
    expect(isPicture(f('x.svg', 'image/svg+xml'))).toBe(false);
  });

  it('a file too big gets a clear size message instead of failing silently', () => {
    const r = sortFiles([f('big.mp4', 'video/mp4', CHAT_FILE_MAX + 1), f('ok.txt', 'text/plain')]);
    expect(r.files.map((x) => x.name)).toEqual(['ok.txt']);
    expect(r.problem).toContain('"big.mp4"');
    expect(r.problem).toContain(`at most ${fileSizeLabel(CHAT_FILE_MAX)}`);
  });

  it('caps the files per message, counting the ones already waiting', () => {
    const many = Array.from({ length: 4 }, (_, i) => f(`n${i}.txt`, 'text/plain'));
    const r = sortFiles(many, CHAT_FILES_PER_MESSAGE - 2);
    expect(r.files).toHaveLength(2);
    expect(r.problem).toMatch(/2 left out/);
  });

  it('labels sizes and kinds', () => {
    expect(fileSizeLabel(512)).toBe('512 B');
    expect(fileSizeLabel(2048)).toBe('2.0 KB');
    expect(fileSizeLabel(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(fileGlyph('a.md')).toBe('📄');
    expect(fileGlyph('a.pdf')).toBe('📕');
    expect(fileGlyph('a.zip')).toBe('📦');
    expect(fileGlyph('a.bin')).toBe('📎');
  });
});
