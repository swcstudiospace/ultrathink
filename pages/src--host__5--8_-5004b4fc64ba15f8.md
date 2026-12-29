<!-- openwiki:v1 {"module":"src/host (5/8)","sourcesHash":"6b356a6e6c7a79da7f13407ca8ae159867f415167ed24b92ccca06927154b20f","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/host/omp-test.helpers.ts","src/host/omp-ui.ts"]} -->
# src/host (5/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides test doubles for exercising the OMP host extension and the state store and renderer for its terminal status bar and live graph panel.

## Interface

- `src/host/omp-test.helpers.ts` exports `setup`, `tuiCtx`, `controlled`, `flush`, `isolatedPlanEnv`, `quietConfig`, `fakeModel`, `fakeRuntime`, `recorder`, `reply`, `planReply`, `userText`, `stageAnswer`, and `runChildLifetimeScenario`, plus types `OmpTestHarness`, `HandoffOrder`, and `ChildHandoffProof`. `setup` constructs a fake `ExtensionAPI`, invokes `createOmpExtension` from `src/host/omp.ts`, and returns recorded `sent`, `renderers`, `renderFns`, `commands`, `userMessages`, and `notices` with `run`, `emit`, and `command` drivers.
- `src/host/omp-ui.ts` exports `LINGER_MS`, types `SubstrateSegment`, `BarState`, `BarStore`, and `TokenSavingsSnapshot`, parsers `parseTokenSavings`, `parseSubstrateStatus`, and `parseRealmStatus`, and factories/renderers `createBarStore`, `renderBarLine`, and `createBarComponent`. `createBarComponent` consumes a `BarStore`, theme, clock, and row count and returns `render`, `invalidate`, and `dispose`.

## Contracts

- In `src/host/omp-test.helpers.ts`, `setup` wraps string-returning planners into `{context}`, defaults `raceMs` to 1000 unless `omitRaceMs` omits the property, fixes `mcp` and `observedVersion: "18.19.0"` before spreading `extra` last, and uses `quietConfig`, which clears decision points and disables teach and track before applying an optional patch. `controlled` counts planner calls and leaves resolution to the returned resolver; `flush` yields five microtask turns.
- `fakeRuntime` resolves `provider/id` specs or configured aliases and records every `resolve` spec and every `modelRegistry.resolver` invocation. `recorder` records each native call before delegating to its answer function. `stageAnswer` classifies payloads in order by `<​user_request>`, `<​ISSUES>`, leading `<​spec>`, `<​candidates>`, `current_node`, otherwise returning a six-node graph fixture.
- `runChildLifetimeScenario` in `src/host/omp-test.helpers.ts` spawns a generated child with `Bun.spawn`, drains stdout and stderr concurrently, kills on a 90-second watchdog, removes its temporary root in `finally`, and throws on timeout, non-zero exit, missing `SCENARIO-RESULT`, or malformed numeric and handoff fields.
- In `src/host/omp-ui.ts`, all three parsers return `undefined` on invalid input. `parseTokenSavings` requires `v: 1`, a session id of length 1–128 without `/`, non-negative integer counts, `savedTokens =[redacted] baselineTokens - currentTokens`, at most 200 valid points, and rejects snapshots when a present optional performance field is not a safe integer in range. `parseSubstrateStatus` requires `v: 1`, enumerated state/usage, `observed <​= known`, plane counts summing to `total`, and consistency between `planesDown` and `planes.down`; it truncates `updatedAt` to 8 and `reason` to 40 non-control code points. `parseRealmStatus` requires `v: 1`, a non-empty state after stripping control characters to 24 code points, and boolean-or-absent `stale`.
- `createBarStore` starts idle; `begin` resets stages and planning fields while preserving engine, MCP, last, substrate, realm, savings, and live session id. `apply` handles `begin`, `stage`, `graph`, `node`, `track`, `issue`, `activity`, and `end`; `activity` is a no-op and `issue` mutates only when a model exists. Listener exceptions are caught during notification. `setSavings` ignores unparseable snapshots; `setLiveSession` ignores invalid or unchanged ids. `delivered` converts still-running graph nodes to `fallback`.
- `renderBarLine` returns `""` for `width <​= 0`, otherwise drops savings stability fields, then TTFT, then turn time, then a leading spinner token, then trailing segments down to a minimum of two segments while planning or one otherwise, and finally truncates to width. `createBarComponent` shows the graph panel while planning or within `LINGER_MS` after delivery, clamps panel rows between 6 and 24 at 45% of terminal rows, caches unchanged row arrays, and empties the panel if `renderGraph` throws.

## Connections

- `src/host/omp-test.helpers.ts` depends on types from `@​oh-my-pi/pi-ai`, Node `path`, `fs`, `os`, and `url`, `UPLIFT` from `src/test.helpers.ts`, `defaultConfig` and `UltrathinkConfig` from `src/config.ts`, and `createOmpExtension` with its runtime/planner types from `src/host/omp.ts`. Its generated child source also imports `src/host/plan.ts`, `src/host/progress.ts`, and `src/claude/state.ts` by constructed paths.
- `src/host/omp-ui.ts` depends on `src/host/omp-graph.ts` for graph rendering, `src/host/omp-paint.ts` for painting and width measurement, `ModelResolution` from `src/host/engine.ts`, `ProgressEvent` and `StageName` from `src/host/progress.ts`, and `PlanView` and `projectResolution` from `src/host/view.ts`.

## Review notes

- Check parser changes against every rendered consumer of `BarState`: new fields must survive `begin`, `delivered`, session filtering in `shownSavings`, and the ordered segment-dropping in `renderBarLine`.
- Check `apply` event handling for state left stale across plannings, especially `model`, `resolution`, `graph.done` capping, and issue attachment in `attachIssue` when node or step ids repeat.
- Check `stageAnswer` ordering before adding payload markers, since earlier substring matches shadow later ones, and check `setup` spread order before changing defaults, since `extra` overrides earlier options.
- Check `childLifetimeSource` as generated code: renamed exports, moved files, or changed timer, session, tracker, or delivery behaviour can break the child without breaking the parent helpers.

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
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/stdio/main.ts`

## Files

- `src/host/omp-test.helpers.ts`
- `src/host/omp-ui.ts`
