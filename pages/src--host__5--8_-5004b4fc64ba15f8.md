<!-- openwiki:v1 {"module":"src/host (5/8)","sourcesHash":"aee6dcad3424f826f346875ce0cd0ec329a976b9fb3144843572c4beaf73a292","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/host/omp-test.helpers.ts","src/host/omp-ui.ts"]} -->
# src/host (5/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides test doubles for the OMP host extension and the state, parsing, and rendering behind its planning status bar.

## Interface

In `src/host/omp-test.helpers.ts`, `setup` builds an in-memory `ExtensionAPI`, invokes `createOmpExtension`, and returns the exported `OmpTestHarness`: `run`, `sent`, `emit`, `renderers`, `renderFns`, `commands`, `command`, `userMessages`, and `notices`. `emit` dispatches to registered handlers in registration order and returns the last handler's result; `run` invokes the first `before_agent_start` handler; `command` invokes a registered command with a notification-recording `ui`.

Also exported are `tuiCtx`, `controlled`, `flush`, `isolatedPlanEnv`, `quietConfig`, `fakeModel`, `fakeRuntime`, `recorder`, `reply`, `planReply`, `userText`, `stageAnswer`, `runChildLifetimeScenario`, and the types `HandoffOrder` and `ChildHandoffProof`. Generated child code inside `runChildLifetimeScenario` calls `setup`, `fakeModel`, `fakeRuntime`, `recorder`, `reply`, `stageAnswer`, `userText`, `isolatedPlanEnv`, and `quietConfig`.

In `src/host/omp-ui.ts`, exports are `LINGER_MS`, `SubstrateSegment`, `BarState`, `BarStore`, `TokenSavingsSnapshot`, `parseTokenSavings`, `parseSubstrateStatus`, `parseRealmStatus`, `createBarStore`, `renderBarLine`, and `createBarComponent`. `createBarComponent` calls `renderBarLine` and `renderGraph`; `createBarStore().setSavings` calls `parseTokenSavings`.

## Contracts

`setup` converts string-returning planners to `{ context }`, defaults `raceMs` to 1000 unless `omitRaceMs` is true, supplies a fixed MCP readiness function and `quietConfig()`, and lets `extra` override factory options. `quietConfig` empties decision points and disables teach and track before applying an optional patch. `flush` awaits five microtask turns. `isolatedPlanEnv` returns only the listed environment keys for a given root.

`stageAnswer` classifies payloads in a fixed order: `<​user_request>` or `<​ISSUES>` as uplift, leading `<​spec>` as clarify, `<​candidates>` or `current_node` as fill, otherwise a six-node graph. `runChildLifetimeScenario` spawns a child with `Bun.spawn`, drains both pipes while awaiting exit, kills the child on a 90-second watchdog or incomplete exit, removes its temp root in `finally`, and throws on timeout, nonzero exit, missing or malformed `SCENARIO-RESULT`, and missing, malformed, or order-mismatched handoff proof.

The `src/host/omp-ui.ts` parsers return `undefined` on invalid input and wrap parsing in `try/catch`. `parseTokenSavings` requires version 1, a 1–128 character session ID without `/`, non-negative integer counts, `savedTokens =[redacted] baselineTokens - currentTokens`, at most 200 points each satisfying the same equality, and rejects a snapshot when a present optional performance field is not a safe integer in range. `parseSubstrateStatus` requires version 1, enumerated state and usage, coverage with `observed <​= known` or null, `planesDown` null or a count, and truncates `updatedAt` and `reason` to 8 and 40 non-control code points. `parseRealmStatus` requires version 1, a non-empty state, boolean `stale` when present, and a non-empty cleaned state truncated to 24 code points.

`createBarStore` notifies listeners inside individual `try/catch` blocks, `subscribe` returns a remover, `setSavings` ignores unparsable snapshots, `setLiveSession` ignores invalid or unchanged IDs, and `delivered` rewrites still-`running` graph nodes to `fallback`. `renderBarLine` returns `""` for `width <​= 0`, drops trailing segments down to a minimum of two for planning and one otherwise, conditionally drops stability, TTFT, and turn-time chip parts when the protected span overflows, and truncates the final band to width. `createBarComponent` returns a cached array when rows are unchanged, and a `renderGraph` exception yields an empty panel while the bar line still renders.

## Connections

`src/host/omp-test.helpers.ts` imports types and `createOmpExtension` from `src/host/omp.ts`, `defaultConfig` and `UltrathinkConfig` from `src/config.ts`, `UPLIFT` from `src/test.helpers.ts`, types from `@​oh-my-pi/pi-ai`, and Node `path`, `fs`, `os`, and `url` modules. Its generated child imports the real `src/host/omp.ts`, `src/host/plan.ts`, `src/host/progress.ts`, `src/config.ts`, and `src/claude/state.ts` by absolute path.

`src/host/omp-ui.ts` imports `renderGraph`, `NODE_STAGGER_MS`, and graph types from `src/host/omp-graph.ts`; `paint`, `formatElapsed`, `truncateToWidth`, and `visibleWidth` from `src/host/omp-paint.ts`; `ModelResolution` from `src/host/engine.ts`; `ProgressEvent` and `StageName` from `src/host/progress.ts`; and `PlanView` and `projectResolution` from `src/host/view.ts`.

## Review notes

When changing `src/host/omp-test.helpers.ts`, check planner wrapping, the `omitRaceMs` absence behaviour, handler and command registration order, `ctx`/`ui` merging in `command`, stage classification precedence, child watchdog and cleanup paths, and every malformed-result branch in `runChildLifetimeScenario`.

When changing `src/host/omp-ui.ts`, check parser rejection of present-but-invalid optional fields, session gating in `shownSavings`, state preservation in `begin`, node status transitions in `apply` and `delivered`, segment-drop order in `renderBarLine` at narrow widths, cache invalidation in `createBarComponent`, and the `LINGER_MS` boundary in both `animating` and panel visibility.

<!-- openwiki:generated -->

## Used by

- `conformance/omp-subject.ts`
- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/discovery-manifest.helpers.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/standalone-smoke.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`

## Files

- `src/host/omp-test.helpers.ts`
- `src/host/omp-ui.ts`
