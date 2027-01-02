import { describe, expect, it } from 'vitest';
import { typeOf, fromOf, sortFiles, filterFiles, countBy } from './fileFilter';

describe('typeOf', () => {
  it('handles uppercase extension', () => {
    expect(typeOf('image.PNG')).toBe('picture');
  });
  it('handles unknown extension', () => {
    expect(typeOf('file.xyz')).toBe('other');
  });
  it('handles file without extension', () => {
    expect(typeOf('README')).toBe('other');
  });
});

describe('fromOf', () => {
  it('identifies chats', () => expect(fromOf('chats/x/a.png')).toBe('chat'));
  it('identifies workflows', () => expect(fromOf('outputs/a.md')).toBe('workflow'));
  it('identifies programs', () => expect(fromOf('outside-jobs/1/p.png')).toBe('program'));
  it('identifies comfyui', () => expect(fromOf('comfyui/2027-01-02/Claude Code/a.png')).toBe('comfyui'));
  it('identifies own for single part', () => expect(fromOf('a.png')).toBe('own'));
  it('identifies own for other root', () => expect(fromOf('mine/a.png')).toBe('own'));
});

describe('sortFiles', () => {
  const files = [
    { path: 'file10.txt', size: 100, modified: '2023-01-01' },
    { path: 'file2.txt', size: 200, modified: '2023-01-02' },
  ];
  it('sorts by name correctly (file2 before file10)', () => {
    const res = sortFiles(files, 'name');
    expect(res[0].path).toBe('file2.txt');
    expect(res[1].path).toBe('file10.txt');
  });
  it('does not mutate input', () => {
    const res = sortFiles(files, 'name');
    expect(files[0].path).toBe('file10.txt');
  });
  it('sorts by new', () => {
    const res = sortFiles(files, 'new');
    expect(res[0].path).toBe('file2.txt');
  });
  it('sorts by old', () => {
    const res = sortFiles(files, 'old');
    expect(res[0].path).toBe('file10.txt');
  });
  it('sorts by big', () => {
    const res = sortFiles(files, 'big');
    expect(res[0].path).toBe('file2.txt');
  });
  it('sorts by small', () => {
    const res = sortFiles(files, 'small');
    expect(res[0].path).toBe('file10.txt');
  });
  it('sorts by type', () => {
    const res = sortFiles(files, 'type');
    expect(res[0].path).toBe('file2.txt'); // same type, then by date desc
  });
});

describe('filterFiles', () => {
  const files = [
    { path: 'chat/a.png', size: 10, modified: '2023-01-01' },
    { path: 'chat/b.md', size: 20, modified: '2023-01-02' },
    { path: 'outputs/c.png', size: 30, modified: '2023-01-03' },
  ];
  it('filters by two words in q', () => {
    expect(filterFiles(files, { q: 'chat a.png' })).toHaveLength(1);
  });
  it('filters with spaces around q', () => {
    expect(filterFiles(files, { q: '  chat  ' })).toHaveLength(2);
  });
  it('filters by type and from together', () => {
    expect(filterFiles(files, { type: 'picture', from: 'chat' })).toHaveLength(1);
  });
});

describe('countBy', () => {
  const files = [
    { path: 'chat/a.png', size: 10, modified: '2023-01-01' },
    { path: 'chat/b.md', size: 20, modified: '2023-01-02' },
    { path: 'outputs/c.png', size: 30, modified: '2023-01-03' },
  ];
  it('counts by from', () => {
    const map = countBy(files, (p) => fromOf(p));
    expect(map.get('chat')).toBe(2);
    expect(map.get('workflow')).toBe(1);
  });
});
