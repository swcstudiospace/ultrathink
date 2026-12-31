<!-- openwiki:v1 {"module":"src/host (5/8)","sourcesHash":"5efef1414d4232be1f8f239a313a95c610c502cdea8108a0ed7ff9603327acba","sourceSha":"984a2ae545ea5977e942b4ddcb91885e02391272","sources":["src/host/omp-render.ts","src/host/omp-test.helpers.ts"]} -->
# src/host (5/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module renders Ultrathink custom messages as width-bounded transcript cards for the OMP host and provides fake host and runtime fixtures for exercising that host.

## Interface

- `src/host/omp-render.ts` exports the message-type constants `PLAN_TYPE`, `PENDING_TYPE`, `SYNC_TYPE`, `SHIP_TYPE`, `INSIGHT_TYPE`, `SWARM_TYPE`, `ACTIVITY_TYPE`, `RECALL_TYPE`, and `CHAT_SYNC_TYPE`, plus `ACTIVITY_DELIVERY`, `DOUBLE_UPLIFT_ORDER_LINES`, `activityFallbackLine`, `chatSyncFallbackLine`, `fullPromptSectionRows`, `finalPromptLineCount`, `stageLineCountRows`, `promptAccountingRows`, `dispatchGateRows`, `forceInjectedPromptRows`, `deliveryOutcomeRows`, `forceStopDrainRows`, `orderGateRows`, `raceCheckRows`, and `registerUltrathinkRenderers`.
- `registerUltrathinkRenderers` receives an object with `registerMessageRenderer(type, renderer)` and registers one renderer per type above. Each renderer takes `(message, options, theme)` and returns a `{ render(width) }` component or `undefined`.
- `src/host/omp-test.helpers.ts` exports the `OmpTestHarness` contract and `setup`, which returns `run`, `sent`, `emit`, `renderers`, `renderFns`, `commands`, `command`, `userMessages`, and `notices`. It also exports `tuiCtx`, `controlled`, `flush`, `isolatedPlanEnv`, `quietConfig`, `fakeModel`, `fakeRuntime`, `recorder`, `reply`, `planReply`, `userText`, `stageAnswer`, `runChildLifetimeScenario`, and the `HandoffOrder` and `ChildHandoffProof` types.

## Contracts

- Plan, sync, ship, recall, and chat-sync renderers return `undefined` when `message.details` fail their shape checks: `isPlanView` requires a string `root` and array `nodes`, `waves`, and `clarifications`; sync requires a string `url`; ship requires string `branch` and `base` and numeric `ahead`; recall requires a record; chat-sync requires `isChatSyncView`. Several renderers also wrap construction in `try/catch` and return `undefined` on throw, while the shared `card` component catches frame errors and renders `[]`.
- Insight and swarm details are validated field-by-field. `asInsightCard` and `asSwarmCard` return `undefined` for off-shape top-level data, and the row builders then emit a bounded fallback card. Individual decisions, lessons, and lanes that fail validation are dropped. Closed vocabularies (`INSIGHT_POINTS`, `INSIGHT_OUTCOMES`, `INSIGHT_ACTIONS`, `INSIGHT_STATUSES`, `INSIGHT_KINDS`, `INSIGHT_CAPTURES`, `INSIGHT_TARGETS`, and `DECISIONS_ERROR_KINDS` for errors) reject unlisted strings.
- Numeric fields are constrained: probabilities must be finite and within 0..1, counts must be non-negative integers, and millis/cost/epoch values must be finite, non-negative, and at most `Number.MAX_SAFE_INTEGER`. Absent optional numbers stay absent in rendered rows.
- Row budgets are enforced with explicit omission notices: insight cards cap at 6 compact and 24 expanded rows, swarm cards at 6 and 24 rows with at most 64 lanes considered, chat-sync at 40 rows, activity names at 3 shown, and insight questions at 32 per decision. `frame` truncates every row to the content room, renders unframed below width 8, and `card` caches output per width.
- Expanded plan rows add issue and notion URLs, clarification detail, tracking errors, and the accounting, stage-count, dispatch-gate, force-injected, delivery-outcome, force-stop, order-gate, and race-check sections; `fullPromptSectionRows` and panel rows are appended regardless of expansion. `fullPromptSectionRows` returns `[]` for missing or whitespace-only prompts, strips C0/C1/DEL control characters, and hard-breaks lines at grapheme boundaries. Recall panels without a string `status` are skipped, and a panel whose `renderPanel` call throws is omitted.

## Connections

- `src/host/omp-render.ts` depends on `../decisions/types.ts` for `DECISIONS_ERROR_KINDS` and `formatP`, `../claude/output.ts` for `formatModelSelection`, `../swarm/teams.ts` for swarm DTO types, `./omp-graph.ts` for `renderGraph`, `./omp-insights.ts` for `sanitizeInsightText`, `./activity-notice.ts` for activity notices, `./omp-paint.ts` for painting and width helpers, `./view.ts` for plan and chat-sync views, `../shared.ts` for `isRecord`, and `../recall/panel-render.ts` plus `../recall/turn-panels.ts` for recall panels.
- `src/host/omp-test.helpers.ts` depends on `@​oh-my-pi/pi-ai` types, Node `path`, `fs`, `os`, and `url` modules, `../test.helpers.ts` for `UPLIFT`, `../config.ts` for configuration, and `./omp.ts` for `createOmpExtension` and its types. `setup` constructs a stub `ExtensionAPI`, invokes `createOmpExtension(...)(pi)`, and records host interactions. `runChildLifetimeScenario` writes a generated child script under a temporary directory, spawns it with `Bun.spawn`, drains both pipes while awaiting exit, enforces a 90-second watchdog, validates the `SCENARIO-RESULT` line, and removes the temporary root.

## Review notes

- Check that any new persisted field is added to the validators in `src/host/omp-render.ts` and to the closed vocabularies or numeric guards it needs; unvalidated fields are silently dropped or trigger the fallback card.
- Check width handling at narrow widths: `frame` subtracts border and padding, `wrapInsightLines` and `wrapRow` measure with `visibleWidth`, and `breakPromptLine` measures with `Bun.stringWidth`, so changes to any one path can desynchronize truncation.
- Check that cap changes update the matching omission notice; several notices compute hidden counts from the same constants that slice the rows.
- Check `pathText` separately from `insightText`: path fields strip terminal-control patterns and cap by code points without going through `sanitizeInsightText`.
- In `src/host/omp-test.helpers.ts`, check that `setup` still passes `observedVersion: "18.19.0"`, the stubbed MCP readiness map, and `quietConfig()` by default, and that `omitRaceMs` still leaves `raceMs` absent rather than setting it to `undefined`.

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
- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/sessions.ts`

## Files

- `src/host/omp-render.ts`
- `src/host/omp-test.helpers.ts`
