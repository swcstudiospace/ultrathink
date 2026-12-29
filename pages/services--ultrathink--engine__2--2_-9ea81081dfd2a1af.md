<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"e010da5db4f6effffe9d0999515788cf84f92e690f613e1f2a3dea42770be5bb","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase lists sessions stored under a connector state directory, summarises them for callers, and periodically deletes stored entries past a retention window.

## Interface

`services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS` (`120`), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options?)`, and `newestPlannedSessionId(stateDir, logger?, caller?)`. Within the provided sources, `listSessions` and `newestPlannedSessionId` share the internal `walkVisible`/`collect` walk; no external call sites are shown.

`services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch(dir, max, logger)`, `sweepStateDir(options)`, and `createSweeper(options)`. `nextNamesBatch` is called by the internal job, journal, and session sweeps; `createSweeper` is intended to wrap a sweep function supplied in its options.

`services/ultrathink/engine/text.ts` exports `oneLine(value, max?)`, called by `goalLine` in `services/ultrathink/engine/sessions.ts`.

## Contracts

`oneLine` replaces control characters with spaces, collapses whitespace runs, trims, and, when `max` is exceeded, truncates to at most `max` UTF-16 units ending in `…`, backing off one unit before a trailing high surrogate.

`sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for non-finite or negative `retentionDays` or a non-integer `maxEntries <​ 1`. `retentionDays: 0` returns `disabled: true` with zero tallies before any directory access. Otherwise it computes `cutoff = now - retentionDays * 86_400_000` and `stuckCutoff` at four times that window, then sweeps jobs, journals, and sessions in that order.

All retention paths use `lstatSync`; symlinks and other non-file/non-directory entries are counted `skipped` and never followed. Names must parse as session ids (`<​id>.json`, `<​id>.xml`, or a journal directory named by id), directories are read in batches of `maxEntries` (default `5000`) via the module-level `scans` map in `nextNamesBatch`, which resumes across sweeps, resets on `dev`/`ino` change, returns `[]` on `ENOENT`, and returns `undefined` (counted as an error, logged) on other failures. Files over `1024 * 1024` bytes are not parsed; unparsable or wrongly-shaped records are `skipped`, not deleted.

Jobs are aged by a finite numeric `updatedAt`, else by file mtime, and kept when newer than `cutoff` or when `status === "running"`. Session records delete the sibling `.xml` spec before the `.json`; a failed spec delete counts an error and leaves the record. A spec whose record exists is not processed separately. Journals are aged by the newer of directory and `meta.json` mtimes; a present but non-file, oversized, or unparsable `meta.json` skips the journal. Journals whose status is absent or outside `{planned, invalid, skipped}` are kept until `stuckCutoff`; journals with no `meta.json` are removed by age alone. Before `rmSync(dir, {recursive: true, force: true})` a journal's `dev`/`ino` are re-checked against the earlier `lstat`. Individual read/delete failures increment `errors` and the walk continues.

`createSweeper` throws for a non-function `sweep` or a non-positive/non-finite `intervalMs`. `start()` is idempotent while running and returns an idempotent stop; `runNow()` returns `undefined` while a run is in progress or when the sweep or `onResult` throws, routing the error to `onError` and swallowing errors thrown by `onError` itself.

`listSessions` clamps `limit` to `1..20` (default `5`), examines at most `1000` candidates, collects at most `min(200, limit * 4)` visible summaries, reads at most `5000` names per directory, and returns `[]` on any outer failure. A session is listed only when a job file with a recognised status and finite `updatedAt`, or a journal `meta.json`, supplies its status; a plan record alone yields no summary. Client statuses map to `running` unless exactly `planned`, `invalid`, or `skipped`. Records over `1024 * 1024` bytes yield `nodeCount: null` and `hasGraph: null`; a read record with no usable graph yields `0`/`false`. Goals prefer graph goal, then record `original`, then meta `original`, each scanned over at most `2048` characters and passed through `oneLine(..., 120)`.

Visibility is enforced in code: an undefined caller or `caller.owner` sees everything; otherwise the session's `principal` (from the job file, else the journal meta) must equal `caller.principal`, and a session naming no principal is hidden from such callers. `sessionVisibleTo` checks the job file first, then the journal meta, and returns `true` when neither file exists. Ordering is newest-first by file mtime with id as tie-break, then re-sorted by each summary's `updatedAt`.

## Connections

`services/ultrathink/engine/retention.ts` depends on `node:fs` and `node:path`, `platformTimers` from `src/shared.ts`, `createLogger`/`failureLabel`/`Logger` from `services/ultrathink/engine/../obs/log.ts` (as imported), and `isSessionId` from `services/ultrathink/engine/journal.ts`. `services/ultrathink/engine/sessions.ts` depends on `node:fs`, `node:path`, the same logging module, `readJson` from `src/shared.ts`, `isFallbackGraph` from `src/think/graph.ts`, `isSessionId` from `services/ultrathink/engine/journal.ts`, and `oneLine` from `services/ultrathink/engine/text.ts`.

## Review notes

Check any change to the status sets in both files together: retention's finished-client set, the listing's job-status set, and `clientStatus` can drift apart. Check visibility changes against both `visibleTo` in summaries and the separate job-then-meta precedence in `sessionVisibleTo`, especially principal-less sessions. Check cap changes (`5000`, `1000`, `200`, `1024 * 1024`, `2048`) for unbounded scans or changed `null` versus `0`/`false` summary semantics. In retention, check that the persistent `scans` map still resets on directory replacement, that only journals get the `dev`/`ino` re-check before recursive deletion, that spec-before-record deletion order is preserved, and that the stuck-journal factor does not start applying to `running` server jobs, which have no equivalent cutoff in the code.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/mcp/tool-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/ui/fixtures.ts`
- `services/ultrathink/worker/mirror.ts`

## Files

- `services/ultrathink/engine/retention.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/engine/text.ts`
