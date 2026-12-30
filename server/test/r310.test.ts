// R310: the owner's own model servers start with HiveMind and start again when they stop.
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startOwnEngines } from '../src/services/ownEngines.js';

it.skipIf(process.platform === 'win32')('runs only .sh files, and again after they stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-own-'));
  writeFileSync(join(dir, 'a.sh'), 'echo up >> count.txt\n');
  writeFileSync(join(dir, 'b.txt'), 'exit 1');
  expect(startOwnEngines(dir, 50)).toEqual(['a.sh']);
  const n = () => (existsSync(join(dir, 'count.txt')) ? readFileSync(join(dir, 'count.txt'), 'utf8').split('up').length - 1 : 0);
  await vi.waitFor(() => expect(n()).toBeGreaterThan(1), 5000);
  rmSync(join(dir, 'a.sh'));
});
it('no folder: nothing starts', () => expect(startOwnEngines(join(tmpdir(), 'hm-none-here'))).toEqual([]));
