<!-- openwiki:v1 {"module":"src/ship (9/11)","sourcesHash":"e416f98b461d4368fa11ee2dea586f1502935aa7b159a115c309d23f74bf45c9","sourceSha":"03c3395cca880c88371c38875c5f37dcea3c69bc","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/readiness.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts"]} -->
# src/ship (9/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds the human- and machine-readable records of a review run, decides whether shipping applies, and coordinates reviewer fallback, readiness, and per-head review state.

## Interface

- `src/ship/muse-verdict-comment.ts`: `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, `upsertVerdictComment`.
- `src/ship/muse-work-order.ts`: `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, `buildEscalationTask`.
- `src/ship/nudge.ts`: `SHIP_CLI`, `ShipNudge`, `shipNudge`.
- `src/ship/opengrep.ts`: `OPENGREP_STAGE`, `OpengrepMatch`, `OpengrepBinary`, `OpengrepStageResult`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `runOpengrepStage`.
- `src/ship/policy.ts`, `src/ship/pr-body.ts`, `src/ship/precheck.ts`: `shipApplies`; `buildPr`; `shipPrecheck`.
- `src/ship/readiness.ts`: `ReadinessInputs`, `ReadinessVerdict`, `assessReadiness`, `renderReadinessLine`.
- `src/ship/review-continuum-persistence.ts`: `ContinuumSyncResult`, `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, `restoreReviewContinuumFromNode`.
- `src/ship/review-continuum.machine.ts`: `REVIEW_CONTINUUM_VERSION`, `ReviewEscalationRecord`, `ReviewHandoffRecord`, `ReviewContinuumContext`, `ReviewContinuumEvent`, `reviewContinuumMachine`, `ReviewContinuumActor`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, `SendReviewEventResult`, `sendReviewEvent`.
- `src/ship/review-hierarchy.ts`: `HierarchyLeg`, `HierarchySession`, `HierarchyProviderSeams`, `HierarchyReviewInput`, `HierarchyCompletionOutcome`, `HierarchyCompletionInput`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, `completeWithHierarchy`.
- `src/ship/review-memory.ts`: `PriorNotes`, `priorNotes`.
- `src/ship/review-node.ts`: `ReviewNodePhase`, `ReviewHeldReason`, `REVIEW_HELD_REASONS`, `ReviewNodeTransition`, `ReviewNode`, `ReviewNodeLog`, `REVIEW_NODE_MARKER`, `REVIEW_NODE_CHECK_PREFIX`, `reviewNodeKey`, `nodeForHead`, `latestNode`, `ensureReviewNode`, `reviewNodePhase`, `reviewNodeHoldReason`, `reviewNodeGateQuestion`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, `serialiseReviewNodeLog`, `buildReviewNodeCheckText`, `parseReviewNodeCheckText`, `parseReviewNodeLog`, `renderReviewNodeLog`.

No external callers are shown in the given source; within it, `buildVerdictComment` calls helpers from `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/diff-risk.ts` and `src/ship/readiness.ts`, and the continuum persistence functions call `src/ship/review-node.ts` and `src/ship/review-continuum.machine.ts`.

## Contracts

- `buildVerdictComment` in `src/ship/muse-verdict-comment.ts` starts with `MUSE_VERDICT_MARKER`, renders `reviewerSha` only when it matches `/^[0-9a-f]{40}$/`, caps outstanding and confirmed ledger findings at 50 lines and legacy findings at 10, and passes interpolated text through `safeVerdictText` or `kbToken`, which strip disposition/ledger lines and replace comment and marker delimiters. `cp02Line` renders a figure only for a plain decimal string with billing complete and at least one accepted task, and omits its counts section when any count is not a non-negative safe integer. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty body; `upsertVerdictComment` returns `{ok:false,error}` with a 200-character one-line error on `gh` failure or a non-positive created id.
- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` for malformed JSON, wrong `engine`, bad `repo`, `ref`, `task`, `requester`, trigger kind, or `head_sha`; `buildWorkOrderMarker` escapes `-->` in the JSON. `detectCycling` counts findings only from rounds after the first and reports one recurring in at least two of them. `buildEscalationTask` truncates its text to 2000 characters.
- `shipNudge` in `src/ship/nudge.ts` returns `undefined` when the stop hook is active, there is no plan or matching skill, the ship phase is `merged`/`blocked` or already nudged, or the precheck lacks branch/base or is not ok. `shipApplies` in `src/ship/policy.ts` is false when disabled or `ULTRATHINK_SHIP` is `"0"`, true for an empty skill list, otherwise prefix-matched.
- `parseOpengrepOutput` in `src/ship/opengrep.ts` throws on malformed JSON, a missing results array, or engine errors. `opengrepFindingsFromOutput` keeps only matches whose rule id is in the vendored set when one is supplied and whose line is in `addedLines`. `runOpengrepStage` returns a `failed` `StageRun` with empty findings on binary resolution, scan, or parse failure, skips unscannable, oversized, binary, or missing-at-head files, deletes its scan directory, and caps scan time at 240000 ms. Pinned-download binaries are SHA-256-checked before use and on cache reuse.
- `buildPr` in `src/ship/pr-body.ts` scrubs every interpolated value with secret redaction, control-character removal, and local-path replacement, and truncates the title to 72 characters. `shipPrecheck` in `src/ship/precheck.ts` returns `ok:false` with `ahead:0` for non-git, detached HEAD, missing base, being on the base branch, or no commits ahead.
- `assessReadiness` in `src/ship/readiness.ts` blocks on null or below-threshold gate score, red/pending/unknown CI, open blockers, failing acceptance checks, exhausted budget with open findings, and binding `fail`; majors, unrun acceptance checks, near-exhausted budget, and binding `off`/`unknown` are warnings. `ready` is exactly `blockers.length === 0`.
- In `src/ship/review-continuum.machine.ts`, guards require sequential rounds, no in-flight round on start, a new non-return head for fixes, a final score only for the current non-return head, and merge only with green CI bound to the scored head; a head change clears CI and score state. `sendReviewEvent` refuses a duplicate `eventId` before sending and treats acceptance as the id appearing in `appliedEventIds`. `restoreReviewContinuum` throws when the snapshot context or state value fails its recorded-shape and cross-field checks.
- `syncReviewContinuumNode` in `src/ship/review-continuum-persistence.ts` appends only the unprojected tail and returns `diverged:true` without appending when the node's projected events are not a prefix of the history. `restoreReviewContinuumFromNode` throws unless `continuumMatchesNode` holds exactly, before calling `restoreReviewContinuum`.
- In `src/ship/review-hierarchy.ts`, legs are tried in registry order with a sticky winning leg first; a credential-absent leg is skipped, a completer leg also fails on unparseable replies and on a maximum score with comments or a lower score with none, and when all legs fail the result names each leg and clears the sticky leg. `completeWithHierarchy` shares one deadline across legs and skips legs after it is spent.
- `priorNotes` in `src/ship/review-memory.ts` includes only `incumbent` findings with open/disputed or waived/false-positive/decided dispositions, sorted by severity rank, capped at 120 notes, 300 characters per body, and 40000 block characters, inside a random-nonce fence; it returns `undefined` when no lines remain.
- `decodeLog` in `src/ship/review-node.ts` rejects logs over 256 nodes, nodes over 1024 transitions, out-of-range tiers, duplicate or non-recomputing keys, nodes for another repo/PR, histories that do not fold through the kernel as recorded, a tier unequal to the recorded `escalate` count, or a non-latest node that is neither landed nor superseded. `applyPhaseEvent` throws when the kernel refuses an event.

