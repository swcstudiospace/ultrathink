<!-- openwiki:v1 {"module":"src/ship/trex (1/4)","sourcesHash":"439442a0c6248bf36f07f86574230e02fcec3713938d169016d9e7e456ccd348","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/trex/host.ts","src/ship/trex/interpreter.test.helpers.ts","src/ship/trex/ladder.ts","src/ship/trex/plans.ts","src/ship/trex/realm-host.ts","src/ship/trex/repo-plans.ts","src/ship/trex/reproduce.ts"]} -->
# src/ship/trex (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the TREX sandbox lifecycle, test and Realm hosts, degradation and budget policy, per-repo run plans, host resolution, and reproduction reporting under `src/ship/trex`.

## Interface

- `src/ship/trex/host.ts` exports `SandboxLimits`, `SandboxHandle`, `SandboxRunResult`, `SandboxErrorKind`, `SandboxError`, `SandboxClock`, `AcquireOptions`, `RunOptions`, `SandboxHost`, and `createEchoSandboxHost`. `SandboxHost` provides `acquire`, `heartbeat`, `yield`, `run`, `kill`, `killAll`, and `liveHandles`.
- `src/ship/trex/ladder.ts` exports `LADDER_LEVELS`, `LadderLevel`, `LadderReasonKind`, `LadderEvent`, `LadderSnapshot`, `LadderLedger`, `LadderErrorKind`, `LadderError`, `LadderOptions`, `LadderReservation`, `KillSwitchResult`, `Ladder`, and `createLadder`. `Ladder` provides `level`, `snapshot`, `degrade`, `acquire`, `reserveBudget`, `settleBudget`, `abandonBudget`, and `killSwitch`.
- `src/ship/trex/plans.ts` exports `PR_CLASSES`, `PrClass`, `prClassForTier`, `PlannedStep`, `RepoRunPlan`, `RunPlanErrorKind`, `RunPlanError`, `parseRunPlan`, `stepsForClass`, `dryRun`, and `rehearsePlan`. `prClassForTier` maps `T3` to `full`, `T2` to `standard`, and other tiers to `light`.
- `src/ship/trex/realm-host.ts` exports `REALM_TOOL_CALL_TIMEOUT_MS` (`30_000`), `REALM_EXEC_RUNNER_TIMEOUT_MS` (`28_000`), `RealmUnavailableError`, `RealmExecOutcome`, `RealmTransport`, `RealmDaemonClientLike`, `RealmTransportFromClientOptions`, `createRealmTransportFromClient`, `RealmHostOptions`, `RealmSandboxHost`, and `createRealmSandboxHost`. `RealmSandboxHost` adds `whenIdle()` to `SandboxHost`.
- `src/ship/trex/repo-plans.ts` exports `RepoPlanLoad`, `RepoPlanSeams`, `loadRepoRunPlan`, `fsArtifactChecker`, `TrexHostSeams`, `TrexHostResolution`, and `resolveTrexHost`.
- `src/ship/trex/reproduce.ts` exports `ReproStep`, `ReproReport`, `EvidenceComment`, `ArtifactChecker`, `EVIDENCE_EXCERPT_CHARS` (`2_000`), `RunReproOptions`, `runRepro`, and `evidenceComments`.
- `src/ship/trex/interpreter.test.helpers.ts` exports `useReadOnlyInterpreter`, returning `{ path, restore }`.
- Within the shown sources, `src/ship/trex/ladder.ts` calls the injected `SandboxHost`; `src/ship/trex/repo-plans.ts` calls `rehearsePlan`, `createRealmSandboxHost`, `createRealmTransportFromClient`, and `createRunnerSandboxHost`; `src/ship/trex/reproduce.ts` calls `dryRun`, `stepsForClass`, and host methods.

## Contracts

