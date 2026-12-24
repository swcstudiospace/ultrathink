<!-- openwiki:v1 {"module":"src/ship/trex (1/4)","sourcesHash":"ccb710a4ee20d6a4cd4449bc3d3132f98fd7dad0e8d273d1549834ac8eda801f","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/host.ts","src/ship/trex/interpreter.test.helpers.ts","src/ship/trex/ladder.ts","src/ship/trex/plans.ts","src/ship/trex/realm-host.ts","src/ship/trex/repo-plans.ts","src/ship/trex/reproduce.ts"]} -->
# src/ship/trex (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the TREX sandbox lifecycle, per-repo run plans, degradation and budget policy, and reproduction evidence used before findings are posted.

## Interface

`src/ship/trex/host.ts` exports `SandboxHost`, `SandboxLimits`, `SandboxHandle`, `SandboxRunResult`, `AcquireOptions`, `RunOptions`, `SandboxClock`, `SandboxError`/`SandboxErrorKind`, and `createEchoSandboxHost(options?: EchoHostOptions)`, an in-memory `SandboxHost` whose `run` delegates to an optional scripted `onRun`. `src/ship/trex/realm-host.ts` exports `createRealmSandboxHost(options: RealmHostOptions): RealmSandboxHost` (adding `whenIdle()`), `createRealmTransportFromClient(clientForWorkdir, options?)`, `RealmTransport`, `RealmDaemonClientLike`, `RealmExecOutcome`, `RealmUnavailableError`, and constants `REALM_TOOL_CALL_TIMEOUT_MS` (30_000) and `REALM_EXEC_RUNNER_TIMEOUT_MS` (28_000). `src/ship/trex/ladder.ts` exports `createLadder(options: LadderOptions): Ladder`, `LADDER_LEVELS`, `LadderError`, and the `LadderLedger`, `LadderEvent`, `LadderSnapshot`, `LadderReservation`, and `KillSwitchResult` types; `Ladder` provides `level`, `snapshot`, `degrade`, `acquire`, `reserveBudget`, `settleBudget`, `abandonBudget`, and `killSwitch`. `src/ship/trex/plans.ts` exports `PR_CLASSES`, `prClassForTier(tier)`, `parseRunPlan(input)`, `stepsForClass(plan, cls)`, `dryRun(plan, cls)`, `rehearsePlan(input)`, and `RunPlanError`. `src/ship/trex/repo-plans.ts` exports `loadRepoRunPlan(cwd, seams?)`, `fsArtifactChecker(workdir, paths)`, and `resolveTrexHost(env, seams?)`. `src/ship/trex/reproduce.ts` exports `runRepro(plan, host, workdir, options)`, `evidenceComments(report, findingId?)`, `EVIDENCE_EXCERPT_CHARS` (2_000), and the `ReproReport`/`ReproStep`/`EvidenceComment` types. `src/ship/trex/interpreter.test.helpers.ts` exports `useReadOnlyInterpreter()`, returning `{path, restore}`. Within this source, `ladder.ts` calls `host.acquire`/`liveHandles`/`killAll`, `reproduce.ts` calls `dryRun`/`stepsForClass` and `host.acquire`/`run`/`yield`, and `repo-plans.ts` calls `rehearsePlan`, `createRealmSandboxHost`, `createRealmTransportFromClient`, and `createRunnerSandboxHost`.

## Contracts

