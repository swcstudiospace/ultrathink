<!-- openwiki:v1 {"module":"src/ship (8/10)","sourcesHash":"1c50466bb6734c5f52c1e0560f21c2f2149bc7fa1708a922045286994060050c","sourceSha":"20409a333a1d9791b7cbeb67b79ccc87210765c9","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/readiness.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts"]} -->
# src/ship (8/10)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the PR review, shipping, escalation, and readiness machinery around a gated automated review loop.

## Interface

- `src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; no caller is shown in the provided sources.
- `src/ship/muse-work-order.ts` exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; it calls `shipApplies` from `src/ship/policy.ts`. `src/ship/precheck.ts` exports `shipPrecheck`, whose result shape matches the `precheck` input consumed by `shipNudge`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`.
- `src/ship/pr-body.ts` exports `buildPr`; `src/ship/readiness.ts` exports `ReadinessInputs`, `ReadinessVerdict`, `assessReadiness`, and `renderReadinessLine`, the last called inside `buildVerdictComment`.
- `src/ship/review-continuum.machine.ts` exports the machine, context/event/record types, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`. `src/ship/review-continuum-persistence.ts` exports `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`, which calls `restoreReviewContinuum` after node corroboration.
- `src/ship/review-hierarchy.ts` exports hierarchy session, credential, model-resolution, completion, and review entry points including `reviewWithHierarchy`, `completeWithHierarchy`, and `extractJsonObjectReply`. `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`.
- `src/ship/review-node.ts` exports node types, phase queries, mutators such as `ensureReviewNode`, `applyPhaseEvent`, `landReviewNode`, `holdReviewNode`, and `escalateReviewNode`, plus serialisation, parsing, and rendering functions.

## Contracts

`buildVerdictComment` sanitises interpolated text through `safeVerdictText`/`stripDispositionMarkerLines`, caps legacy findings at 10 and ledger sections at 50, renders `reviewerSha` only when it matches 40 lowercase hex characters, validates CP02 counts as non-negative safe integers, and appends continuum, fix-loop, and ledger blocks after neutralising their markers in other lines. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty output; `upsertVerdictComment` returns `{ok:false,error}` on lookup, update, create, or invalid created-id failures.

`parseWorkOrderMarker` returns `undefined` unless engine, repo form, ref, task, trigger kind, requester, and optional head SHA all validate; `buildWorkOrderMarker` escapes `-->` inside the JSON. `detectCycling` counts findings only from rounds after the first and reports only counts of at least two.

`shipNudge` returns `undefined` when the stop hook is active, there is no plan or applicable skill, the ship phase is `merged`/`blocked` or already nudged, or precheck lacks branch/base. `shipApplies` returns `false` when disabled or `ULTRATHINK_SHIP=0`, and otherwise applies prefix matching or all skills when no list is configured.

`runOpengrepStage` returns a `failed` stage rather than throwing for binary-resolution or scan failures, keeps only matches from vendored rule ids on diff-added lines, and verifies the pinned linux-x64 download by SHA-256 before execution. `parseOpengrepOutput` throws on missing results or engine errors.

`assessReadiness` treats null gate score, red/pending/unknown CI, open blockers, exhausted budget with open findings, and failed binding as blockers; open majors, near-exhausted budget, and off/unknown binding are warnings.

The review continuum refuses duplicate `eventId`s before sending, guards round sequencing, in-flight rounds, new-head fix pushes, non-return-head scoring, and merge on green CI for the scored head, and clears CI/score state on a new head. Snapshot restore validates bounded context fields, cross-field bindings, state/context agreement, and node-history corroboration before delegating to the machine validator.

Review hierarchy legs run sequentially and replace predecessors on failure or credential skip; completer legs reject completed reviews whose score and comment count are inconsistent. `priorNotes` includes only incumbent-provenance open/closed-by-maintainer findings, bounded to 120 notes, 300 characters per note, and 40,000 block characters.

`decodeLog` in `src/ship/review-node.ts` rejects logs whose node identity, key, tier, bounds, phase folding, or latest-node rule do not match the recorded history.

## Connections

These files depend on `./findings.ts`, `./finding-clusters.ts`, `./fix-loop-record.ts`, `./kb-context.ts`, `./cp02/export.ts`, `./diff-risk.ts`, `./run.ts`, `./ci-suites.ts`, `./types.ts`, `./security.ts`, `./round-cap.ts`, `./review-node.ts`, `./review-continuum.machine.ts`, `../claude/state.ts`, `../decisions/types.ts`, `../decisions/gate.ts`, `../muse/complete.ts`, `../muse/types.ts`, `../review/*`, `../continuum/kernel/*`, `../redact.ts`, and Node built-ins for filesystem, process, path, crypto, and temporary directories.

## Review notes

Check marker and sanitisation changes first: disposition, ledger, continuum, fix-loop, HTML-comment, and KB-token paths are the forgery surface. Check hierarchy ordering, sticky-session reset, credential detection, and score/comment consistency together. Check continuum guard, snapshot-validation, node-folding, and persistence prefix logic as one system. Check opengrep pin, rules-directory, added-line filtering, file-size/binary skips, and cleanup. Check readiness blocker/warning classification and verdict-count validation before approving display-only changes.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
- `services/review-app/watchdog.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`

## Files

- `src/ship/muse-verdict-comment.ts`
- `src/ship/muse-work-order.ts`
- `src/ship/nudge.ts`
- `src/ship/opengrep.ts`
- `src/ship/policy.ts`
- `src/ship/pr-body.ts`
- `src/ship/precheck.ts`
- `src/ship/readiness.ts`
- `src/ship/review-continuum-persistence.ts`
- `src/ship/review-continuum.machine.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
