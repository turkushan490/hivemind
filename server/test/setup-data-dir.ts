// Every test worker gets its own data folder, so test files that open the database on import never share one
// ("database is locked" when many workers run at once). A test that sets DATA_DIR itself still wins.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.DATA_DIR) process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hm-test-'));