## Connections

- Verdict and hierarchy code depend on `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/fix-loop-record.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/types.ts` and `src/ship/run.ts`; `readVerdictCommentBody` and `upsertVerdictComment` invoke `gh api` through the injected `Run`.
- `src/ship/opengrep.ts` depends on `src/ship/security.ts` for `PrDiff`, on `git show` through `Run`, and on rule files under `src/ship/opengrep-rules/`.
- `src/ship/review-continuum.machine.ts` depends on the vendored XState module and `src/ship/round-cap.ts`; `src/ship/review-node.ts` depends on `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts` and never defines its own phase table.
- `src/ship/review-hierarchy.ts` depends on provider modules under `src/review/`, `src/muse/complete.ts`, `src/decisions/gate.ts`, `src/mcp/store.ts`, `src/ship/claude-review.ts`, `src/ship/muse-review.ts` and `src/ship/git-safe-diff.ts`.
- `src/ship/nudge.ts` and `src/ship/pr-body.ts` depend on `src/claude/state.ts`; `pr-body.ts` also uses `src/decisions/types.ts` and `src/redact.ts`.

## Review notes

- Check marker strings and formats first: `MUSE_VERDICT_MARKER`, the work-order prefix/suffix, `REVIEW_NODE_MARKER` and `REVIEW_NODE_CHECK_PREFIX` are parsed back from comments and check output, so any change needs both writer and parser sides updated together.
- Check every new interpolated field in `src/ship/muse-verdict-comment.ts`, `src/ship/pr-body.ts` and `src/ship/review-node.ts` for sanitisation and length caps, and check the caps in `priorNotes`, `buildEscalationTask` and `decodeLog` against GitHub comment and check-output size limits.
- Check continuum changes against all guards, the entry action of `escalated`, snapshot cross-field bindings, and the prefix/divergence behaviour in `src/ship/review-continuum-persistence.ts`; a new event type must record through `markApplied` or `sendReviewEvent` will report it refused.
- Check hierarchy changes for leg order, credential skipping, sticky-leg clearing, score/comment consistency, and the shared deadline in `completeWithHierarchy`.
- Check the Opengrep pin, rules directory, added-line filtering, and failure-to-`StageRun` conversion together; a scan failure must remain a recorded `failed` stage rather than thrown or silent.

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