In both hosts, `acquire` rejects an empty `workdir` (`bad-limits`), a non-finite clock (`bad-clock`), and a non-positive or non-finite lease (`bad-limits`); slot counts must be positive integers, defaulting to 2 slots and 60_000 ms. Handles are validated by slot plus token: mismatched, killed, or absent records throw `unknown-handle`, and `now >= expiresAt` deletes the record and throws `expired`. `acquire` sweeps expired leases, picks the lowest free slot, and on exhaustion throws `no-slots` with `retryAfterMs = max(earliestExpiry - now, 0)`. `run` rejects empty or non-string commands and non-positive `timeoutMs`/`maxBytes` (`bad-command`), validates the handle, and slices `stdout`/`stderr` to `maxBytes` when set. `yield` and `kill` are silent no-ops for unknown tokens; `killAll` clears all records and returns the prior count. In `realm-host.ts`, `run` uses the stored record's `workdir`, lazily issues one tracked `up` per workdir, races `exec` against `timeoutMs` (mapping timeout and `TOOL_TIMEOUT` refusals to `{exitCode: null, timedOut: true}`), throws `transport` for other refusals or malformed outcomes, and releases trigger a tracked `down` only when the last handle for an upped workdir leaves; `whenIdle` awaits tracked work and re-throws the first recorded `down` failure as `transport`. `plans.ts` requires `owner/name` repos, 1–32 steps with non-empty string commands, finite positive timeouts/bytes, a boolean `rehearsalRequired`, and rejects unknown `byClass` keys. `ladder.ts` validates host/ledger shape and caps at construction; `degrade` only moves down (`full` → `targeted-tests-only` → `static-only`), same-level calls return the last event without appending, and `acquire` at cap degrades one step and throws `over-cap` without calling `host.acquire`. `reserveBudget` checks headroom and ceiling-shaped ledger errors (`run_token_ceiling`/`daily_token_ceiling` or `CeilingError`), degrading to `static-only` on breach; `settleBudget`/`abandonBudget` reject unknown reservation ids. `killSwitch` is idempotent, sets `static-only`, and proceeds even if the clock read fails, falling back to the last good timestamp or 0. `repo-plans.ts` never throws from `loadRepoRunPlan`: absent files give `plan-missing`, other read/parse/validation failures give `plan-unreadable:`/`plan-malformed:` reasons truncated via `short()`. `reproduce.ts` returns `reproduced: false` with empty steps when the `trex` stage toggle is disabled, always yields its handle in `finally`, and sets `reproduced` only when every step exits 0, does not time out, and has no missing artifacts; the default `artifactChecker` returns `[]`.

## Connections

`ladder.ts` and `realm-host.ts` depend on types and `SandboxError` from `src/ship/trex/host.ts`; `realm-host.ts` also uses `isRecord` from `src/shared.ts`. `plans.ts` imports `RiskTier` from `src/review/policy.ts`. `repo-plans.ts` imports `node:fs`/`node:path`, `redactSecrets` from `src/redact.ts`, `isRecord` from `src/shared.ts`, and `createRunnerSandboxHost` from `src/ship/trex/runner-host.ts`, and dynamically imports `../../daemon/client.ts` for `connectDaemon`/`selectionOf` when present. `reproduce.ts` imports from `src/ship/trex/plans.ts`, `src/ship/trex/host.ts`, `src/ship/stage-toggles.ts`, `src/ship/findings.ts`, and `src/ship/types.ts`. `interpreter.test.helpers.ts` uses `node:fs`, `node:os`, and `node:path` to copy `process.execPath` into a temp directory, chmod it `0o555`, and redefine `process.execPath` until `restore()`.

## Review notes

Check that any new host preserves slot-plus-token validation, expiry sweeping on `acquire`/`liveHandles`, and the stored-workdir behaviour in `realm-host.ts` `run`. Check clock handling: most paths throw `bad-clock` on non-finite values, while `killSwitch` deliberately catches that failure. Check `ladder.ts` cap and budget paths degrade exactly one step (or to `static-only` for budget/kill) and never acquire after `killed` or at `static-only`, while `settleBudget`/`abandonBudget` remain callable after a kill. Check `resolveTrexHost` ordering: injected host, injected transport, `REALM_SOCKET` (whose failure is returned rather than falling through to the runner rung), then the runner host only when `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT`, and `ULTRATHINK_TREX_RUNNER_HOST` all match. Check output bounds (`maxBytes`, `EVIDENCE_EXCERPT_CHARS`) and that `evidenceComments` escapes backticks, newlines, and fence runs in repo, command, and output text.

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
