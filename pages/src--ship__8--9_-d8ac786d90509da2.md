<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"3321299a201862df0a5fa677a346d0083bdd36a18e9d16ff016f3fec8f51eae4","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds the persistent PR review record, runs and escalates reviewers, and projects review state onto durable per-head records.

## Interface

- `src/ship/muse-verdict-comment.ts`: exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; no caller is shown in the given sources.
- `src/ship/muse-work-order.ts`: exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts`: exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`, which calls `shipApplies` from `src/ship/policy.ts`. `src/ship/policy.ts` exports only `shipApplies`.
- `src/ship/opengrep.ts`: exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`.
- `src/ship/pr-body.ts` exports `buildPr`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/run.ts` exports `defaultRun`, used as the default `Run` in `src/ship/muse-verdict-comment.ts`, `src/ship/opengrep.ts`, `src/ship/precheck.ts`, and `src/ship/review-hierarchy.ts`.
- `src/ship/review-continuum.machine.ts`: exports `REVIEW_CONTINUUM_VERSION`, `ReviewEscalationRecord`, `ReviewHandoffRecord`, `ReviewContinuumContext`, `ReviewContinuumEvent`, `reviewContinuumMachine`, `ReviewContinuumActor`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, `SendReviewEventResult`, and `sendReviewEvent`.
- `src/ship/review-continuum-persistence.ts`: exports `ContinuumSyncResult`, `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`, calling `appendNodeEvent`, `landReviewNode`, and `reviewNodePhase` from `src/ship/review-node.ts`.
- `src/ship/review-node.ts`: exports `ReviewNodePhase`, `ReviewHeldReason`, `REVIEW_HELD_REASONS`, `ReviewNodeTransition`, `ReviewNode`, `ReviewNodeLog`, `reviewNodeKey`, `nodeForHead`, `latestNode`, `ensureReviewNode`, `reviewNodePhase`, `reviewNodeHoldReason`, `reviewNodeGateQuestion`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, `REVIEW_NODE_MARKER`, `serialiseReviewNodeLog`, `REVIEW_NODE_CHECK_PREFIX`, `buildReviewNodeCheckText`, `parseReviewNodeCheckText`, `parseReviewNodeLog`, and `renderReviewNodeLog`.
- `src/ship/review-hierarchy.ts`: exports `HierarchySession`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `HierarchyProviderSeams`, `HierarchyReviewInput`, `HierarchyCompletionOutcome`, `HierarchyCompletionInput`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`. `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`. `src/ship/review-tiers.ts` exports `ReviewTier`, `TIER1_CLAUDE_MODEL_ENV`, `TIER1_DEFAULT_MODEL`, `TIER2_OPENROUTER_MODEL_ENV`, `TIER2_DEFAULT_MODEL`, `resolveReviewTiers`, `ESCALATION_UNRESOLVED_ROUNDS`, `EscalationDecision`, and `evaluateEscalation`.

## Contracts

`buildVerdictComment` in `src/ship/muse-verdict-comment.ts` renders `reviewerSha` only when it matches `/^[0-9a-f]{40}$/`, caps legacy findings at 10, ledger located/unlocated findings at 50 each, and confirmed closures at 50; `safeVerdictText` and `stripDispositionMarkerLines` remove marker, HTML-comment, ledger, and disposition content from interpolated text, and all pre-continuum lines have `review-continuum:` replaced. `cp02Line` renders a per-accepted figure only for a plain decimal string with `billingComplete` true and `acceptedTasks >= 1`. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty body; `upsertVerdictComment` returns `{ok:false,error}` with a 200-character truncated message on failed lookup, update, create, or non-positive created id.

`parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless `engine` is `wonder`, `repo` matches `owner/repo`, `ref.number` is a positive integer, `task` and `requester` are non-empty, `trigger.kind` is listed, and optional `head_sha` is 7–64 hex; `buildWorkOrderMarker` escapes `-->` in JSON. `detectCycling` counts only rounds after the first and returns a key recurring at least twice.

`shipApplies` in `src/ship/policy.ts` is false when disabled or `ULTRATHINK_SHIP=0`, true for an empty skill list, otherwise prefix-matched. `shipNudge` in `src/ship/nudge.ts` returns `undefined` when the stop hook is active, no plan or skill applies, the ship phase is `merged`/`blocked` or already nudged, or the precheck lacks branch/base. `shipPrecheck` in `src/ship/precheck.ts` requires a non-detached, non-base branch ahead of `origin/<​base>`.

