<!-- openwiki:v1 {"module":"src/think (1/3)","sourcesHash":"54a17804338009857be94aa6080313b64becae2f3bf148549d0f8f1331bcd340","sourceSha":"b64d80162530635111a927dc63dac12ec9ab5027","sources":["src/think/acceptance.ts","src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/edge.ts","src/think/graph-expand.ts"]} -->
# src/think (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/think` compiles thought graphs into execution plans and related artefacts, classifies and evaluates acceptance criteria, and provides advisory causal, governance, and persistence helpers around planning.

## Interface

- `src/think/acceptance.ts`: `compileCriterion`, `compileAcceptanceCriteria`, and `evaluateAcceptance`, with `AcceptanceCheck`, `AcceptanceFacts`, `EvaluatedCheck`, and `AcceptanceSummary` types.
- `src/think/causal.ts`: `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`.
- `src/think/compile.ts`: `compileGraph` and `CompileGraphInput`/`DurationEstimates`; its `CompiledGraph` result type is not exported.
- `src/think/double-uplift.ts`: `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and async `runSecondUplift`.
- `src/think/edge-types.ts`: `EDGE_TYPES`, `isEdgeType`, `validateEdge`, and `validateEdges`. `src/think/edge-review.ts`: `reviewEdges` and `verifyEdges`.
- `src/think/edge.ts`: `createEdgeContext`, `recallMemory`, `planDigest`, `buildPlanDocument`, `retainPlan`, `salientTerms`, and `andaShadow`, all returning typed status slots where applicable.
- `src/think/graph-expand.ts`: `parseGraphXml`, `validateGraphEdges`, `expandGraphXml`, `commitGraphPointer`, `validateExpansionIdempotence`, `sha256Hex`, `headerFor`, and `InvalidTransitionError`/`isInvalidTransitionError`.

No external call sites are shown in the given source; internal use is described under Connections.

## Contracts

- `src/think/acceptance.ts` classifies in order: backticked path, bare backticked test name, backticked command, named test with an internal separator or dotted suffix and no metric pattern, metric threshold truncated to 80 characters, otherwise `manual` with `target: null`. `evaluateAcceptance` maps present facts to `pass`, explicit negative facts to `fail`, and missing facts to `unrun`; commands pass only on exit code `0`, while metric and manual checks are keyed by exact criterion text.
- `src/think/causal.ts` `validateSignal` returns `{ok: false, code: "INVALID_SIGNAL"}` rather than throwing for non-objects, blank `edgeKey`, negative or non-finite `cost`, `confidence` outside `[0, 1]`, or a `source` other than `synthetic`/`replay`. `recordCalibration` instead throws on the same provenance and range violations. `shadowReorder` silently drops invalid signals, derives scores as `confidence * 100 - cost` per target node, pins sealed nodes, and falls back to base topological order when its interleaving or re-sorted order would violate `dependsOn` or sealed positions. `evaluateGate` accumulates denial reasons, including hard-edge violations, moved sealed nodes, uncovered root blockers, fewer than `minCalibrationEntries` (default `1`), and mean calibration error above `maxCalibrationError` (default `0.5`) when entries exist. Returned objects and arrays are passed through `Object.freeze`.
- `src/think/compile.ts` throws `TypeError` for non-positive or non-finite `defaultDurationHours`, negative or non-finite duration estimates, and invalid `typedEdges`. It folds nodes with at most one step into a single dependent to a fixpoint, excludes declared loop-back pairs from `dependsOn`, annotates cycles found by SCC, forces `blocks` endpoints into distinct waves with a `wave-conflict` annotation when base levelling co-locates them, and sums merged constituents' hours for duration and critical-path calculations.
- `src/think/edge-types.ts` `validateEdge` never throws; it trims endpoints and optional `reason`, and refuses unknown types or blank `from`/`to` with `INVALID_EDGE`. `src/think/edge-review.ts` reports per-type cycles, `blocks` edges whose source wave is not strictly earlier, and `cites` edges with unknown endpoints only when `nodeIds` are supplied; `verifyEdges` marks every edge implicated by a finding, including all same-type edges inside a reported cycle, as `verified: false`.
- `src/think/double-uplift.ts` `runSecondUplift` returns the issues-enriched first XML as a fallback for provider errors, empty replies, and failed `checkUpliftXml` results, mapping check reasons to distinct `fallbackReason` values; an `AbortError` from the completion callback is rethrown. With no issues it returns the fallback without calling `complete`. `injectIssuesXml` replaces an existing `<​ISSUES>` block and inserts before the last closing tag.
- `src/think/edge.ts` `createEdgeContext`, `recallMemory`, `retainPlan`, and `andaShadow` catch failures and report `absent`/`disabled`/`failed`/`space-refused` slots rather than throwing, except that `raced` rejects with `Error("aborted")` when the context signal aborts. Recalled and retained text is redacted and length-bounded in code, and `buildPlanDocument` sanitises the session-derived document id.
- `src/think/graph-expand.ts` in strict mode throws `InvalidTransitionError` before writing; with `strict: false` it returns `ExpandRefusal` and writes nothing. Parsing enforces closed attributes and elements, id and guard patterns, exactly the `merged` and `failed` terminals, acyclicity over edges plus `dependsOn`, and reachability of a terminal from every node. `commitGraphPointer` and `validateExpansionIdempotence` return `false` or a `missing`/`stale` status on mismatch or unreadable data instead of throwing.

## Connections

- `src/think/acceptance.ts` depends only on `criteriaLines` from `src/uplift/spec-quality.ts`.
- `src/think/causal.ts` depends on `topoSort` and `ThoughtGraph` from `src/think/graph.ts` and `src/think/types.ts`.
- `src/think/compile.ts` depends on `src/track/plan.ts`, `src/think/edge-review.ts`, `src/think/edge-types.ts`, `src/think/history.ts`, `src/think/graph.ts`, and `src/think/types.ts`.
- `src/think/double-uplift.ts` depends on `src/think/graph.ts`, `src/think/shape.ts`, `src/think/types.ts`, and `escapeXmlText`/`checkUpliftXml` from `src/uplift/xml.ts`.
- `src/think/edge.ts` depends on Node `crypto`, `src/anda/client.ts`, `src/anda/types.ts`, `src/gateway/types.ts`, `src/hindsight/settings.ts`, `src/hindsight/types.ts`, `src/ragflow/ground.ts`, and `src/redact.ts`.
- `src/think/graph-expand.ts` depends on Node `crypto`, `fs`, and `path`, plus `NODE_KINDS` from `src/think/types.ts`.

## Review notes

- Check classification precedence and regex changes in `src/think/acceptance.ts` and `src/think/graph-expand.ts` against ambiguous inputs, since small pattern changes reroute kinds, guards, and cycle detection.
- Check any change to fact keys, sealed-node pinning, hard-edge fallback, calibration defaults, or freeze behaviour in `src/think/causal.ts` for silent `unrun`-to-pass or ordering regressions.
- Check merge fixpoint order, `blocks` retargeting, and tie-breaks in `src/think/compile.ts`, and deterministic sorting, atomic write order, and digest checks in `src/think/graph-expand.ts`, for output drift on identical input.
- Check fallback-reason mapping, abort propagation, and issues preservation in `src/think/double-uplift.ts`, and redaction, bounding, and abort racing in `src/think/edge.ts`, whenever provider or client interfaces change.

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
- `src/think/graph-expand.ts`
