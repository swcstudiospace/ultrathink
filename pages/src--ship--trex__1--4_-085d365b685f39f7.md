<!-- openwiki:v1 {"module":"src/ship/trex (1/4)","sourcesHash":"5144f90f3c376c0ee16500b3140e2fb725686c4361fc880a445c96c9f4be3020","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/ship/trex/host.ts","src/ship/trex/interpreter.test.helpers.ts","src/ship/trex/ladder.ts","src/ship/trex/plans.ts","src/ship/trex/realm-host.ts","src/ship/trex/repo-plans.ts","src/ship/trex/reproduce.ts"]} -->
# src/ship/trex (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the sandbox host contract, degradation and budget policy, per-repo run plans, and reproduction execution for TREX live verification.

## Interface

- `src/ship/trex/host.ts` exports `SandboxHost`, `SandboxHandle`, `SandboxLimits`, `SandboxRunResult`, `SandboxError`, `SandboxClock`, `AcquireOptions`, `RunOptions`, and `createEchoSandboxHost`, an in-memory `SandboxHost` whose `run` delegates to an optional `onRun` responder.
- `src/ship/trex/ladder.ts` exports `LADDER_LEVELS`, `LadderLevel`, `LadderEvent`, `LadderSnapshot`, `LadderLedger`, `LadderError`, `LadderOptions`, `LadderReservation`, `KillSwitchResult`, `Ladder`, and `createLadder`, which wraps a `SandboxHost` with concurrency, budget, degradation, and kill-switch operations.
- `src/ship/trex/plans.ts` exports `PR_CLASSES`, `PrClass`, `prClassForTier`, `PlannedStep`, `RepoRunPlan`, `RunPlanError`, `parseRunPlan`, `stepsForClass`, `dryRun`, and `rehearsePlan`.
- `src/ship/trex/realm-host.ts` exports `REALM_TOOL_CALL_TIMEOUT_MS`, `REALM_EXEC_RUNNER_TIMEOUT_MS`, `RealmUnavailableError`, `RealmExecOutcome`, `RealmTransport`, `RealmDaemonClientLike`, `createRealmTransportFromClient`, `RealmHostOptions`, `RealmSandboxHost`, and `createRealmSandboxHost`.
- `src/ship/trex/repo-plans.ts` exports `RepoPlanLoad`, `RepoPlanSeams`, `loadRepoRunPlan`, `fsArtifactChecker`, `TrexHostSeams`, `TrexHostResolution`, and `resolveTrexHost`.
- `src/ship/trex/reproduce.ts` exports `ReproStep`, `ReproReport`, `EvidenceComment`, `ArtifactChecker`, `EVIDENCE_EXCERPT_CHARS`, `RunReproOptions`, `runRepro`, and `evidenceComments`.
- `src/ship/trex/interpreter.test.helpers.ts` exports `useReadOnlyInterpreter`, which copies `process.execPath` into a temporary directory, makes the copy and directory mode `0o555`, repoints `process.execPath`, and returns the new path with a `restore` callback.

## Contracts

