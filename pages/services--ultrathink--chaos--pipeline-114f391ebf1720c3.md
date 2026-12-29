<!-- openwiki:v1 {"module":"services/ultrathink/chaos/pipeline","sourcesHash":"13512103b8166be028252bd5663b01f1236816fd093a4dbd623d6cd94bd38cfe","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["services/ultrathink/chaos/pipeline/drive.ts","services/ultrathink/chaos/pipeline/gate-shim.ts","services/ultrathink/chaos/pipeline/gate.ts","services/ultrathink/chaos/pipeline/oracle.ts","services/ultrathink/chaos/pipeline/pressure.ts","services/ultrathink/chaos/pipeline/provider.ts","services/ultrathink/chaos/pipeline/run.ts","services/ultrathink/chaos/pipeline/scenario.ts","services/ultrathink/chaos/pipeline/stall.ts"]} -->
# services/ultrathink/chaos/pipeline

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is a chaos harness that drives batches of scripted or live prompts through the real planning pipeline under injected faults, concurrency, timers, and resource pressure, then judges each run against explicit invariants.

## Interface

`services/ultrathink/chaos/pipeline/run.ts` exports `runPipeline`, `baselineFromHistory`, and `heapSlopeKiBPerPrompt`; `runPipeline` is the run-level entry that builds the provider, pressure, gate, judge, drive, probes, oracle check, scoring, and history record. `services/ultrathink/chaos/pipeline/drive.ts` exports `runPrompts`, `runProbes`, `expectedPlanned`, `scanState`, `nonceFor`, `defaultWatchdogMs`, `stallBudgetMs`, `watchdogBudgetMs`, `PromptVerdict`, `PromptOutcome`, `DriveReport`, and `DriveDeps`; `runPipeline` calls `runPrompts` and `runProbes`, while the oracle consumes their outcomes. `services/ultrathink/chaos/pipeline/provider.ts` exports `createScriptedProvider`, `createVirtualClock`, `asCompleteSimple`, `StageName`, `Effect`, `Rule`, `CallLog`, and `ScriptedProvider`; the driver supplies its `complete` or wrapped completer to the hook, Omp planner, and engine-selector paths. `services/ultrathink/chaos/pipeline/oracle.ts` exports `createJudge`, `checkInvariants`, `snapshotResources`, `median`, `ResourceSnapshot`, and `OracleContext`; `runPipeline` uses `createJudge` during the drive and `checkInvariants` afterward. `services/ultrathink/chaos/pipeline/scenario.ts` exports `INVARIANT_IDS`, `InvariantId`, `Scenario`, `parseScenario`, and `parseScenarios`. `services/ultrathink/chaos/pipeline/gate.ts` exports `GATE_DIR_ENV`, `GATE_REFUSAL`, `GateSettings`, `CallGate`, `claimAttempt`, `readGateSettings`, and `createCallGate`; `services/ultrathink/chaos/pipeline/gate-shim.ts` is an executable shim with no exported interface shown. `services/ultrathink/chaos/pipeline/stall.ts` exports `StallInfo` and `startStallMonitor`, and `services/ultrathink/chaos/pipeline/pressure.ts` exports `PressureSpec`, `Pressure`, `startPressure`, and `runPressureCommand`.

## Contracts

`drivePrompt` in `services/ultrathink/chaos/pipeline/drive.ts` converts failures into a `PromptOutcome` rather than throwing for that prompt: abort-shaped failures become `aborted`, other throws become a truncated `error`, provider-cap or gate-refusal prechecks become `skipped:max-calls`, and planned or skipped terminal values are derived from the hook, Omp planner, or engine-selector result. Each driven prompt gets its own nonce, session id, state directory, and scratch directory; the state directory is scanned with `scanState` before both temporary directories are removed recursively. The per-prompt watchdog aborts with `ceiling` after `watchdogMs`, while the stall monitor aborts all inflight prompts with `stalled` only when unfinished prompts exist and, over at least `stallMs`, completed count and provider-call count are unchanged and CPU use is under 1% of the window. `expectedPlanned` excludes `empty`, `whitespace`, and blank corpus entries.

The provider in `services/ultrathink/chaos/pipeline/provider.ts` classifies stage from payload content, takes the first matching rule with remaining budget, decrements that budget, records a `CallLog`, and defaults to an `ok` effect when no rule matches. `maxCalls` refusal is recorded before an inner completer is reached; `quiesce` zeroes remaining rule budgets; `hang` remains pending unless an abort signal rejects it. `createVirtualClock` advances only through its injected sleep. The oracle in `services/ultrathink/chaos/pipeline/oracle.ts` enforces per-invariant findings for terminal state, original text preservation, uplift honesty, degraded naming, chain-of-thought shape, nonce isolation, resources, recovery, persisted state, and call budgets; a precomputed `verdict` is reused when present, otherwise a judge is built from the report calls. The gate in `services/ultrathink/chaos/pipeline/gate.ts` claims numbered slot files with exclusive creation, writes a refusal marker after the cap is exhausted, validates settings shape in `readGateSettings`, and the shim exits `2` when the gate directory or settings cannot be used, exits `1` on refusal, and otherwise spawns the real binary with inherited streams. Scenario parsing rejects unknown fields, distinguishes `TypeError` for wrong shapes from `RangeError` for out-of-range values, prefixes errors with the source, and rejects duplicate scenario ids. Pressure validation throws `RangeError` for non-integer or out-of-range worker, memory, and command values; `startPressure` terminates partially started workers and revokes the Blob URL when spawning fails partway, and `stop` clears the sampler, signals workers, terminates them, revokes the Blob URL, and drops ballast.

## Connections

The module depends on pipeline code outside itself through imports from `src/claude/hook.ts`, `src/claude/state.ts`, `src/config.ts`, `src/host/engine.ts`, `src/host/omp.ts`, `src/host/plan.ts`, `src/host/types.ts`, `src/resilience/throttle.ts`, `src/resilience/sleep.ts`, `src/shared.ts`, `src/think/pipeline.ts`, `src/track/gateway.ts`, `src/track/plan.ts`, `src/think/types.ts`, `src/types.ts`, and `src/uplift/xml.ts`. It also uses sibling chaos files `history.ts`, `run.ts`, `score.ts`, and `json-file.ts`. Within the module, `run.ts` wires `scenario.ts`, `provider.ts`, `drive.ts`, `oracle.ts`, `gate.ts`, and `pressure.ts`; `drive.ts` wires `provider.ts`, `gate.ts`, `scenario.ts`, and `stall.ts`. Runtime dependencies shown include Node filesystem, OS, path, and URL modules plus Bun-specific APIs such as `Bun.spawn`, `Bun.gc`, Worker construction from a Blob URL, `SharedArrayBuffer`, and `Atomics`.

## Review notes

Check that changes to nonce generation preserve fixed-width `pl-<​seed>-<​6 digit index>` values, because isolation and foreign-token logic rely on clipped nonces not colliding with another prompt’s nonce. Check that `defaultWatchdogMs`, `watchdogBudgetMs`, and `stallBudgetMs` keep the ceiling distinct from the stall detector, and that the driver still yields a timer turn between prompts. Check that any change to compaction in `runPrompts` still leaves the fields the oracle needs either in the retained outcome or in `verdict`. Check call-budget changes against the stage budgets in `services/ultrathink/chaos/pipeline/oracle.ts`, especially the Omp native-attempt multiplier and fill budget formula. Check gate changes at the request boundary, not around `engine.complete`, because retries inside one engine call must still consume slots; also check shim signal forwarding and settings validation. Check scenario parser key lists whenever `Scenario`, `Rule`, `Effect`, prompts, pressure, or config fields change, because unknown-field rejection is explicit. Check pressure cleanup on both spawn failure and normal stop, and check stall-monitor sampling so progress in completed prompts, provider calls, or CPU still prevents a stall decision.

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