`parseOpengrepOutput` in `src/ship/opengrep.ts` throws on malformed JSON, missing `results`, or any engine `errors`; `opengrepFindingsFromOutput` keeps only vendored `muse.` rule ids on diff-added lines. `runOpengrepStage` returns a `failed` `StageRun` for binary, scan, or parse failure, skips unscannable and oversized/binary files, caps scan timeout at 240000 ms, and always removes its scan directory. Binary resolution checks `OPENGREP_BIN`, then PATH, then only the pinned `linux-x64` build, verifying SHA-256 before use and after download.

`sendReviewEvent` in `src/ship/review-continuum.machine.ts` refuses duplicate `eventId`s before sending; guards enforce sequential rounds, no concurrent in-flight round, `FINAL_SCORE` only for the current non-return head, and `MERGE` only with green CI bound to the scored head. `restoreReviewContinuum` throws unless context and state value pass `isRecordedContext` and `isRecordedStateValue`. `restoreReviewContinuumFromNode` in `src/ship/review-continuum-persistence.ts` throws when the node history does not exactly match the snapshot. `decodeLog` in `src/ship/review-node.ts` rejects oversized, mis-keyed, duplicate, illegally folded, tier-mismatched, or non-latest mid-flight nodes; `applyPhaseEvent` throws on a refused kernel transition.

`reviewWithHierarchy` and `completeWithHierarchy` in `src/ship/review-hierarchy.ts` try legs sequentially, skip uncredentialed legs, reject a 5/5 score with comments or a lower score without comments, clear the sticky leg when all legs fail, and return a failed result naming each leg. `priorNotes` in `src/ship/review-memory.ts` includes only `incumbent` findings, caps at 120 notes, 300 characters per note, and 40000 block characters. `buildPr` in `src/ship/pr-body.ts` passes interpolated text through `scrub` and truncates the title at 72 characters. `defaultRun` in `src/ship/run.ts` returns exit 127 on spawn failure, 124 on timeout, and 128 on signal, and deletes `MUSE_BOT_SECRET_ENVS` from the inherited environment.

## Connections

`src/ship/muse-verdict-comment.ts` depends on `src/ship/findings.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/run.ts`, and `src/ship/types.ts`, and invokes `gh api` through `Run`. `src/ship/opengrep.ts` depends on Node `crypto`, `fs`, `os`, and `path`, plus `src/ship/findings.ts`, `src/ship/security.ts`, and `git show` through `Run`. `src/ship/review-continuum.machine.ts` depends on the vendored XState module and `src/ship/muse-fix-loop.ts`; `src/ship/review-node.ts` depends on `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`. `src/ship/review-hierarchy.ts` depends on `src/decisions/gate.ts`, `src/mcp/store.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/redact.ts`, `src/review/omp-openrouter.ts`, `src/review/api-providers.ts`, `src/review/provider-registry.ts`, `src/review/json-object.ts`, `src/review/qwen.ts`, `src/ship/claude-review.ts`, `src/ship/git-safe-diff.ts`, and `src/ship/muse-review.ts`.

## Review notes

Check that any new verdict field in `src/ship/muse-verdict-comment.ts` passes through `safeVerdictText`, `kbToken`, or `evidenceToken` as appropriate and cannot inject `MUSE_VERDICT_MARKER`, a ledger block, or a continuum marker. Check marker, trigger, phase, and tier additions against both sides that parse them in `src/ship/muse-work-order.ts` and `src/ship/review-node.ts`. Check guard or snapshot changes in `src/ship/review-continuum.machine.ts` against `isRecordedContext`, `isRecordedStateValue`, and the persistence prefix check in `src/ship/review-continuum-persistence.ts`. Check hierarchy changes in `src/ship/review-hierarchy.ts` for credential skipping, sticky-leg clearing, and score/comment consistency, and Opengrep changes in `src/ship/opengrep.ts` for the pin, SHA-256 check, added-line filter, and `failed` rather than empty success.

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
- `src/ship/review-continuum-persistence.ts`
- `src/ship/review-continuum.machine.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
