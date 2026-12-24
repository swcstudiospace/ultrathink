<!-- openwiki:v1 {"module":"services/ultrathink/chaos/pipeline","sourcesHash":"2a1645674ab118e987664e9909a5e197b6785f63e772438c41fc47380c062c28","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/ultrathink/chaos/pipeline/drive.ts","services/ultrathink/chaos/pipeline/gate-shim.ts","services/ultrathink/chaos/pipeline/gate.ts","services/ultrathink/chaos/pipeline/oracle.ts","services/ultrathink/chaos/pipeline/pressure.ts","services/ultrathink/chaos/pipeline/provider.ts","services/ultrathink/chaos/pipeline/run.ts","services/ultrathink/chaos/pipeline/scenario.ts","services/ultrathink/chaos/pipeline/stall.ts"]} -->
# services/ultrathink/chaos/pipeline

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is a chaos harness that drives concurrent prompts through the real pipeline with scripted provider faults and optional host pressure, then judges terminal state, persisted state, resource use, and recovery against invariants.

## Interface

- `services/ultrathink/chaos/pipeline/run.ts`: `runPipeline(scenario, deps)` is the top-level entry; it also exports `baselineFromHistory` and `heapSlopeKiBPerPrompt` for recovery-baseline and heap-trend calculations. No caller of `runPipeline` is shown in the given source.
- `services/ultrathink/chaos/pipeline/drive.ts`: `runPrompts`, `runProbes`, `expectedPlanned`, `nonceFor`, `scanState`, `defaultWatchdogMs`, `stallBudgetMs`, and `watchdogBudgetMs`, plus `DriveDeps`, `DriveReport`, `PromptOutcome`, and `PromptVerdict`. `run.ts` calls `runPrompts`, `runProbes`, `expectedPlanned`, `stallBudgetMs`, and `watchdogBudgetMs`; `oracle.ts` imports `scanState` and the outcome/report types.
- `services/ultrathink/chaos/pipeline/provider.ts`: `createScriptedProvider`, `createVirtualClock`, and `asCompleteSimple`, plus `Rule`, `Effect`, `CallLog`, `ScriptedProvider`, and `StageName`. `run.ts` creates the provider and clock; `drive.ts` uses `createVirtualClock` and `asCompleteSimple`.
- `services/ultrathink/chaos/pipeline/oracle.ts`: `checkInvariants`, `createJudge`, `snapshotResources`, and `median`, plus `OracleContext` and `ResourceSnapshot`. `run.ts` calls all four.
- `services/ultrathink/chaos/pipeline/scenario.ts`: `parseScenario`, `parseScenarios`, `INVARIANT_IDS`, `Scenario`, and `InvariantId`. No caller is shown in the given source.
- `services/ultrathink/chaos/pipeline/gate.ts`: `createCallGate`, `claimAttempt`, `readGateSettings`, `GATE_DIR_ENV`, `GATE_REFUSAL`, `CallGate`, and `GateSettings`. `run.ts` creates/installs the gate; `services/ultrathink/chaos/pipeline/gate-shim.ts` is an executable entry that calls `readGateSettings` and `claimAttempt` when `import.meta.main`.
- `services/ultrathink/chaos/pipeline/pressure.ts`: `startPressure` and `runPressureCommand`, plus `PressureSpec` and `Pressure`. `run.ts` uses `startPressure` via a seam.
- `services/ultrathink/chaos/pipeline/stall.ts`: `startStallMonitor` and `StallInfo`; `drive.ts` starts it inside `runPrompts`.

## Contracts

