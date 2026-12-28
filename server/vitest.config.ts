import { defineConfig } from 'vitest/config';

// The Tower builds while Plex or a model works: 5 s was too short for good tests there.
export default defineConfig({ test: { setupFiles: ['./test/setup-data-dir.ts'], testTimeout: 30_000, hookTimeout: 30_000 } });