- Both shown hosts reject non-positive-integer `slots`, non-finite or non-positive lease values, empty `workdir`, non-finite clocks, malformed commands, non-positive `timeoutMs`, and non-positive `maxBytes` where supplied. Handles are matched by slot and token; unknown, killed, or expired handles raise `unknown-handle` or `expired` where the code performs validation. Full slots raise `no-slots` with `retryAfterMs` derived from the earliest expiry.
- `yield`, `kill`, and `killAll` remove local handles in the shown hosts. In `src/ship/trex/realm-host.ts`, `run` uses the stored record's `workdir`, races `transport.exec` against `timeoutMs`, maps refusal code `TOOL_TIMEOUT` to `timedOut: true`, converts other refusals or malformed outcomes to `transport` errors, and slices output to `maxBytes`.
- `src/ship/trex/ladder.ts` starts at `full` and only records non-upgrade transitions through `degrade`. At `static-only`, `acquire` and `reserveBudget` are refused while `settleBudget` and `abandonBudget` remain implemented. `killSwitch` calls `host.killAll()` once; later calls return `alreadyKilled: true` without calling it again. Its timestamp handling catches an invalid current clock and retains the prior reading or `0`.
- Budget reservation checks ledger headroom and ceiling-shaped `reserve` failures, both degrading to `static-only` before throwing `budget-ceiling`. Unknown or already-closed reservation IDs, invalid token counts, invalid attempts, and invalid phases throw `bad-budget` or related `LadderError` kinds.
- `src/ship/trex/plans.ts` accepts 1–32 steps, non-empty string command arrays, positive finite timeouts, positive finite `maxBytes`, boolean `rehearsalRequired`, owner/name-shaped `repo`, and only `light`, `standard`, or `full` keys in `byClass`.
- `src/ship/trex/repo-plans.ts` returns `plan-missing`, `plan-unreadable: ...`, `plan-malformed: ...`, or `plan-loaded` rather than throwing for file-read, JSON-parse, or plan-validation failures in `loadRepoRunPlan`. `resolveTrexHost` tries injected host, injected transport, `REALM_SOCKET`, then the runner rung only when `GITHUB_ACTIONS=true`, `RUNNER_ENVIRONMENT=github-hosted`, and `ULTRATHINK_TREX_RUNNER_HOST=true`. A set-but-unusable socket returns its failure instead of falling through to the runner rung.
- `src/ship/trex/reproduce.ts` yields its handle in a `finally` block. `reproduced` requires at least one step, every `exitCode === 0`, no timeout, and no missing required artifacts. Unreproduced reports produce exactly one summary comment; reproduced reports produce one comment per step.

## Connections

- `src/ship/trex/host.ts` and `src/ship/trex/plans.ts` have no shown runtime imports beyond the type import of `RiskTier` from `../../review/policy.ts` in `plans.ts`.
- `src/ship/trex/ladder.ts` depends on types and `SandboxError` from `src/ship/trex/host.ts`.
- `src/ship/trex/realm-host.ts` depends on `src/ship/trex/host.ts` and `isRecord` from `../../shared.ts`; transports and daemon clients are injected.
- `src/ship/trex/repo-plans.ts` uses Node `node:fs` and `node:path`, `redactSecrets` from `../../redact.ts`, `isRecord` from `../../shared.ts`, plan and Realm modules in this directory, and `createRunnerSandboxHost` from `src/ship/trex/runner-host.ts`, whose source is not shown here.
- `src/ship/trex/reproduce.ts` depends on `src/ship/trex/plans.ts`, `src/ship/trex/host.ts`, `../stage-toggles.ts`, `../findings.ts`, and `../types.ts`.
- `src/ship/trex/interpreter.test.helpers.ts` uses Node `node:fs`, `node:os`, and `node:path`; it copies `process.execPath` into a temporary directory, sets file and directory modes to `0o555`, redefines `process.execPath`, and restores the original path and removes the directory in `restore`.

## Review notes

- Check slot/token matching, expiry sweeps, and whether expired or released workdirs trigger the correct tracked `down` and `whenIdle` behaviour in `src/ship/trex/realm-host.ts`.
- Check any ladder change for upgrade attempts, duplicate same-level events, over-cap degradation, reservation accounting, and repeated `killSwitch` calls.
- Check plan validation limits and class fallback in `stepsForClass`, plus the three-signal runner gate and socket-failure precedence in `resolveTrexHost`.
- Check `runRepro` timeout precedence, artifact checking, excerpt truncation, inline-code and fence escaping, and that disabled-stage handling still returns before acquiring a handle.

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