- `drive.ts:drivePrompt` returns a `PromptOutcome` rather than propagating exceptions from the flight: abort-shaped throws become `terminal: "aborted"`, other throws become a truncated `error` string. A prompt is short-circuited as `skipped:max-calls` when `provider.capped()` or `gate.refused()` is already true.
- Each prompt gets its own `mkdtempSync` state and scratch directories, both removed with `rmSync(..., {force: true})` before return; `scanState` counts files/bytes, unparsable `*.json`, and `*.lock`/`*.tmp` leftovers before removal. `expectedPlanned` excludes `empty`/`whitespace` cycle kinds and blank corpus entries.
- `drive.ts:runPrompts` bounds concurrency by `scenario.prompts.concurrency`, routes an evenly-spread subset to the Omp path (`ompIndexes`), applies per-prompt watchdog aborts (`ceiling`) and stall-monitor aborts (`stalled`), and yields one macrotask turn per prompt. With `judge` and `compact`, it deletes `record`/`specXml`, clears `context`/`rows`/`expected`, and keeps only `verdict`.
- `provider.ts` classifies stage from payload text (`<​candidates>` before `current_node`), extracts `pl-<​seed>-<​6 digits>` nonces, selects the first matching `Rule` with remaining `count`, records every call in `CallLog`, and refuses before invoking an inner completer once `maxCalls` is reached. `createVirtualClock.sleep` advances time only when its `setImmediate` fires and rejects on abort.
- `gate.ts:claimAttempt` creates `slot-<​n>` files with exclusive `wx`; when all slots exist it writes `refused` and returns false. `readGateSettings` throws unless `cap` is a non-negative safe integer and `bin` is a non-empty string. `gate-shim.ts` exits `2` when `GATE_DIR_ENV` is missing or settings/claim throw, exits `1` on refusal, otherwise spawns the real binary inheriting stdio and forwards `SIGTERM`/`SIGINT`/`SIGHUP`.
- `scenario.ts` rejects unknown keys at every level; wrong shapes throw `TypeError`, out-of-range values throw `RangeError`, messages are prefixed with `source` and name field paths. `parseScenarios` reads `*.json` in filename order and rejects duplicate `id`s.
- `oracle.ts:checkInvariants` emits one result per requested invariant in `INVARIANT_IDS` order: `terminal`, `original`, `uplift`, `degraded`, `cot`, `isolation`, `resources`, `recovery`, `persisted`, `calls`. `pressure.ts:startPressure` throws `RangeError` for non-integer/out-of-range `workers`/`memMB`; `runPressureCommand` returns `2` when achieved CPU ratio is below `floor`. `stall.ts` fires only when inflight > 0, completed and calls are unchanged over at least `stallMs`, and CPU advanced under 1% of the window.

## Connections

- Pipeline under test: `../../../../src/claude/hook.ts` (`runPromptSubmit`), `../../../../src/claude/state.ts` (`readSession`, `sessionPath`), `../../../../src/host/plan.ts` (`planPrompt`), `../../../../src/host/omp.ts` (`createNativeEnginePlanner`), `../../../../src/think/pipeline.ts` (`runThink`), and `../../../../src/resilience/throttle.ts`/`sleep.ts`.
- Judgement inputs: `../../../../src/track/plan.ts`, `../../../../src/think/types.ts`, `../../../../src/types.ts`, `../../../../src/uplift/xml.ts`, plus sibling `../history.ts`, `../run.ts`, `../score.ts`, and `../json-file.ts`.
- Platform: `node:fs`, `node:os`, `node:path`, `node:url`, `process.cpuUsage`/`memoryUsage`, `Bun.gc`, `Bun.spawn`, and `Worker`/`SharedArrayBuffer`/`Atomics` in `pressure.ts`.

## Review notes

- Check nonce changes against `NONCE_TOKEN` handling in `oracle.ts`, `NONCE` matching in `provider.ts`, and the fixed-width guarantee in `nonceFor`; clipped-nonces and cross-prompt leak checks depend on it.
- Check `classify` ordering in `provider.ts` before changing payload shapes, and `budgets` in `oracle.ts` before changing retry, node-count, or `TOT_BRANCHES` behaviour.
- Check `configFor` in `drive.ts` and `run.ts` together: teach/decisions/track are disabled in code, scenario overrides map to `claude.concurrency`, `think.minNodes`/`think.maxNodes`, and `hitl`, and the gate rewrites `config.claude.bin` only on the Omp path.
- Check real-path gating in `run.ts:guardReal` and `gate.ts`: both `--provider real` request and `ULTRATHINK_CHAOS_REAL=1` are required, `stress`/`spike` are refused, and a capped run drops the `recovery` invariant and omits `expectedPlanned`.
- Check any change to watchdog/stall defaults (`defaultWatchdogMs`, `stallBudgetMs`, `startStallMonitor`) against the separate `ceiling` versus `stalled` abort accounting in `run.ts:countStatuses`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`

## Files

- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/gate-shim.ts`
- `services/ultrathink/chaos/pipeline/gate.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/chaos/pipeline/pressure.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/chaos/pipeline/scenario.ts`
- `services/ultrathink/chaos/pipeline/stall.ts`
