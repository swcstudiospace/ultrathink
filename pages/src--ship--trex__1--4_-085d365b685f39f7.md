<!-- openwiki:v1 {"module":"src/ship/trex (1/4)","sourcesHash":"53725301657578309a58314cf459d27cb0c5484c200cb9bfe9226c4e56183897","sourceSha":"b143c7b36f60b295bd246f1f50b1b6300c04b2ee","sources":["src/ship/trex/host.ts","src/ship/trex/interpreter.test.helpers.ts","src/ship/trex/ladder.ts","src/ship/trex/plans.ts","src/ship/trex/realm-host.ts","src/ship/trex/repo-plans.ts","src/ship/trex/reproduce.ts"]} -->
# src/ship/trex (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines the TREX sandbox host contract, degradation and budget policy, per-repo run plans, Realm/runner host resolution, and reproduction evidence reporting.

## Interface

`src/ship/trex/host.ts` exports `SandboxLimits`, `SandboxHandle`, `SandboxRunResult`, `SandboxErrorKind`, `SandboxError`, `SandboxClock`, `AcquireOptions`, `RunOptions`, `SandboxHost`, `EchoHostOptions`, and `createEchoSandboxHost`. `SandboxHost` provides `acquire`, `heartbeat`, `yield`, `run`, `kill`, `killAll`, and `liveHandles`.

`src/ship/trex/ladder.ts` exports `LADDER_LEVELS`, `LadderLevel`, `LadderReasonKind`, `LadderEvent`, `LadderSnapshot`, `LadderLedger`, `LadderError`, `LadderOptions`, `LadderReservation`, `KillSwitchResult`, `Ladder`, and `createLadder`, which wraps a `SandboxHost`.

`src/ship/trex/plans.ts` exports `PR_CLASSES`, `PrClass`, `prClassForTier`, `PlannedStep`, `RepoRunPlan`, `RunPlanError`, `parseRunPlan`, `stepsForClass`, `dryRun`, and `rehearsePlan`.

`src/ship/trex/realm-host.ts` exports `REALM_TOOL_CALL_TIMEOUT_MS`, `REALM_EXEC_RUNNER_TIMEOUT_MS`, `RealmUnavailableError`, `RealmExecOutcome`, `RealmTransport`, `RealmDaemonClientLike`, `createRealmTransportFromClient`, `RealmHostOptions`, `RealmSandboxHost`, and `createRealmSandboxHost`. `RealmSandboxHost` extends `SandboxHost` with `whenIdle`.

`src/ship/trex/repo-plans.ts` exports `RUNNER_HOST_RUNG_ENABLED`, `RepoPlanLoad`, `RepoPlanSeams`, `loadRepoRunPlan`, `fsArtifactChecker`, `TrexHostSeams`, `TrexHostResolution`, and `resolveTrexHost`. It re-exports provenance types from `src/ship/trex/runner-provenance.ts`.

`src/ship/trex/reproduce.ts` exports `ReproStep`, `ReproReport`, `EvidenceComment`, `ArtifactChecker`, `EVIDENCE_EXCERPT_CHARS`, `RunReproOptions`, `runRepro`, and `evidenceComments`. `runRepro` calls `host.acquire`, `host.run`, and `host.yield`.

`src/ship/trex/interpreter.test.helpers.ts` exports `useReadOnlyInterpreter`, returning a copied interpreter path and a `restore` function.

## Contracts

Both host implementations in `src/ship/trex/host.ts` and `src/ship/trex/realm-host.ts` validate positive integer slots and finite positive leases, reject empty workdirs, assign the first free slot, and throw `SandboxError` with kind `no-slots` and `retryAfterMs` derived from the earliest expiry when full. Handles are matched by slot and token; unknown, killed, or mismatched handles raise `unknown-handle`, and `now >= expiresAt` deletes the record and raises `expired`. `yield` and `kill` silently ignore mismatched handles. `run` rejects empty or non-string commands, non-finite or non-positive `timeoutMs`, and invalid `maxBytes`, then truncates `stdout` and `stderr` with `slice(0, maxBytes)`.

In `src/ship/trex/ladder.ts`, `createLadder` rejects missing host methods, non-positive host slots, invalid `maxConcurrent`, `maxConcurrent` above host slots, malformed ledgers, and a ledger without `runId`. `degrade` rejects unknown levels, empty reasons, and upward moves; same-level calls return a copy of the last event or an unrecorded synthetic event at the initial level. Over-cap acquisition records a one-step degradation and throws `over-cap` without calling `host.acquire`. Budget reservation checks `headroom`, maps ceiling-shaped ledger errors to `budget-ceiling`, and degrades to `static-only`. `killSwitch` calls `host.killAll` once, forces `static-only`, and later calls return `alreadyKilled: true` without invoking the host again. `settleBudget` and `abandonBudget` reject unknown reservation ids and do not check the killed flag.

In `src/ship/trex/plans.ts`, `parseRunPlan` enforces the `owner/name` repo pattern, 1 to 32 steps, non-empty string commands, finite positive timeouts and `maxBytes`, a boolean `rehearsalRequired`, and only `light`, `standard`, or `full` keys in `byClass`.

In `src/ship/trex/repo-plans.ts`, `loadRepoRunPlan` returns reason strings instead of throwing for missing, unreadable, malformed-JSON, or invalid plans. `resolveTrexHost` tries injected host, injected transport, `REALM_SOCKET`, then the runner rung; a set-but-unusable socket returns its failure reason without falling through to the runner rung.

In `src/ship/trex/reproduce.ts`, `runRepro` always yields its handle in a `finally` block. `reproduced` is true only when there is at least one step and every step has `exitCode === 0`, `timedOut === false`, and no missing artifacts.

## Connections

`src/ship/trex/ladder.ts`, `src/ship/trex/realm-host.ts`, `src/ship/trex/repo-plans.ts`, and `src/ship/trex/reproduce.ts` depend on types and `SandboxError` from `src/ship/trex/host.ts`. `src/ship/trex/repo-plans.ts` and `src/ship/trex/reproduce.ts` use `src/ship/trex/plans.ts`. `src/ship/trex/realm-host.ts` and `src/ship/trex/repo-plans.ts` use `isRecord` from `src/shared.ts`. `src/ship/trex/repo-plans.ts` also imports `redactSecrets`, `createRunnerSandboxHost`, and provenance verification; those source files were not provided. `src/ship/trex/reproduce.ts` imports stage-toggle and findings types from outside the module.

## Review notes

Check parity between the duplicated slot, lease, expiry, and validation logic in `src/ship/trex/host.ts` and `src/ship/trex/realm-host.ts`. In the Realm host, verify that expiry, `yield`, `kill`, and `killAll` correctly trigger `maybeDown`, that `run` waits for in-flight `down` before `up`, and that `whenIdle` surfaces stored `down` failures. Check that `maxBytes` slicing, ladder clock handling, provenance deadline racing, and the escaping helpers in `src/ship/trex/reproduce.ts` remain aligned with their callers when changed.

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
