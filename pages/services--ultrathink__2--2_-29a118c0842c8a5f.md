<!-- openwiki:v1 {"module":"services/ultrathink (2/2)","sourcesHash":"d202121df4f0d2120c0159ee5e782bc2123e7663bdce569e655c002df3201e56","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/ultrathink/worker/mirror.ts","services/ultrathink/worker/worker.ts"]} -->
# services/ultrathink (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module writes run status summaries to disk and executes leased planning runs through sequential model-backed phases.

## Interface

- `services/ultrathink/worker/mirror.ts` exports `writeRunState({store, runId, artifactDir})`, which writes `STATE.md` under `${artifactDir}/${runId}/`, and `mirrorAllRuns({store, artifactDir, ownerId})`, which calls `writeRunState` for runs returned by `store.listRunsForOwner(ownerId, 100)` and returns their count.
- `services/ultrathink/worker/worker.ts` exports `PHASES` (`discover`, `discuss`, `plan`, `execute`), the `PlanningModel`, `WorkerOptions`, and `Worker` types, `createWorker(options)` returning `{tickOnce, runUntilAborted}`, the `AnswerResult` type, and `answerDecision(store, {runId, ownerId, answer})`.
- `PlanningModel.complete` receives `system`, `prompt`, optional `maxOutputTokens` and `signal`, and returns `{text, tokensUsed}`. No external callers are shown in the provided source.

## Contracts

- `writeRunState` throws `Error("run not found")` when the `runs` lookup or `store.getRunForOwner` yields no run. `readPendingDecision` returns `null` when the query fails with a `no such table` error or no unanswered row exists; other errors are rethrown. Invalid JSON in `options` yields `[]`, and non-`{label: string, tradeoff: string}` entries are filtered out.
- `renderState` in `services/ultrathink/worker/mirror.ts` emits run id, status, route, current phase, reason, timestamps, phase attempt/status rows, and the pending decision. Only `complete` phases get an `artifact` link; phase names escape `\` and `|`, and text fields pass through `oneLine`.
- `writeStateFile` creates the run directory with mode `0o700`, writes `.STATE.md.<​uuid>.tmp` with `wx` and mode `0o600`, fsyncs the file, renames it to `STATE.md`, then calls `fsyncDirectory`; on error it force-removes the temp file and rethrows.
- `createWorker` throws `RangeError` unless `leaseMs`, `heartbeatMs`, and `modelTimeoutMs` are positive and `maxModelAttempts >= 1`; defaults are `60000`, `leaseMs / 3`, `3`, `1000` backoff, `2000` poll, and `300000` timeout. It executes schema creating `run_leases` and `decisions` with `UNIQUE(run_id, phase, attempt)`.
- `claimNext` selects the oldest `queued` or in-progress run whose lease is absent or expired and upserts a lease for `holderId`; `tickOnce` runs it in an `immediate` transaction and always deletes this holder's lease row in `finally`. `renewLease` throws `LeaseLostError` when its update does not affect exactly one row.
- `setTerminalStatus` and the decision and phase commits renew the lease and write inside one `immediate` transaction. `abandonReservation` abandons only rows still in `reserved` state, checked inside an `immediate` transaction. On `LeaseLostError`, `tickOnce` attempts to abandon the current reservation, swallows errors from that attempt, and returns `idle`.
- `parseDecision` returns a decision only for JSON with exact keys, a non-empty question and default, 2–5 options with exact keys, unique labels, and the default among the labels; otherwise the reply is treated as plain text. `normalizeAnswer` strips control characters `[\u0000-\u0008\u000B-\u001F]`, trims, and rejects empty input or more than 2000 code points.
- `answerDecision` runs in an `immediate` transaction and returns `not_found`, `not_waiting`, or `invalid_answer` for a missing run, a run not in `paused-for-decision` or without a pending decision, or a rejected answer; on success it stores the answer and resets the run to `queued` with `reason: null`.
- In `runPhase`, a pending decision pauses the run as `paused-for-decision`; a `CeilingError` with reason `CEILING_RUN` marks it `failed`, other ceiling errors and `LedgerWriteError` mark it `paused-for-blocker`. Model calls abort after `modelTimeoutMs`; an error with `code === "truncated"` is not retried, other failures retry with exponential backoff up to `maxModelAttempts`, and exhausted or truncated outcomes pause as `paused-for-blocker` and abandon the reservation. `boundaryError` passes through `LeaseLostError`, `CeilingError`, `LedgerWriteError`, `DuplicatePhaseError`, and already-named errors, and wraps others as `<​operation>: <​code or error name>` with the original in `cause`.

## Connections

- `services/ultrathink/worker/mirror.ts` depends on `Store`, `PhaseRecord`, and `Run` from `services/ultrathink/store/store.ts`, `oneLine` from `services/ultrathink/engine/text.ts`, `fsyncDirectory` from `services/ultrathink/worker/durable.ts`, and Node `node:crypto`, `node:fs`, and `node:path`.
- `services/ultrathink/worker/worker.ts` depends on `Ledger`, `CeilingError`, `LedgerWriteError`, `CEILING_DAY`, and `CEILING_RUN` from `services/ultrathink/cost/ledger.ts`, `Store`, `DuplicatePhaseError`, and `RunStatus` from `services/ultrathink/store/store.ts`, `writeAtomic` from `services/ultrathink/worker/atomic.ts`, and Node `node:fs` and `node:path`.
- The worker reads and writes `runs`, `run_leases`, `decisions`, and `token_ledger` rows through `store.db`, records phases via `store.recordPhase`, and writes phase artifacts to `${artifactDir}/${runId}/${phase}.md`.

## Review notes

- Check that lease renewal remains inside the same `immediate` transaction as status, decision, and phase writes, and that artifact writes after a commit are reconciled from recorded phase output in `runClaimed`.
- Check reservation lifecycle changes against every exit path in `runPhase` and `tickOnce`, including ceiling, ledger, truncated, unavailable, decision, and lease-loss paths.
- Check changes to `parseDecision`, `tagged`, prompt construction, and `SYSTEM_PROMPTS` for exact-key, label, escaping, and phase-ordering effects; check `normalizeAnswer` limits and `boundaryError` wrapping for altered error surfaces.
- Check `services/ultrathink/worker/mirror.ts` changes for new fields entering `STATE.md`, table escaping, the 100-run cap in `mirrorAllRuns`, and the temp-file, rename, and directory-fsync sequence in `writeStateFile`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/oauth/oauth.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
- `src/ship/panel/shadow.ts`

## Files

- `services/ultrathink/worker/mirror.ts`
- `services/ultrathink/worker/worker.ts`
