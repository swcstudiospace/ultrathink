<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"cfeedfe4aecc51688d8ea55e8ec418cb7631e66010d307c65a41b6f99c4a9130","sourceSha":"95dad6d8ad49c77d64761bc780ffd250491ae115","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-run.machine.ts","src/ship/review-tiers.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds, records, and escalates pull-request review state, from verdict comments and findings history to review sequencing and failure handoff.

## Interface

- `src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; `src/ship/muse-work-order.ts` exports `WorkOrder`, `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/pr-body.ts` exports `buildPr`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `OpengrepMatch`, `OpengrepBinary`, `OpengrepStageResult`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, and `runOpengrepStage`.
- `src/ship/review-continuum.machine.ts` exports `REVIEW_CONTINUUM_VERSION`, `ReviewEscalationRecord`, `ReviewHandoffRecord`, `ReviewContinuumContext`, `ReviewContinuumEvent`, `ReviewContinuumActor`, `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, `SendReviewEventResult`, and `sendReviewEvent`.
- `src/ship/review-continuum-persistence.ts` exports `ContinuumSyncResult`, `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`; `src/ship/review-node.ts` exports node, phase, log, serialisation, parsing, and rendering functions including `ensureReviewNode`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, `serialiseReviewNodeLog`, `buildReviewNodeCheckText`, `parseReviewNodeCheckText`, `parseReviewNodeLog`, and `renderReviewNodeLog`.
- `src/ship/review-hierarchy.ts` exports `HierarchyLeg`, `HierarchySession`, `HierarchyProviderSeams`, `HierarchyReviewInput`, `HierarchyCompletionInput`, `HierarchyCompletionOutcome`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`; `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`; `src/ship/review-run.machine.ts` exports `ReviewRunPorts` and `runReviewRun`; `src/ship/review-tiers.ts` exports tier constants, `ReviewTier`, `EscalationDecision`, `resolveReviewTiers`, and `evaluateEscalation`. No call sites outside these files are in the given source.

## Contracts

`buildVerdictComment` in `src/ship/muse-verdict-comment.ts` starts with `MUSE_VERDICT_MARKER`, computes addressed and outstanding counts from a ledger when present and from round-to-round finding keys otherwise, caps outstanding and confirmed lists at 50 and legacy findings at 10, renders `reviewerSha` only when it matches 40 lowercase hex digits, renders a CP02 figure only when billing is complete, accepted tasks are at least 1, and the value matches a decimal pattern, neutralises `review-continuum:` and `FIX_LOOP_RECORD_MARKER` in earlier lines before appending caller-supplied blocks, and appends the ledger block last when a ledger is present. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty output. `upsertVerdictComment` returns `{ ok: false, error }` on `gh` failure or a non-positive created id, and otherwise reports `created` or `updated`.

`parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless the engine is `wonder`, the repo matches `owner/repo`, the ref is a positive-integer pull request or issue, the task and requester are non-empty, the trigger kind is listed, and an optional `head_sha` matches 7 to 64 hex digits. `detectCycling` counts each finding at most once per round after the first and returns one with at least two recurrences. `buildEscalationTask` truncates the result to 2000 characters.

`shipNudge` in `src/ship/nudge.ts` returns `undefined` when the stop hook is active, no plan exists, the skill does not apply, the ship phase is merged or blocked, a nudge was already recorded, or the precheck lacks branch or base. `shipApplies` in `src/ship/policy.ts` returns false when disabled or `ULTRATHINK_SHIP` is `0`, true when no skills are configured, and otherwise requires a prefix match. `shipPrecheck` in `src/ship/precheck.ts` rejects a missing branch, detached HEAD, missing origin default branch, the base branch itself, and zero commits ahead.

`parseOpengrepOutput` in `src/ship/opengrep.ts` throws on malformed JSON, a missing results array, or any engine error entry; `opengrepFindingsFromOutput` keeps only vendored rule ids and matches on added diff lines. `runOpengrepStage` skips unscannable paths, skips files that fail `git show`, are over 512 KiB, or contain NUL, treats scan exit codes 0 and 1 as output-producing, deletes its temporary directory in `finally`, and converts failures into a `failed` stage run with empty findings.

`sendReviewEvent` in `src/ship/review-continuum.machine.ts` refuses a duplicate `eventId` before sending, and reports non-acceptance when the event id is not recorded after sending. Guards require sequential round start and completion, a new head for fixes, final scores only for the current non-return head, and merge only with green CI recorded for the scored head. `restoreReviewContinuum` throws unless the context passes `isRecordedContext` and the state value agrees with the context. `restoreReviewContinuumFromNode` in `src/ship/review-continuum-persistence.ts` throws unless the snapshot history exactly matches the node projection. `syncReviewContinuumNode` appends only the unprojected tail and returns `diverged: true` without appending when the node projection is not a prefix.

