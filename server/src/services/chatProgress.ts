// What a chat turn already did for one user message (ultra helper notes, tools that ran), kept on disk so a retry after
// a stop, a crash or a HiveMind restart goes on where it was instead of starting over. Removed when the turn finishes.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import type { ProgressStore, TurnProgress } from '../agent/chatAgent.js';

const WEEK = 7 * 24 * 3600 * 1000;

export function fileProgressStore(dir = join(config.dataDir, 'chat-progress')): ProgressStore {
  const file = (key: string) => join(dir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  return {
    load(key) {
      try {
        return JSON.parse(readFileSync(file(key), 'utf8')) as TurnProgress;
      } catch {
        return undefined;
      }
    },
    save(key, p) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file(key), JSON.stringify(p));
      // Answers that were never retried: their progress goes after a week.
      for (const f of readdirSync(dir)) {
        const path = join(dir, f);
        if (Date.now() - statSync(path).mtimeMs > WEEK) rmSync(path, { force: true });
      }
    },
    clear(key) {
      rmSync(file(key), { force: true });
    },
  };
}
