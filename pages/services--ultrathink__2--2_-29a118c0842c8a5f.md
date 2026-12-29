<!-- openwiki:v1 {"module":"services/ultrathink (2/2)","sourcesHash":"6c7eae8ad2e52f3aebc9075634dfd03ad0b88b3c6ae7c77e643de948d7308544","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/worker/mirror.ts","services/ultrathink/worker/worker.ts"]} -->
# services/ultrathink (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase runs planning runs through sequential phases with leased claiming, model calls, token reservations and owner decisions, and mirrors run status to per-run `STATE.md` files.

## Interface

In `services/ultrathink/worker/worker.ts`:

- `PHASES` is `["discover", "discuss", "plan", "execute"]`.
- `PlanningModel.complete({system, prompt, maxOutputTokens?, signal?})` returns `Promise<​{text, tokensUsed}>`.
- `WorkerOptions` requires `store`, `ledger`, `model`, `artifactDir` and `holderId`, with optional timing, retry, `sleep` and `now` settings.
- `createWorker(options)` returns a `Worker` with `tickOnce(): Promise<​"idle"|"paused"|"complete"|"failed">` and `runUntilAborted(signal)`.
- `answerDecision(store, {runId, ownerId, answer})` returns `AnswerResult`: `{ok:true}` or `{ok:false, code:"not_found"|"not_waiting"|"invalid_answer"}`.

In `services/ultrathink/worker/mirror.ts`:

- `writeRunState({store, runId, artifactDir})` writes `${artifactDir}/${runId}/STATE.md` and throws `Error("run not found")` when the run lookup or owner-scoped fetch returns null.
- `mirrorAllRuns({store, artifactDir, ownerId})` calls `store.listRunsForOwner(ownerId, 100)`, calls `writeRunState` for each returned run, and returns the number of runs in that list. No external callers of either module are shown in the given source; `mirrorAllRuns` is the internal caller of `writeRunState`.

## Contracts

In `services/ultrathink/worker/worker.ts`, `createWorker` throws `RangeError` unless `leaseMs`, `heartbeatMs` and `modelTimeoutMs` are positive and `maxModelAttempts >= 1`, and executes `WORKER_SCHEMA` creating `run_leases` and `decisions` if absent. Claiming selects a `queued`, `discovering`, `discussing`, `planning` or `executing` run whose lease is missing or expired, ordered by `created_at, id`, and upserts the lease for `holderId`. `renewLease` throws `LeaseLostError` unless exactly one lease row for that holder is updated. `setTerminalStatus` renews the lease and updates the run inside one immediate transaction. Phase recording, decision recording and reservation settlement are each performed in immediate transactions that first renew the lease.

A reservation is created before the model call. Ceiling failures map `CEILING_RUN` to `failed` and the day ceiling to `paused-for-blocker`; `LedgerWriteError` maps to `paused-for-blocker` with reason `ledger_unavailable`. Truncated replies produce `paused-for-blocker/output_truncated` without retry; other model failures retry with exponential backoff up to `maxModelAttempts`, then produce `paused-for-blocker/model_unavailable`. Each model attempt races the model call against a timeout that aborts its `AbortSignal` and against lease-loss rejection, with lease renewal on an interval. `abandonReservation` checks the ledger row state and calls `ledger.abandon` only when it is still `reserved`, inside one immediate transaction. `tickOnce` deletes only this holder's lease row in `finally`, returns `idle` on `LeaseLostError`, and wraps other untyped errors via `boundaryError`, which leaves `LeaseLostError`, `CeilingError`, `LedgerWriteError` and `DuplicatePhaseError` unchanged and otherwise creates `Error("<​operation>: <​code-or-name>")` with the original as `cause`.

Decisions are parsed only from JSON with exactly the keys `decision`, then `question`, `options`, `default`, and each option exactly `label` and `tradeoff`; options must number 2 to 5, labels must be unique, and `default` must be one label, otherwise the reply is treated as plain phase text. Prompts wrap request, earlier phase outputs and owner answer in tagged blocks with closing-tag sequences escaped. `answerDecision` runs in one immediate transaction, requires status `paused-for-decision` and a newest unanswered decision, strips control characters, trims, rejects empty answers or answers over 2000 code points, then stores the answer and requeues the run. Completed phases whose artifact file is missing, unreadable or different from the stored output are rewritten via `writeArtifact`.

In `services/ultrathink/worker/mirror.ts`, `renderState` emits run id, status, route, current phase, reason, ISO created/updated times, a phase table and the pending decision; completed phases link to `${phase}.md` with `encodeURIComponent`, and phase names escape backslash and `|`. `readPendingDecision` returns the newest unanswered decision, returns null when the query fails with a `no such table` message, and rethrows other errors. Malformed decision options JSON yields an empty option list, and non-conforming option entries are filtered out. `writeStateFile` creates the run directory with mode `0o700`, writes a uniquely named temp file with `wx` and mode `0o600`, fsyncs and closes it, renames it to `STATE.md`, removes the temp file on error, and calls `fsyncDirectory(runDir)` after a successful rename.

## Connections

`services/ultrathink/worker/worker.ts` depends on `node:fs` `readFileSync`, `node:path` `join`, `CEILING_DAY`, `CEILING_RUN`, `CeilingError`, `Ledger`, `LedgerWriteError` from `../cost/ledger.ts`, `DuplicatePhaseError`, `RunStatus`, `Store` from `../store/store.ts`, and `writeAtomic` from `./atomic.ts`. It reads and writes `runs`, `run_leases`, `decisions` and `token_ledger` through `store.db`, and uses `store.getRunForOwner`, `store.listPhases`, `store.updateRun` and `store.recordPhase`.

`services/ultrathink/worker/mirror.ts` depends on `node:crypto` `randomUUID`, `node:fs` file and sync functions, `node:path` `join`, `PhaseRecord`, `Run`, `Store` from `../store/store.ts`, `oneLine` from `../engine/text.ts`, and `fsyncDirectory` from `./durable.ts`. It queries `runs` for `owner_id`, calls `store.getRunForOwner` and `store.listPhases`, and queries `decisions` directly.

## Review notes

Check that any new status write that must be lease-fenced goes through `setTerminalStatus` or an immediate transaction with `renewLease` first, and that reservation settle/abandon paths preserve the reserved-only state check. Check changes to `parseDecision`, `SYSTEM_PROMPTS.discuss`, `answerDecision` and the mirror's separate decision parsing together, since the shapes must agree across `services/ultrathink/worker/worker.ts` and `services/ultrathink/worker/mirror.ts`. Check that `boundaryError` call sites do not copy raw error messages or input values into new error messages. Check ceiling arithmetic and `maxOutputTokens` handling against `ledger.headroom` and `ledger.reserve` semantics, which are not shown here. Check file-writing changes against the temp-file, fsync, rename and directory-fsync sequence in both modules, and check escaping changes in `tagged`, `oneLine` usage, phase-row rendering and decision rendering.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
- `services/ultrathink/engine/headless-resume.worker.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/oauth/oauth.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
- `src/ship/panel/shadow.ts`

## Files

- `services/ultrathink/worker/mirror.ts`
- `services/ultrathink/worker/worker.ts`
