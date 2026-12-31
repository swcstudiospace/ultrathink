<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"0a085340e68065bd03871b405689f223d85d26d43f91a36d9b4cca18bdccd46f","sourceSha":"7aa74311fae6a61dd29570281cc5f705ee0cd73c","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/readiness.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-run.machine.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements the PR review loop: rendering the verdict comment, selecting reviewers, tracking review state across rounds and heads, and escalating when the loop does not converge.

## Interface

- `src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; the latter two shell out through an injectable `Run` to `gh api`.
- `src/ship/muse-work-order.ts` exports `WorkOrder`, `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/review-hierarchy.ts` exports `reviewWithHierarchy`, `completeWithHierarchy`, `extractJsonObjectReply`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, and `resolveHierarchyOpenRouterModel`, plus session/input/outcome types.
- `src/ship/review-continuum.machine.ts` exports `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`; `src/ship/review-continuum-persistence.ts` exports `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`.
- `src/ship/review-node.ts` exports node lifecycle writers (`ensureReviewNode`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`), phase readers, and serialise/parse/render functions for comment and check-output markers.
- `src/ship/review-run.machine.ts` exports `ReviewRunPorts` and `runReviewRun`, which drives host-supplied `record`/`judge`/`fix`/`check`/`review` actors.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, and `runOpengrepStage`; `src/ship/readiness.ts` exports `assessReadiness` and `renderReadinessLine`; `src/ship/review-memory.ts` exports `priorNotes`; `src/ship/pr-body.ts` exports `buildPr`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/nudge.ts` exports `SHIP_CLI` and `shipNudge`.

## Contracts

- `buildVerdictComment` in `src/ship/muse-verdict-comment.ts` renders one marker-tagged body, caps repeated lists, renders `reviewerSha` only when it matches `/^[0-9a-f]{40}$/`, sanitises interpolated text through `safeVerdictText`/`kbToken`/`evidenceToken`, strips disposition and ledger markers from quoted text, and rewrites `review-continuum:` and `FIX_LOOP_RECORD_MARKER` outside the driver's own appended blocks. `readVerdictCommentBody` returns `undefined` on any `gh` failure; `upsertVerdictComment` returns `{ok:false, error}` on non-zero exits or a non-positive created id.
- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless engine, `owner/repo`, ref, task, trigger kind, requester, and optional `head_sha` all validate; `buildWorkOrderMarker` escapes `-->` inside the JSON. `detectCycling` counts findings only from rounds after the first and requires at least two recurrences.
- `reviewWithHierarchy` in `src/ship/review-hierarchy.ts` tries legs sequentially in registry order (or sticky-leg-first), skips uncredentialed legs, and rejects a parsed review whose score and comment count are inconsistent; total failure returns a `failed` result naming each leg. `completeWithHierarchy` shares the chain under one deadline and skips legs once the budget is spent.
- `src/ship/review-continuum.machine.ts` guards round sequence and in-flight rounds, binds `FINAL_SCORE` to the current non-return head, clears score/CI state on `FIX_PUSHED`, and guards `MERGE` on green CI for the scored head; `sendReviewEvent` refuses duplicate `eventId`s before sending. `restoreReviewContinuum` throws unless context shape, cross-field bindings, state value, cap, and history all validate.
- `src/ship/review-node.ts` decides phase by replaying transitions through the kernel machine; `applyPhaseEvent` throws on refusal, and `decodeLog` rejects logs exceeding node/transition/text bounds, with mismatched identity or key, illegal folds, tier not equal to escalation count, or a non-latest node neither landed nor superseded.
- `runOpengrepStage` in `src/ship/opengrep.ts` keeps only vendored-rule matches on diff-added lines, verifies the pinned linux-x64 binary by SHA-256 before execution including on cache reuse, returns a `failed` stage rather than throwing for resolution/scan failures, and `parseOpengrepOutput` throws on malformed JSON or engine-reported errors.
- `assessReadiness` in `src/ship/readiness.ts` blocks on null/below-threshold gate score, red/pending/unknown CI, open blockers, exhausted budget with open findings, and binding `fail`; open majors, near-exhausted budget, and binding `off`/`unknown` are warnings only.
- `shipPrecheck` in `src/ship/precheck.ts` requires a non-detached, non-base branch with commits ahead of `origin/<​base>`; `shipApplies` in `src/ship/policy.ts` returns false when disabled or `ULTRATHINK_SHIP=0`; `shipNudge` in `src/ship/nudge.ts` returns `undefined` when the hook is active, already nudged, merged/blocked, or the precheck lacks branch/base. `buildPr` in `src/ship/pr-body.ts` passes every interpolated value through `scrub`, which calls `redactSecrets`, strips control characters, and replaces absolute local paths.

## Connections

- Verdict and node records depend on `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/fix-loop-record.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/diff-risk.ts`, `src/ship/readiness.ts`, `src/ship/ci-suites.ts`, and `src/ship/types.ts`.
- State machines depend on the vendored XState under `src/continuum/kernel/xstate/xstate.esm.js`, `src/ship/round-cap.ts`, `src/ship/review-node.ts`, and `src/ship/fix-loop-rules.ts`; `src/ship/review-node.ts` depends on `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`.
- Reviewer selection depends on `src/review/provider-registry.ts`, `src/review/api-providers.ts`, `src/review/qwen.ts`, `src/review/omp-openrouter.ts`, `src/review/json-object.ts`, `src/muse/complete.ts`, and `src/decisions/gate.ts`. Most external effects go through the injectable `Run` from `src/ship/run.ts`/`src/ship/types.ts` (`gh`, `git`, child processes).

## Review notes

- Check any new interpolated field in `src/ship/muse-verdict-comment.ts` goes through `safeVerdictText`, `kbToken`, or `evidenceToken`, and that caps, marker rewriting, and the CP02 decimal/billing/acceptance gate stay intact.
- Check changes to guards or actions in `src/ship/review-continuum.machine.ts` against snapshot validation in the same file and projection in `src/ship/review-continuum-persistence.ts`; a transition that does not record via `markApplied` breaks `sendReviewEvent` acceptance detection.
- Check `src/ship/review-node.ts` writers against `decodeLog`: any new event, field, or tier change must still fold legally and keep tier equal to the `escalate` count.
- Check `src/ship/review-hierarchy.ts` for leg order, credential skips, sticky-session reset on total failure, and score/comment consistency; check `src/ship/opengrep.ts` pin, rule-id filtering, and added-line filtering together.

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
- `src/ship/review-run.machine.ts`
