# Failures

Mishaps that forced rework, with the rule each one produced. Newest at the bottom.

### F-001 · 2026-12-15 · npm install ran in the home folder's package.json
- **What happened**: Writing the project `package.json` was blocked by a hook, and I then ran `npm install …` in `esim-hub` anyway. With no `package.json` there, npm walked up to `C:\Users\ONG\package.json`:
  - it added `@prisma/client`, `fastify` and `zod` to that file;
  - it created `C:\Users\ONG\package-lock.json`;
  - it installed into `C:\Users\ONG\node_modules`.
- **Root cause**: wrong assumption. I thought npm installs into the current folder. It actually uses the nearest ancestor that has a `package.json`, and I didn't check that the manifest existed before installing.
- **Fix**:
  - removed the three added dependencies from the home `package.json`, so it is back to its original dependencies;
  - moved the stray lockfile to the session scratchpad (`home-package-lock.json.bak`);
  - created the project `package.json` and installed again inside `esim-hub`.

  `C:\Users\ONG\node_modules` is still altered: packages were added, and npm may have pruned others. Reported to the user.
- **Rule destination**: global `~/.claude/CLAUDE.md`, merged into the "High-risk operations" bullet on dependency manifests (the ledger is at its 30-rule limit). Automating it as a guard-hook check (refuse `npm install` when the cwd has no `package.json`) is proposed to the user.
- **Recurrences**: none.

### F-002 · 2026-12-15 · Price-sync tasks timed by the DB clock, compared with the app clock
- **What happened**: `PriceSyncTask.nextAttemptAt` came from the schema's `@default(now())` (wall clock, December 2026). `runPriceSync` selects tasks due at `deps.now()`, which is the fixed test clock (March 2026). So no task was ever due in tests: `{pushed: 0}` where 1 was expected. The same new tests also showed that two stacked price edits were pushed twice: coalescing only closed tasks with `id ≤` the leased task.
- **Root cause**: not verified. The sync service had no test until now, and I mixed two clocks without noticing, because `EsimUnit` inserts already set `nextAttemptAt: deps.now()` while `PriceSyncTask` inserts relied on the default.
- **Fix** (`src/services/pricing.ts`):
  - both task inserts set `nextAttemptAt: deps.now()`;
  - a run snapshots every pending task of the variation before reading the price, and marks the whole snapshot done or backed off.

  Tests `an override is checked … pushed to the marketplace once` and `a failed push backs off …` pass. Removing the coalescing fix makes the first fail.
- **Rule destination**: project ledger, "Scheduler timestamps from the app clock".
- **Recurrences**: none.
