import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.js';

/** Another process holds the database locked for `ms` (a backup, a `docker exec` query, the old server closing). */
function holdLock(file: string, ms: number): Promise<void> {
  const code = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA journal_mode=DELETE');d.exec('BEGIN EXCLUSIVE');console.log('locked');setTimeout(()=>{d.exec('COMMIT');d.close()},${ms});`;
  const p = spawn(process.execPath, ['-e', code, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    p.stdout.on('data', (b: Buffer) => /locked/.test(String(b)) && resolve());
    p.on('error', reject);
  });
}

describe('opening the database', () => {
  it('waits for a lock held by another process instead of crashing at start ("database is locked")', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hm-db-'));
    const file = join(dir, 'x.db');
    try {
      await holdLock(file, 600);
      const t0 = Date.now();
      const d = openDb(file, 10_000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
      expect((d.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
      d.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
