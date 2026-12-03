# HiveMind — agent guide

Self-hosted, multi-AI workflow app. Monorepo (npm workspaces):
- `packages/shared` — shared TypeScript types.
- `server` — Fastify API + worker. Uses `node:sqlite` (`DatabaseSync`). Keep deps pure-JS where possible.
- `web` — React + Vite + Tailwind.

## Build / verify (run before every push)
```
npm run typecheck            # server + web (tsc -p .)
npm test -w server           # vitest
```
On Windows, two test wrinkles are expected and NOT failures:
- `fastWhisper` fallback case is skipped (its stand-in binary is a `#!/bin/sh` script Windows can't spawn).
- A few tests share `./server/data/hivemind.db`; run in parallel on a *fresh* DB they can race (`database is locked` / `duplicate column`). Run `npx vitest run --no-file-parallelism` for a clean local pass. Linux CI (parallel) is the real signal and is green.

## Critical workflow rules
- **Multiple sessions edit the SAME working tree in parallel.** Always make your own `git worktree` + branch off `origin/main` for any change. NEVER `git add -A` or `git commit -a` in the shared tree — you will sweep up other sessions' uncommitted work.
- **No Claude/agent co-author trailers** on commits.
- `push to main` → builds the `:latest` Docker image. Tag `v*` → GitHub Release + Docker semver + Windows exe.
- Verify typecheck + server tests green before pushing.
- DB migrations: append to the `MIGRATIONS` array in `server/src/db/index.ts` (never reorder; `PRAGMA user_version` tracks applied count).

## /v1 (OpenAI-compatible) API
`POST /v1/chat/completions`, `GET /v1/models` on port 4820, bearer token. Models are either saved canvases/workflows (by name, `auto` = router) or single models as `<provider>/<model>` (for coding agents). Supports `think`/`reasoning_effort` (`none`/`minimal` = answer straight away).
