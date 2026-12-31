<!-- openwiki:v1 {"module":"src/think (1/3)","sourcesHash":"f286b0fad192be0c7421abc3e6aada04b88bfd6f2c5c871442910399f115ab1f","sourceSha":"92655400a44010d1ed7ab68e116dcaebf9efc2c3","sources":["src/think/acceptance.ts","src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/edge.ts","src/think/federation.ts","src/think/graph-expand.ts"]} -->
# src/think (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase compiles thought graphs into execution plans and evaluates plans, criteria, edges, and blocked or federated graphs without a single shared runtime.

## Interface

- `src/think/acceptance.ts` exports `compileCriterion`, `compileAcceptanceCriteria`, and `evaluateAcceptance`, with `AcceptanceCheck`, `AcceptanceFacts`, `EvaluatedCheck`, and `AcceptanceSummary` types.
- `src/think/causal.ts` exports `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`.
- `src/think/compile.ts` exports `compileGraph` and `CompileGraphInput`; internally it calls `validateEdge`, `reviewEdges`, `verifyEdges`, and `dependencyLevels`.
- `src/think/double-uplift.ts` exports `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and `runSecondUplift`.
- `src/think/edge-types.ts` exports `EDGE_TYPES`, `isEdgeType`, `validateEdge`, and `validateEdges`; `src/think/edge-review.ts` exports `reviewEdges` and `verifyEdges`.
- `src/think/edge.ts` exports `createEdgeContext`, `recallMemory`, `planDigest`, `buildPlanDocument`, `retainPlan`, `salientTerms`, and `andaShadow`.
- `src/think/federation.ts` exports `federateGraphs`. `src/think/graph-expand.ts` exports `parseGraphXml`, `validateGraphEdges`, `expandGraphXml`, `commitGraphPointer`, `validateExpansionIdempotence`, `sha256Hex`, `headerFor`, `InvalidTransitionError`, and `isInvalidTransitionError`. No callers outside these files are shown.

## Contracts

- In `src/think/acceptance.ts`, classification precedence is backticked path, bare test name, or command; then a name-shaped named test when no metric pattern matches; then metric; otherwise `manual`. `evaluateAcceptance` maps a present positive fact to `pass`, a present negative fact to `fail`, and absence to `unrun`; command checks pass only on exit code `0`.
- In `src/think/causal.ts`, `validateSignal` returns `{ok:false, code:"INVALID_SIGNAL"}` rather than throwing for non-objects, blank `edgeKey`, negative or non-finite `cost`, `confidence` outside `[0,1]`, or a `source` other than `synthetic`/`replay`. `recordCalibration` instead throws on those conditions. `shadowReorder` drops invalid signals, keeps sealed ids at their base index, and falls back to base order when its candidate orders violate `dependsOn` or sealed placement. Outputs are passed through `Object.freeze`.
- In `src/think/compile.ts`, invalid durations, a non-positive default, or an invalid typed edge throw `TypeError`. Trivial nodes (at most one step) with exactly one dependent are folded iteratively; loop-back dependencies are removed before levelling; cycles become annotations; `blocks` edges add dependencies before wave computation.
- In `src/think/double-uplift.ts`, `runSecondUplift` returns the enriched first XML as a fallback for provider errors, empty replies, and failed `checkUpliftXml`, rethrows errors named `AbortError`, and makes no completion call when `issues` is empty.
- In `src/think/edge.ts`, `recallMemory`, `retainPlan`, and `andaShadow` convert caught failures into typed status slots; `buildPlanDocument` sanitises the session-derived document id, flattens text, redacts, and truncates content.
- In `src/think/federation.ts`, cross-links with an unknown endpoint go to `unresolved` and produce no edge; `crossRepo` is computed from endpoint prefixes.
- In `src/think/graph-expand.ts`, strict mode throws `InvalidTransitionError` before writing; non-strict mode returns `ExpandRefusal`. `commitGraphPointer` and `validateExpansionIdempotence` catch failures and return `false` or a `missing`/`stale` result.

## Connections

- `src/think/acceptance.ts` imports `criteriaLines` from `src/uplift/spec-quality.ts`.
- `src/think/causal.ts` imports `topoSort` from `src/think/graph.ts` and `ThoughtGraph` from `src/think/types.ts`.
- `src/think/compile.ts` imports from `src/track/plan.ts`, `src/think/edge-review.ts`, `src/think/edge-types.ts`, `src/think/history.ts`, and `src/think/graph.ts`.
- `src/think/double-uplift.ts` depends on `src/think/graph.ts`, `src/think/shape.ts`, `src/think/types.ts`, and `src/uplift/xml.ts`.
- `src/think/edge.ts` depends on `src/anda/client.ts`, `src/anda/types.ts`, `src/gateway/types.ts`, `src/hindsight/settings.ts`, `src/hindsight/types.ts`, `src/ragflow/ground.ts`, and `src/redact.ts`.
- `src/think/graph-expand.ts` uses `node:crypto`, `node:fs`, and `node:path`.

## Review notes

- Check classification order and fact-key changes in `src/think/acceptance.ts`: metrics and manual checks are keyed by exact `criterion`, other kinds by `target`.
- In `src/think/causal.ts`, check `edgeKey.split("->")` target extraction, tie-breaking, and every new gate denial reason.
- In `src/think/compile.ts`, check merged-node step order, duration summation over `mergedFrom`, survivor remapping for `blocks` edges, and cycle handling.
- In `src/think/double-uplift.ts`, check the ordered fallback chain in `promptAccounting` and the `fallbackReason` mapping in `runSecondUplift`.
- In `src/think/graph-expand.ts`, check the closed attribute, guard, kind, and terminal sets, plus write ordering: `fsm-snapshot.json` first and `manifest.json` last.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/ui/fixtures.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/resumable-planning.worker.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/think.ts`
- `src/hitl/pipeline.ts`
- `src/host/duet-model.fixture.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp.ts`
- `src/host/view.ts`

## Files

- `src/think/acceptance.ts`
- `src/think/causal.ts`
- `src/think/compile.ts`
- `src/think/double-uplift.ts`
- `src/think/edge-review.ts`
- `src/think/edge-types.ts`
- `src/think/edge.ts`
- `src/think/federation.ts`
- `src/think/graph-expand.ts`