- Both hosts in `src/ship/trex/host.ts` and `src/ship/trex/realm-host.ts` reject non-positive or non-integer slot counts and non-finite or non-positive leases with `SandboxError` kind `bad-limits`; non-finite clock readings throw kind `bad-clock`.
- `acquire` in both hosts sweeps expired handles, takes the lowest free slot, and throws kind `no-slots` with `retryAfterMs` derived from the earliest expiry when full; it never removes a live handle to make room.
- `heartbeat`, `run`, and expiry checks require the stored record's token to match the presented handle and throw `unknown-handle` on mismatch or after `kill`; expired handles are deleted and throw `expired`. `yield` and `kill` with a mismatched token return without effect. `killAll` clears all local handles and returns the prior count.
- `run` in both hosts rejects empty or non-string commands, non-finite or non-positive `timeoutMs`, and invalid `maxBytes` with kind `bad-command`, and truncates `stdout` and `stderr` to `maxBytes` when supplied.
- `createLadder` in `src/ship/trex/ladder.ts` validates the host shape, slot count, `maxConcurrent`, ledger shape, `runId`, and phase at construction, throwing `LadderError`. `degrade` only moves to an equal or lower level; equal-level calls return the last event without appending. `acquire` refuses with kind `over-cap` and degrades one level when `host.liveHandles` reaches the cap, and refuses with kind `static-only` at `static-only` and kind `killed` after the kill switch.
- `reserveBudget` requires a ledger, checks `headroom` before `reserve`, degrades to `static-only` and throws kind `budget-ceiling` when the estimate exceeds headroom or `reserve` throws an error whose `reason` is `run_token_ceiling` or `daily_token_ceiling` or whose name is `CeilingError`; `settleBudget` and `abandonBudget` reject unknown reservation ids and do not check the killed flag. `killSwitch` calls `host.killAll`, sets level to `static-only`, appends one event, and later calls return `alreadyKilled: true` without calling the host again.
- `parseRunPlan` in `src/ship/trex/plans.ts` requires an `owner/name` repo matching its pattern, 1 to 32 steps, non-empty string commands, finite positive timeouts, and a boolean `rehearsalRequired`; unknown `byClass` keys throw `bad-steps`. `rehearsePlan` returns `{ ok: false, error }` instead of throwing.
- `createRealmSandboxHost` issues `transport.up` lazily on first `run` per workdir, shares it across live handles for that workdir, races `transport.exec` against `timeoutMs`, maps a timeout refusal or local race timeout to `timedOut: true`, and throws `SandboxError` kind `transport` for other refusals or malformed outcomes. Tracked `down` calls run when the last live handle for an upped workdir is released; `whenIdle` awaits tracked work and rethrows the first recorded down failure as kind `transport`.
- `loadRepoRunPlan` in `src/ship/trex/repo-plans.ts` returns a `reason` string and no plan for missing, unreadable, or malformed input, and returns the parsed plan with reason `plan-loaded` on success. `resolveTrexHost` prefers an injected host, then an injected transport, then `REALM_SOCKET`, then the runner host only when `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT`, and `ULTRATHINK_TREX_RUNNER_HOST` all match their required values; a set-but-unusable `REALM_SOCKET` returns its failure reason without falling through to the runner host.
- `runRepro` in `src/ship/trex/reproduce.ts` returns `reproduced: false` with empty steps when the `trex` stage toggle is disabled, otherwise acquires a handle, runs each `dryRun` step, and always yields the handle in a `finally` block. `reproduced` is true only when every step has `exitCode === 0`, `timedOut === false`, and no missing required artifacts. `evidenceComments` returns one summary comment for unreproduced reports and one comment per step for reproduced reports.

## Connections

- `src/ship/trex/ladder.ts` depends only on types and `SandboxError` from `src/ship/trex/host.ts`; its `LadderLedger` is a structural interface, with no ledger import in the shown code.
- `src/ship/trex/plans.ts` imports `RiskTier` from `src/review/policy.ts` for `prClassForTier`.
- `src/ship/trex/realm-host.ts` imports the host contract from `src/ship/trex/host.ts` and `isRecord` from `src/shared.ts`; the transport and daemon client are injected interfaces.
- `src/ship/trex/repo-plans.ts` imports `redactSecrets` from `src/redact.ts`, `rehearsePlan` from `src/ship/trex/plans.ts`, host factories from `src/ship/trex/realm-host.ts`, `createRunnerSandboxHost` from `src/ship/trex/runner-host.ts`, and dynamically imports `../../daemon/client.ts` relative to its own URL.
- `src/ship/trex/reproduce.ts` imports plan helpers from `src/ship/trex/plans.ts`, host types from `src/ship/trex/host.ts`, stage-toggle helpers from `src/ship/stage-toggles.ts`, and types from `src/ship/findings.ts` and `src/ship/types.ts`.

## Review notes

- Check that any change to slot, token, or expiry logic in `src/ship/trex/host.ts` is mirrored in `src/ship/trex/realm-host.ts`, since the two hosts duplicate that bookkeeping.
- Check that new `SandboxErrorKind` or `LadderErrorKind` values are handled by callers that switch on `kind`, and that `retryAfterMs` is still set on `no-slots` and `over-cap` paths.
- Check that ladder changes preserve one-way degradation, that budget ceiling paths degrade before throwing, and that `killSwitch` remains idempotent when the clock throws.
- Check that `parseRunPlan` validation stays aligned with `dryRun` and `runRepro`, especially per-step timeout fallback and `requiredArtifacts` handling.
- Check that realm-host changes keep `run` using the stored record's workdir, keep `down` tracked rather than awaited inline, and keep `whenIdle` surfacing down failures.
- Check that `resolveTrexHost` ordering and the three-signal runner condition are unchanged unless intentionally revised, and that failure reasons remain distinct per rung.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/host.ts`
- `src/ship/trex/interpreter.test.helpers.ts`
- `src/ship/trex/ladder.ts`
- `src/ship/trex/plans.ts`
- `src/ship/trex/realm-host.ts`
- `src/ship/trex/repo-plans.ts`
- `src/ship/trex/reproduce.ts`
