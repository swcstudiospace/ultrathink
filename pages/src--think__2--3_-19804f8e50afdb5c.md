<!-- openwiki:v1 {"module":"src/think (2/3)","sourcesHash":"56b9be621bbbc09700d14e93ee14319b7c9a0f2d44a58f362ccdbe0e8801a481","sourceSha":"a701a36dc242aabdc0cba1cc66c63d0cd358ec4b","sources":["src/think/graph.ts","src/think/history.ts","src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts"]} -->
# src/think (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase builds a graph-of-thought plan from model completions, fills and selects per-node branches, renders the result as XML, and provides graph-history and re-uplift diff utilities.

## Interface

- `src/think/graph.ts` exports `validateThoughtGraphEdges`, re-exports `validateGraphEdges` and `ExpandRefusal`, and provides `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `readNodeText`, `parseNodeFill`, `matchesSqueezed`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml`, and `graphSketch`, plus `WorkflowWave` and `NodeFill` types. Within the shown sources, `src/think/pipeline.ts` is the principal caller.
- `src/think/pipeline.ts` exports `runThink`, `RunThinkOptions`, and `ThinkResult`. `runThink` drives graph construction, branch fills, selection, optional repair, and optional edge legs through the caller-supplied `complete` callback in `RunThinkOptions`.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `GraphTemplate`, `extractTemplates`, `TemplateMatch`, `matchTemplate`, `MIN_DISTRIBUTION_SAMPLES`, `DurationDistribution`, and `durationDistribution`. No caller is shown in these sources.
- `src/think/prompts.ts` exports `PromptValidationError`, `buildGraphSystemPrompt`, `GRAPH_SYSTEM_PROMPT`, `buildTotBranchSystemPrompt`, `TOT_BRANCH_SYSTEM_PROMPT`, `buildTotSelectorSystemPrompt`, `TOT_SELECTOR_SYSTEM_PROMPT`, `buildThinkAddendum`, `THINK_ADDENDUM`, and `THINK_ADDENDUM_UNTRACKED`. `src/think/pipeline.ts` uses the three prompt constants.
- `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs`. No caller is shown in these sources.

## Contracts

- `normalizeGraph` in `src/think/graph.ts` accepts only node ids matching `^[A-Za-z0-9_-]{1,64}$` that are not `Object.prototype` keys, replaces invalid or duplicate handling with positional `n<​k>` ids, rewrites `dependsOn` through renames, drops dependencies not strictly earlier in node order, truncates excess nodes by splicing before the last node, forces the last node to kind `synthesize` with every leaf as a dependency, and returns a cloned `FALLBACK_GRAPH` when fewer than `minNodes` parse. `isFallbackGraph` matches goal, node count, and per-node `id`/`kind`/`question` against `FALLBACK_GRAPH`.
- `parseNodeFill` returns `ok: false` with empty fields unless `readNodeText` yields non-empty rationale and conclusion text and `splitRationaleSteps` yields between `MIN_STEPS` and `MAX_STEPS` steps. `parseSelectionReply` accepts only a whole reply (optionally one code fence) matching a single `<​selection><​selected>N<​/selected><​reason>...<​/reason><​/selection>` shape with a non-empty reason and an in-range index; `parseBranchSelection` and `parseBranchSelectionReason` instead read from the last `<​selection>` block via `selectionBlock`.
- `dependencyLevels` slices input to 2048 nodes, caps each node's dependency list at 2048 entries, trims ids, keeps the first occurrence per trimmed id, and emits each levelled node once. `topoSort` appends nodes left unordered by its Kahn pass at the end, in input order.
- `extractTemplates`, `matchTemplate`, and `durationDistribution` in `src/think/history.ts` consider only records whose trimmed lowercase `outcome` is `shipped`. `matchTemplate` requires equal wave counts and width distance at most 2. `durationDistribution` skips non-finite or negative hours and returns `undefined` when no samples remain.
- `runThink` retries the graph call once only when `isProviderFailure` is false, stamps branch allocation before filling, fills level by level from `dependencyLevels`, skips all fills after a provider graph failure, runs one repair pass unless `repair: false` or every node failed, and on abort attaches the partial graph to the thrown error via `attachPartialGraph`. Branch and selection launches are gated on in-flight reservations against `BRANCH_BUDGET`; settled completer-reported attempt counts are charged via `chargeCalls`.
- `buildTotBranchSystemPrompt` and `buildThinkAddendum` throw `PromptValidationError` on invalid step ranges or a non-boolean `tracked` value.
- `diffGraphs` builds sorted, deduplicated dependency lists per node and reports sorted added/removed node ids, per-node edge changes, and nodes whose content and transitive dependency closure match on both sides.

## Connections

- `src/think/graph.ts` depends on `src/track/plan.ts` (`splitRationaleSteps`), `src/uplift/xml.ts` (`escapeXml`), `src/workflow/correlation.ts` (`isCorrelationId`), `src/think/types.ts` constants and types, and `src/think/graph-expand.ts`.
- `src/think/history.ts` depends only on the `NodeKind` type from `src/think/types.ts` among shown imports.
- `src/think/pipeline.ts` depends on `src/redact.ts`, `src/resilience/limits.ts`, `src/resilience/retry.ts`, `src/resilience/sleep.ts`, `src/resilience/throttle.ts`, `src/shared.ts`, `src/track/plan.ts`, `src/think/double-uplift.ts`, `src/completion-report.ts`, `src/types.ts`, `src/think/edge.ts`, `src/uplift/xml.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/think/shape.ts`, and `src/think/types.ts`.
- `src/think/prompts.ts` depends on `MIN_STEPS` and `MAX_STEPS` from `src/think/types.ts`. `src/think/reuplift-diff.ts` has no imports in the shown source.

## Review notes

- Check changes to `normalizeGraph` id replacement, middle truncation, and leaf fan-in against `topoSort`, `dependencyLevels`, and `workflowWaves` ordering, since later stages consume that order directly.
- Check any change to `parseSelectionReply`, `selectionBlock`, or `flagRationaleSentences` in `src/think/pipeline.ts` against both selection entry points, because they accept different reply shapes.
- Check branch/selection accounting changes across `attemptBranch`, `attemptSelection`, `chargeCalls`, `fillNode`, and `repairPass` together: launch gating, settlement stamping, abort handling, and pool separation are split across them.
- Check `parseBranchSelectionReason` entity decoding and clipping together, since clipping operates on escaped width per character.
- Check `extractTemplates` and `durationDistribution` outcome filtering together; both define the shipped-only teaching set.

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

- `src/think/graph.ts`
- `src/think/history.ts`
- `src/think/pipeline.ts`
- `src/think/prompts.ts`
- `src/think/reuplift-diff.ts`
