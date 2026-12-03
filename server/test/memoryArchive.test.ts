import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Deleted memory notes land in archive/deleted; listArchive shows them with their original path, and restoreDeleted
// brings one back out. The service stores files under config.dataDir, so DATA_DIR must be set before it is imported.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hm-archive-'));

let mem: typeof import('../src/services/memoryFiles.js');

beforeAll(async () => {
  mem = await import('../src/services/memoryFiles.js');
});
afterAll(() => {});

const U = 'owner1';

describe('memory archive (list + restore deleted)', () => {
  it('lists a deleted note with its original path and restores it', () => {
    mem.write(U, 'topics/food/potatoes.md', '# Potatoes\nMashed is best.');
    expect(mem.listArchive(U)).toEqual([]);

    mem.remove(U, 'topics/food/potatoes.md');
    // Gone from the readable tree, present in the archive with the original path recovered.
    expect(mem.tree(U).some((f) => f.path === 'topics/food/potatoes.md')).toBe(false);
    const archived = mem.listArchive(U);
    expect(archived).toHaveLength(1);
    expect(archived[0].originalPath).toBe('topics/food/potatoes.md');
    expect(archived[0].archivePath.startsWith('archive/deleted/')).toBe(true);
    expect(archived[0].deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const restored = mem.restoreDeleted(U, archived[0].archivePath);
    expect(restored.path).toBe('topics/food/potatoes.md');
    expect(mem.read(U, ['topics/food/potatoes.md'])[0].content).toContain('Mashed is best');
    // It left the archive, and the restored note has a version history.
    expect(mem.listArchive(U)).toEqual([]);
    expect(mem.tree(U).some((f) => f.path === 'topics/food/potatoes.md')).toBe(true);
  });

  it('refuses to overwrite an existing note, and restores to a new path instead', () => {
    mem.write(U, 'notes/a.md', 'first');
    mem.remove(U, 'notes/a.md');
    mem.write(U, 'notes/a.md', 'a newer note at the same path');
    const archived = mem.listArchive(U).find((f) => f.originalPath === 'notes/a.md')!;
    expect(archived).toBeTruthy();

    // Default target (notes/a.md) is taken now → 409.
    expect(() => mem.restoreDeleted(U, archived.archivePath)).toThrow(/already exists/);
    // A fresh path works and leaves the current note untouched.
    const restored = mem.restoreDeleted(U, archived.archivePath, 'notes/a-old.md');
    expect(restored.path).toBe('notes/a-old.md');
    expect(mem.read(U, ['notes/a.md'])[0].content).toBe('a newer note at the same path');
    expect(mem.read(U, ['notes/a-old.md'])[0].content).toBe('first');
  });

  it('rejects a path that is not an archived file', () => {
    expect(() => mem.restoreDeleted(U, 'topics/food/potatoes.md')).toThrow(/not an archived file/);
    expect(() => mem.restoreDeleted(U, 'archive/deleted/nope.md')).toThrow(/No such archived file/);
  });
});
