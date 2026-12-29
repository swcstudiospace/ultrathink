<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"db2986c7507be794afb07fce2eac935e06816318eddaad9506c54a017f66bcc0","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase lists sessions stored in a connector's state directory and periodically deletes old session files, journals, and plan records from that directory.

## Interface

- `services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch`, `sweepStateDir`, and `createSweeper`. `sweepStateDir` performs one deletion pass; `createSweeper` periodically invokes a caller-supplied sweep function and exposes `start()` and `runNow()`. No caller of these functions is shown in the given source.
- `services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS`, `sessionVisibleTo`, `listSessions`, and `newestPlannedSessionId`. `listSessions` returns visible session summaries; `newestPlannedSessionId` returns the first visible summary with status `planned` encountered by its newest-first walk.
- `services/ultrathink/engine/text.ts` exports `oneLine`, used by `services/ultrathink/engine/sessions.ts` to produce bounded one-line goals.

## Contracts

- `sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for a negative or non-finite `retentionDays`, or a non-integer `maxEntries` below 1. When `retentionDays` is 0, it returns `disabled: true` without sweeping. It computes cutoffs from the injected or default clock, truncated file times, and a stuck-journal cutoff four retention windows old.
- The sweep only considers names accepted by `isSessionId`, files or directories identified by `lstat`, and JSON objects of at most 1 MiB. Jobs with status `running` are retained at any age; other jobs are aged by a finite numeric `updatedAt`, otherwise by file modification time. Sessions consist of `<​id>.json` plus an optional `<​id>.xml`, with the XML removed before its record. Finished client journals use statuses `planned`, `invalid`, or `skipped`; other or missing statuses are treated as unfinished and retained until the stuck cutoff. A journal directory's device and inode are rechecked immediately before recursive removal.
- `nextNamesBatch` retains open directory scans between calls, keyed by path and checked against device and inode. It returns at most the requested number of names, returns `[]` for `ENOENT`, and returns `undefined` after logging other directory-read failures.
- `createSweeper` throws for a non-function sweep or a non-positive or non-finite interval. Its `start()` returns the existing stop function while already running; that stop function is idempotent. `runNow()` returns `undefined` if a run is active or if the sweep or result callback throws; thrown values are passed to `onError`, and exceptions from `onError` are swallowed.
- `listSessions` clamps `limit` to 1–20, defaults to 5, examines at most 1,000 candidates, and returns `[]` if its outer operation throws. A session is summarized only when a valid job or journal supplies a status; a plan record alone is omitted. An absent caller or `owner: true` sees all sessions; otherwise the session's principal must equal `caller.principal`. Sessions naming no principal are therefore hidden from non-owner principal callers.
- In session summaries, oversized plan records produce `nodeCount: null` and `hasGraph: null`; readable records without a usable graph produce `0` and `false`. Goals are limited to 120 characters. `oneLine` replaces control characters with spaces, collapses whitespace, trims, and truncates longer text with an ellipsis without splitting a surrogate pair.

## Connections

- `services/ultrathink/engine/retention.ts` depends on Node filesystem and path APIs, `platformTimers` from `src/shared.ts`, logging from `services/ultrathink/obs/log.ts`, and `isSessionId` from `services/ultrathink/engine/journal.ts`.
- `services/ultrathink/engine/sessions.ts` depends on Node filesystem and path APIs, the same logger and `isSessionId`, `readJson` from `src/shared.ts`, transition replay functions from `src/host/session-transitions.ts`, `isFallbackGraph` from `src/think/graph.ts`, and `oneLine` from `services/ultrathink/engine/text.ts`.

## Review notes

- Check that status sets and principal-visibility rules stay consistent between retention and listing, especially unfinished journal statuses and unnamed principals.
- Check deletion ordering and revalidation: session XML is deleted before its JSON record, while journals receive a device/inode recheck before recursive deletion but job and session files do not receive an equivalent recheck after inspection.
- Check changes to directory caps, retained scan state, file-size limits, and clock or `updatedAt` handling, since these affect both bounded work and which entries survive.
- Check ledger-versus-metadata precedence in client summaries, the distinction between `null` and zero/false graph fields, and any change to goal truncation or sanitisation.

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
