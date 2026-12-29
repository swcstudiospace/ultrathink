<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"b7d7ccb679077d6d9c26620565bb5a0086a53eb6072131e8bbdac23454e4493d","sourceSha":"e4b8417e8a567e37a9b079837ffbc723d0496c37","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds and persists PR review verdicts, tracks review state across heads and rounds, escalates stalled reviews, runs deterministic scanning, selects reviewer providers, and decides whether finished work should enter the ship flow.

## Interface

- `src/ship/muse-verdict-comment.ts`: exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; no caller is shown in the given source.
- `src/ship/muse-work-order.ts`: exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `src/ship/policy.ts` exports `shipApplies`, called by `shipNudge`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/pr-body.ts` exports `buildPr`.
- `src/ship/opengrep.ts`: exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`.
- `src/ship/review-continuum.machine.ts`: exports `REVIEW_CONTINUUM_VERSION`, its context/event/record types, `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`. `src/ship/review-continuum-persistence.ts` exports `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`; the actor form calls the node form.
- `src/ship/review-hierarchy.ts`: exports hierarchy session, credential, model-resolution, completion, and review entry points including `createHierarchySession`, `anyHierarchyLegCredentialed`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`.
- `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`; `src/ship/review-tiers.ts` exports tier constants, `resolveReviewTiers`, and `evaluateEscalation`; `src/ship/run.ts` exports `defaultRun`, used as the default process runner by several modules.
- `src/ship/review-node.ts`: exports node types and operations including `ensureReviewNode`, `reviewNodePhase`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, serialisers, parsers, and `renderReviewNodeLog`.

## Contracts

- `buildVerdictComment` in `src/ship/muse-verdict-comment.ts` strips disposition/ledger/HTML-comment material, collapses interpolated text, renders `reviewerSha` only when it matches 40 lowercase hex characters, caps several rendered lists, and neutralises `review-continuum:` outside the supplied continuum block. Its CP02 figure renders only for a decimal string with complete billing and at least one accepted task. `readVerdictCommentBody` returns `undefined` on `gh` failure or absence; `upsertVerdictComment` returns `{ok:false,error}` on lookup, update, creation, or invalid created-id failures.
- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless engine, repository shape, reference, task, trigger kind, requester, and optional head SHA all validate; `buildWorkOrderMarker` escapes `-->` inside JSON. `detectCycling` counts findings only from rounds after the first and requires at least two recurrences.
- `runOpengrepStage` in `src/ship/opengrep.ts` keeps only vendored-rule matches on diff-added lines, throws from `parseOpengrepOutput` for malformed JSON or engine errors, verifies the pinned linux-x64 download by SHA-256 before execution, caps scan time and file size, and converts stage failures into a `failed` `StageRun` with no findings.
- `reviewContinuumMachine` in `src/ship/review-continuum.machine.ts` rejects duplicate `eventId`s in `sendReviewEvent`, enforces round sequence and in-flight state, binds CI and final score to the current non-return head, clears score/CI state on a new head, and requires green CI for the scored head before `MERGE`. `restoreReviewContinuum` throws for context or state values failing its recorded-shape and cross-field checks.
- `syncReviewContinuumNode` in `src/ship/review-continuum-persistence.ts` appends only an unprojected history tail, reports divergence without appending, and `restoreReviewContinuumFromNode` throws unless node-projected events exactly match the snapshot context.
- `reviewWithHierarchy` and `completeWithHierarchy` in `src/ship/review-hierarchy.ts` try legs sequentially, skip uncredentialed legs, reject score/comment-inconsistent replies, clear or set the sticky leg, and return aggregated per-leg failures when no leg succeeds. `completeWithHierarchy` shares one deadline across legs.
- `decodeLog` in `src/ship/review-node.ts` rejects oversized or misbound logs, duplicate keys, illegal kernel folds, tiers unequal to recorded escalations, and non-latest nodes that are neither landed nor superseded. `applyPhaseEvent` throws when the kernel refuses an event.
- `shipApplies` in `src/ship/policy.ts` returns `false` when disabled or `ULTRATHINK_SHIP=0`; `shipPrecheck` in `src/ship/precheck.ts` requires a named non-base branch ahead of `origin/<​base>`; `buildPr` in `src/ship/pr-body.ts` passes interpolated text through secret redaction, control-character removal, and local-path replacement.

## Connections

- Shared ship types and records come from `src/ship/types.ts`, `src/ship/findings.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/security.ts`, and `src/ship/muse-fix-loop.ts`.
- `src/ship/review-node.ts` depends on `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`; `src/ship/review-continuum.machine.ts` depends on `xstate`.
- `src/ship/review-hierarchy.ts` depends on modules under `src/review`, `src/muse`, `src/decisions`, `src/mcp`, plus `src/ship/claude-review.ts`, `src/ship/muse-review.ts`, and `src/ship/git-safe-diff.ts`.
- External execution goes through the injected `Run` or `defaultRun` to `gh`, `git`, `curl`, and `opengrep`; `src/ship/run.ts` uses `Bun.spawnSync`, strips `MUSE_BOT_SECRET_ENVS` from inherited environment, and maps timeout, signal, and spawn failure to exit codes 124, 128, and 127.

## Review notes

- Check every new interpolated verdict, node, KB, tier, or work-order field for delimiter, marker, newline, and HTML-comment neutralisation in `src/ship/muse-verdict-comment.ts` and `src/ship/review-node.ts`.
- Check caps, truncation, ordering, and prefix/idempotence behaviour when changing continuum, ledger, node-log, or prior-notes rendering.
- Check snapshot and decoded-log validation together: context bounds, state/context agreement, head binding, tier counting, and kernel fold checks must remain consistent across `src/ship/review-continuum.machine.ts`, `src/ship/review-continuum-persistence.ts`, and `src/ship/review-node.ts`.
- Check provider changes for credential skipping, sticky-leg ordering, shared-deadline accounting, score/comment consistency, and model-env resolution in `src/ship/review-hierarchy.ts` and `src/ship/review-tiers.ts`.
- Check Opengrep pin, rule-corpus, added-line filtering, binary-resolution, and temporary-directory cleanup changes in `src/ship/opengrep.ts`.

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
