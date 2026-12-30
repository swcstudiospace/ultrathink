<!-- openwiki:v1 {"module":"src/claude (1/3)","sourcesHash":"f15b3a76090c5838def1039221b5740d106a65e05a247a0405e259993bba54a4","sourceSha":"02a586078d4cccb04055565ebcdb3df2c7740f80","sources":["src/claude/atomic.recovery.worker.ts","src/claude/atomic.ts","src/claude/atomic.worker.ts","src/claude/complete.ts"]} -->
# src/claude (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides atomic state persistence, cross-process locking, and headless Claude completion for `src/claude`.

## Interface

`src/claude/atomic.ts` exports `writeFileAtomic`, `withFileLock`, `holdFileLock`, `withLockMutation`, `updateJsonAtomic`, `removeDeadLockCandidate`, `errorCode`, `LockTimeoutError`, and the `AtomicWriteOptions` and `LockOptions` types. Within the given source, `updateJsonAtomic` calls `withFileLock` and `writeFileAtomic`; `withFileLock` and `holdFileLock` call the internal `acquire` and `release`.

`src/claude/complete.ts` exports `createClaudeCompleter`, `buildClaudeArgs`, `parseClaudeResult`, `parseClaudeJson`, `planEnv`, `isChildInvocation`, `withCompletionReport`, `truncatedReplyError`, `abortError`, `ClaudeResultError`, `CHILD_ENV`, `CLAUDE_AUTH_MODES`, `PLAN_SCRUBBED_ENV`, `CHILD_OUTPUT_CAP_BYTES`, and related option and result types. `createClaudeCompleter` wraps the internal `claudeComplete`.

`src/claude/atomic.worker.ts` and `src/claude/atomic.recovery.worker.ts` export nothing. Both execute from `process.argv` and call `updateSession` from `src/claude/state.ts`, whose implementation is not in the given source.

## Contracts

`writeFileAtomic` in `src/claude/atomic.ts` writes to `.​<​name>.<​pid>.<​8 hex>.tmp` in the target directory using exclusive creation, applies the requested file mode with `fchmodSync`, writes all bytes, fsyncs, closes, and renames over the target. Defaults are `0o600` for files and `0o700` for created directories. On error it closes any open descriptor, attempts to unlink the temp file, and rethrows the original error. Directory fsync and orphan-temp sweeping swallow errors. Sweeping scans at most 100 entries and only unlinks matching temp files whose embedded pid is dead and whose mtime is at least 60,000 ms old.

`withLockMutation` prepares a guard candidate directory containing one owner file, then renames it to `<​lockPath>.guard`. `EEXIST` or `ENOTEMPTY` triggers one dead-guard reclaim attempt and one retry; a second such error returns `undefined`. `removeDeadLockCandidate` only removes a `.lock.guard.<​pid>.<​32 hex>.tmp` directory when its single owner entry matches the name, is an empty regular file, and the pid is dead; `dryRun` performs the checks without removal.

`withFileLock` uses `<​target>.lock` holding JSON `{pid, startTime, token}`. A holder verified live by pid and start identity is treated as fresh; a dead holder is unlinked immediately; an unverifiable holder is reclaimed only after `staleMs` (default 10,000 ms). Past `timeoutMs` (default 2,000 ms), or on lock bookkeeping error, the callback runs unlocked unless `onTimeout: "throw"`, which raises `LockTimeoutError` with code `ELOCKTIMEOUT`. Callback errors propagate. Release unlinks only when the stored token matches, and release failures are logged rather than thrown. `holdFileLock` forces throw-on-timeout and throws if no token was acquired.

`updateJsonAtomic` makes at most 5 attempts. It fingerprints the file before reading, passes `initial` for a missing file and raw text for unparseable content, returns `false` when `apply` returns `undefined`, retries when the fingerprint changes, and otherwise writes pretty-printed JSON with a trailing newline. Exhausting attempts logs and returns `false`.

In `src/claude/complete.ts`, `buildClaudeArgs` throws when the system prompt exceeds 131,072 bytes. `parseClaudeResult` throws on empty, non-JSON, or non-object output, and throws `ClaudeResultError` when `is_error` is true. `planEnv` copies the input and deletes the five `PLAN_SCRUBBED_ENV` names. `claudeComplete` throws an `AbortError` before starting if the signal is already aborted, sets `ULTRATHINK_CHILD` to `1`, and applies plan scrubbing unless `auth` is `"api-key"`. Each attempt caps stdout and stderr at 4,194,304 bytes; empty or `max_tokens`-terminated text becomes a `truncatedReplyError`. `withCompletionReport` retries up to 3 times, does not retry aborts or timeout-text failures, retries truncated replies, rethrows the unwrapped original error, and attaches a report unless the error is an abort.

## Connections

`src/claude/atomic.ts` depends on `node:crypto`, `node:fs`, `node:path`, `diskFingerprint` from `src/shared.ts`, and `processIdentity` from `src/swarm/lane.ts`.

`src/claude/complete.ts` depends on `redactSecrets` from `src/redact.ts`, `childFailure` and `runChild` from `src/resilience/child.ts`, retry helpers from `src/resilience/retry.ts`, `dropJevKeys` from `src/route-defaults.ts`, helpers from `src/shared.ts`, and report helpers from `src/completion-report.ts`.

`src/claude/atomic.recovery.worker.ts` uses `mock.module` from `bun:test` to replace `node:fs` before dynamically importing `src/claude/state.ts`.

## Review notes

Check that any change to `src/claude/atomic.ts` preserves exclusive temp and lock creation, the token check before unlinking on release, the single-owner checks before guard reclamation, and fingerprint-before-read ordering in `updateJsonAtomic`. Changes to timeout or degraded behaviour alter when callbacks run without the lock.

Check that changes to `src/claude/complete.ts` keep the scrub list, auth branching, output caps, retry classification, and report attachment aligned, and that `apply`-style callbacks passed to retried or re-applied operations tolerate being invoked more than once.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/cursor-hooks.ts`
- `scripts/mcp-register.ts`
- `scripts/onboard.ts`
- `scripts/setup.ts`
- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/headless-resume.worker.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`

## Files

- `src/claude/atomic.recovery.worker.ts`
- `src/claude/atomic.ts`
- `src/claude/atomic.worker.ts`
- `src/claude/complete.ts`
