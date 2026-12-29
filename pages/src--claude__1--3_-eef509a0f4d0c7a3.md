<!-- openwiki:v1 {"module":"src/claude (1/3)","sourcesHash":"4758b389d8f7e606150c5488683959b286f9bab352aa1b30cda419a642a2bd72","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/claude/atomic.recovery.worker.ts","src/claude/atomic.ts","src/claude/atomic.worker.ts","src/claude/complete.ts"]} -->
# src/claude (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides atomic state-file persistence, cross-process locking, concurrency test workers, and headless Claude completion for `src/claude`.

## Interface

- `src/claude/atomic.ts` exports `writeFileAtomic`, `withFileLock`, `withLockMutation`, `updateJsonAtomic`, `removeDeadLockCandidate`, `errorCode`, `LockTimeoutError`, and the `AtomicWriteOptions` and `LockOptions` types. Within the supplied source, `updateJsonAtomic` calls `withFileLock` and `writeFileAtomic`; `withFileLock` calls the internal acquire and release helpers.
- `src/claude/complete.ts` exports `CHILD_ENV`, `CLAUDE_AUTH_MODES`, `PLAN_SCRUBBED_ENV`, `planEnv`, `isChildInvocation`, `buildClaudeArgs`, `parseClaudeResult`, `parseClaudeJson`, `abortError`, `ClaudeResultError`, `truncatedReplyError`, `withCompletionReport`, `createClaudeCompleter`, `CHILD_OUTPUT_CAP_BYTES`, and related option and result types. `createClaudeCompleter` returns a `ClaudeCompleter` that invokes the internal completion path.
- `src/claude/atomic.worker.ts` is an executable test worker, not a library: `bun atomic.worker.ts <​stateDir> <​sessionId> <​count>` repeatedly calls `updateSession` from `src/claude/state.ts`.
- `src/claude/atomic.recovery.worker.ts` is also an executable fixture. It takes state directory, session ID, event directory, and actor arguments, installs a `node:fs` mock, then dynamically imports `updateSession` from `src/claude/state.ts`.

## Contracts

- `writeFileAtomic` in `src/claude/atomic.ts` writes a uniquely named temporary file in the target directory, flushes and fsyncs it, closes it, and renames it over the target. Defaults are file mode `0600` and directory mode `0700`, with explicit chmod or fchmod calls after creation. On failure it attempts to close any open descriptor and remove the temporary file, then rethrows. After a successful rename it attempts a directory fsync and sweeps up to 100 entries for orphan temporary files whose embedded pid is dead and whose mtime is at least 60,000 ms old; sweep and directory-fsync failures are swallowed.
- `withLockMutation` prepares a guard candidate directory containing one owner marker file, then renames it to `<​lockPath>.guard`. An `EEXIST` or `ENOTEMPTY` result triggers one dead-guard reclaim attempt and one retry; a second such result returns `undefined`. A guard owner is considered dead only when its name matches the pid-plus-32-hex pattern and `process.kill(pid, 0)` returns `ESRCH`. Release unlinks only the caller's owner file and then attempts to remove the guard directory.
- `removeDeadLockCandidate` only acts on paths ending in `.lock.guard.<​owner>.tmp` where the owner is dead, the path is a directory containing at most that owner file, and any such file is empty. With `dryRun` it changes nothing and returns `true` when removal would be allowed; `ENOENT` returns `false`, while other errors propagate.
- `withFileLock` uses `<​target>.lock` containing JSON with `pid`, `startTime`, and `token`. A holder verified as live is never displaced; a dead holder is reclaimed immediately; an unverifiable or legacy holder is reclaimed only after `staleMs`, default 10,000 ms. The default wait is 2,000 ms with 15 ms polling plus jitter. On timeout or lock bookkeeping error it runs the callback unlocked unless `onTimeout: "throw"`, in which case it throws `LockTimeoutError`. Callback errors propagate, and release only unlinks the lock when the stored token matches.
- `updateJsonAtomic` fingerprints the file before reading, applies the callback, and writes only if size, mtime, and inode are unchanged. It retries up to 5 times, treats a missing file as `initial`, passes unparseable content to the callback as raw text, returns `false` for no change or exhausted retries, and returns `true` only after `writeFileAtomic` succeeds.
- `buildClaudeArgs` in `src/claude/complete.ts` throws when the system prompt exceeds 131,072 bytes. `planEnv` copies the environment and deletes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, and `CLAUDE_CODE_USE_FOUNDRY`; `api-key` auth skips that scrubbing. Completion sets `ULTRATHINK_CHILD=1`, caps child stdout and stderr at 4 MiB each, treats empty text or `stop_reason: "max_tokens"` as a truncated reply, and retries through `withCompletionReport` for up to 3 attempts. Abort errors are rethrown without an attached completion report; other failures have a report attached to the original error.

## Connections

- `src/claude/atomic.ts` depends on `node:crypto`, `node:fs`, and `node:path`, plus `diskFingerprint` from `src/shared.ts` and `processIdentity` from `src/swarm/lane.ts`.
- `src/claude/complete.ts` depends on `src/redact.ts`, `src/resilience/child.ts`, `src/resilience/retry.ts`, `src/route-defaults.ts`, `src/shared.ts`, and `src/completion-report.ts`, and invokes the external `claude` binary.
- Both workers in `src/claude/atomic.worker.ts` and `src/claude/atomic.recovery.worker.ts` depend on `updateSession` and `SessionRecord` from `src/claude/state.ts`; the recovery worker also uses `bun:test` mocking and filesystem event files for inter-process barriers with 20-second timeouts.

## Review notes

- Check any change to guard naming, owner parsing, or release logic against successor races: release and reclaim paths must only remove the specific owner's entry, and token checks on the main lock must remain intact.
- Check mode, fsync, temporary-file cleanup, and fingerprint ordering in `src/claude/atomic.ts`; moving the fingerprint after the read or dropping the chmod steps changes observable behaviour.
- Check timeout, stale, polling, and `createParent` defaults in lock options, since callers rely on unlocked degradation rather than thrown lock errors unless they opt into `"throw"`.
- Check the scrubbed-variable list, child-environment construction, output caps, JSON parsing fallbacks, and `onResult` error swallowing in `src/claude/complete.ts` together, because each affects which credentials and failures reach the child process or caller.
- Check worker argument validation and exit codes: invalid arguments exit 2, a missing session exits 1 in `src/claude/atomic.worker.ts`, and barrier timeouts throw in `src/claude/atomic.recovery.worker.ts`.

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
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/obs/audit.ts`

## Files

- `src/claude/atomic.recovery.worker.ts`
- `src/claude/atomic.ts`
- `src/claude/atomic.worker.ts`
- `src/claude/complete.ts`