In `src/ship/review-node.ts`, `applyPhaseEvent` throws when the kernel refuses an event; `replayActor` stops folding at the first refused or endpoint-mismatched record; `decodeLog` rejects oversized logs, mismatched repo or pull request, duplicate keys, out-of-range tiers, unbounded text, histories that do not fold as recorded, tier counts unequal to recorded escalations, and non-latest nodes that are neither landed nor superseded.

`reviewWithHierarchy` and `completeWithHierarchy` in `src/ship/review-hierarchy.ts` skip credential-less legs, try the sticky session leg first when present, clear the sticky leg after total failure, and reject a parsed review whose maximum score has comments or whose lower score has none. `completeWithHierarchy` skips remaining legs once the shared deadline is spent and treats a validator error as a leg failure. `priorNotes` in `src/ship/review-memory.ts` includes only incumbent-provenance findings with open, disputed, waived, or false-positive dispositions, sorts by severity rank, caps at 120 notes and 40,000 characters, and returns `undefined` when no lines remain. `scrub` in `src/ship/pr-body.ts` applies `redactSecrets`, removes ASCII control characters except newline and tab, and replaces matched absolute local paths; `buildPr` truncates the title to 72 characters. `evaluateEscalation` in `src/ship/review-tiers.ts` triggers on at least two unresolved rounds or a non-blank repeated finding key, escalates only when a higher tier exists, and otherwise returns `hold`.

## Connections

- `src/ship/muse-verdict-comment.ts` depends on `./findings.ts`, `./fix-loop-record.ts`, `./kb-context.ts`, `./cp02/export.ts`, `./run.ts`, `./ci-suites.ts`, and `./types.ts`.
- `src/ship/muse-work-order.ts` depends on `./types.ts`; `src/ship/nudge.ts` depends on `../claude/state.ts`, `./policy.ts`, `../track/gateway.ts`, and `./types.ts`; `src/ship/policy.ts` depends on `./types.ts`; `src/ship/precheck.ts` depends on `./run.ts` and `./types.ts`; `src/ship/pr-body.ts` depends on `../claude/state.ts`, `../decisions/types.ts`, and `../redact.ts`.
- `src/ship/opengrep.ts` depends on `node:crypto`, `node:fs`, `node:os`, `node:path`, `./findings.ts`, `./run.ts`, `./security.ts`, and `./types.ts`.
- `src/ship/review-continuum.machine.ts` depends on `../continuum/kernel/xstate/xstate.esm.js` and `./round-cap.ts`; `src/ship/review-continuum-persistence.ts` depends on `./review-node.ts` and `./review-continuum.machine.ts`; `src/ship/review-node.ts` depends on `../continuum/kernel/driver.ts` and `../continuum/kernel/phase-state.machine.ts`.
- `src/ship/review-hierarchy.ts` depends on provider, credential, prompt, diff, and parsing helpers in `../decisions/gate.ts`, `../mcp/store.ts`, `../muse/complete.ts`, `../muse/types.ts`, `../redact.ts`, `../review/omp-openrouter.ts`, `../review/api-providers.ts`, `../review/provider-registry.ts`, `../review/json-object.ts`, `../review/qwen.ts`, `./claude-review.ts`, `./git-safe-diff.ts`, `./muse-review.ts`, `./run.ts`, and `./types.ts`.
- `src/ship/review-memory.ts` depends on `node:crypto` and `./findings.ts`; `src/ship/review-run.machine.ts` depends on `../continuum/kernel/xstate/xstate.esm.js`, `./fix-loop-rules.ts`, and `./muse-fix-loop.ts`; `src/ship/review-tiers.ts` depends on `./review-hierarchy.ts`.

## Review notes

- Check changes to marker strings, jq filters, and bot-login filters in `src/ship/muse-verdict-comment.ts` and `src/ship/muse-work-order.ts` against both producers and parsers shown there, including suffix-inside-JSON retry behaviour.
- Check sanitiser ordering in `src/ship/muse-verdict-comment.ts`: disposition lines are dropped before delimiter replacement and whitespace collapse, and every interpolated field passes through the stated neutraliser or token function.
- Check that `src/ship/review-continuum.machine.ts` and `src/ship/review-continuum-persistence.ts` keep duplicate refusal, head binding, CI binding, snapshot bounds, and node-history matching aligned; a new event type needs a guard, an action that records it, and restore validation.
- Check `src/ship/review-node.ts` writers against `decodeLog`: key recomputation, tier equals escalation count, kernel fold endpoints, and non-latest supersession or landing.
- Check `src/ship/opengrep.ts` pin, hash, resolution order, exit-code handling, added-line filtering, and vendored rule-id filtering together; a version or corpus change touches all of them.
- Check `src/ship/review-hierarchy.ts` credential skips, sticky-leg mutation, deadline accounting, and score-comment consistency for every leg, including the muse leg's separate path.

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
- `src/ship/review-run.machine.ts`
- `src/ship/review-tiers.ts`
