<!-- openwiki:v1 {"module":"src/ship/trex (1/4)","sourcesHash":"ecf600f00c49cbbed78c58bfa1124d53eaf96c51b1e72f3f940aa761d10c6bd7","sourceSha":"2d8c0907796793dafa6ecf5b21cdc098daf2a4a5","sources":["src/ship/trex/host.ts","src/ship/trex/interpreter.test.helpers.ts","src/ship/trex/ladder.ts","src/ship/trex/plans.ts","src/ship/trex/realm-host.ts","src/ship/trex/repo-plans.ts","src/ship/trex/reproduce.ts"]} -->
# src/ship/trex (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines TREX sandbox execution: acquiring bounded sandbox handles, running reproduction plans, degrading or stopping live work under pressure, and rendering reproduction evidence.

## Interface

- `src/ship/trex/host.ts` exports `SandboxHost`, `SandboxHandle`, `SandboxLimits`, `SandboxRunResult`, `SandboxError`, `SandboxClock`, `AcquireOptions`, `RunOptions`, and `createEchoSandboxHost`, the in-memory host whose `run` delegates to an injected `onRun` responder.
- `src/ship/trex/realm-host.ts` exports `createRealmSandboxHost`, `createRealmTransportFromClient`, `RealmTransport`, `RealmDaemonClientLike`, `RealmUnavailableError`, `REALM_TOOL_CALL_TIMEOUT_MS`, and `REALM_EXEC_RUNNER_TIMEOUT_MS`; the returned host also exposes `whenIdle()`.
- `src/ship/trex/ladder.ts` exports `LADDER_LEVELS`, `LadderLevel`, `LadderEvent`, `LadderSnapshot`, `LadderLedger`, `LadderError`, `LadderReservation`, `KillSwitchResult`, and `createLadder`.
- `src/ship/trex/plans.ts` exports `PR_CLASSES`, `PrClass`, `prClassForTier`, `PlannedStep`, `RepoRunPlan`, `RunPlanError`, `parseRunPlan`, `stepsForClass`, `dryRun`, and `rehearsePlan`.
- `src/ship/trex/repo-plans.ts` exports `RUNNER_HOST_RUNG_ENABLED`, `loadRepoRunPlan`, `fsArtifactChecker`, `resolveTrexHost`, and the seam/resolution types; `resolveTrexHost` returns a host or a reason string, plus optional `drain` and `postRunCheck`.
- `src/ship/trex/reproduce.ts` exports `runRepro`, `evidenceComments`, `ReproReport`, `ReproStep`, `EvidenceComment`, `ArtifactChecker`, `EVIDENCE_EXCERPT_CHARS`, and `MAX_REPRO_LEASE_MS`.
- `src/ship/trex/interpreter.test.helpers.ts` exports `useReadOnlyInterpreter`, which copies `process.execPath` to a `0o555` file in a `0o555` temporary directory, repoints `process.execPath`, and returns a `restore` function.

## Contracts

- Both hosts in `src/ship/trex/host.ts` and `src/ship/trex/realm-host.ts` allocate the lowest free slot, reject empty `workdir`, reject non-finite or non-positive leases, and throw `no-slots` with `retryAfterMs` derived from the earliest expiry when full. Handles are validated by slot plus token; expiry is `now >= expiresAt`, deletes the record, and throws `expired`. `yield` and `kill` silently ignore slot/token mismatches. Non-finite clocks throw `bad-clock`.
- `run` in both hosts rejects empty or non-string commands, non-positive `timeoutMs`, and non-positive `maxBytes`, then truncates `stdout`/`stderr` with `slice(0, maxBytes)`. The Realm host resolves the workdir from the stored record, races transport `exec` against `timeoutMs`, maps code `TOOL_TIMEOUT` to `timedOut: true`, and maps other refusals or malformed outcomes to `transport` errors.
- `src/ship/trex/ladder.ts` starts at `full`; `degrade` rejects upgrades and unknown levels, and same-level calls return the last event without appending. Over-cap `acquire` and host `no-slots` degrade one level and throw `over-cap` without calling host operations on existing holders. `static-only` refuses `acquire` and `reserveBudget`. Budget headroom shortfall or ceiling-shaped reserve errors degrade to `static-only` and throw `budget-ceiling`. `killSwitch` calls `killAll` once, forces `static-only`, and later calls return `alreadyKilled: true` without re-invoking the host; `settleBudget`/`abandonBudget` do not check the killed flag. `snapshot` copies events.
- `src/ship/trex/plans.ts` requires `owner/name` repos, 1–32 steps, string commands, positive finite timeouts/bytes, a boolean `rehearsalRequired`, and only `light`/`standard`/`full` keys in `byClass`. `rehearsePlan` converts thrown errors to `{ ok: false, error }`.
- `src/ship/trex/repo-plans.ts` `loadRepoRunPlan` never throws: missing files give `plan-missing`, other read failures `plan-unreadable`, malformed content `plan-malformed`. `resolveTrexHost` prefers injected host, injected transport, then `REALM_SOCKET`; a set-but-unusable socket returns its failure without reaching the runner rung. The runner rung additionally requires the enablement flag, `GITHUB_ACTIONS=true`, `RUNNER_ENVIRONMENT=github-hosted`, and a provenance verdict within a 60s deadline.
- `src/ship/trex/reproduce.ts` `runRepro` returns early with `reproduced: false` when the `trex` stage toggle is disabled, sizes the lease from summed step timeouts plus the longest step capped at `MAX_REPRO_LEASE_MS`, heartbeats between steps, and always yields the handle in `finally`. `reproduced` requires every step to exit 0, not time out, and have no missing artifacts. `evidenceComments` emits one summary for unreproduced reports and one comment per step otherwise.

## Connections

- `src/ship/trex/ladder.ts`, `src/ship/trex/realm-host.ts`, and `src/ship/trex/reproduce.ts` depend on the types and `SandboxError` from `src/ship/trex/host.ts`; `src/ship/trex/reproduce.ts` also uses `src/ship/trex/plans.ts`.
- `src/ship/trex/repo-plans.ts` depends on `src/ship/trex/plans.ts`, `src/ship/trex/realm-host.ts`, `src/ship/trex/runner-host.ts`, `src/ship/trex/runner-provenance.ts`, `../../redact.ts`, and `../../shared.ts`.
- `src/ship/trex/plans.ts` imports `RiskTier` from `../../review/policy.ts`; `src/ship/trex/reproduce.ts` imports stage toggles from `../stage-toggles.ts` and types from `../findings.ts` and `../types.ts`.

## Review notes

- Check slot/token/expiry changes against both hosts in parallel: boundary `now == expiresAt`, token mismatch, `kill` versus `yield`, and Realm `maybeDown` firing only when the last handle for a workdir leaves.
- Check any `maxBytes` change for character-versus-byte semantics, since truncation uses string `slice`.
- In `src/ship/trex/ladder.ts`, verify clock handling in `killSwitch`, which catches clock errors and reuses the last reading, separately from the fail-closed `checkedAt` used elsewhere.
- In `src/ship/trex/realm-host.ts`, verify `whenIdle` surfaces tracked `down` failures, `ensureUp` waits for in-flight `down`, and the local timeout race does not cancel the transport call itself.
- In `src/ship/trex/repo-plans.ts`, verify resolution ordering, especially that socket failure blocks the runner rung and provenance timeout returns an unverified verdict rather than throwing.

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
