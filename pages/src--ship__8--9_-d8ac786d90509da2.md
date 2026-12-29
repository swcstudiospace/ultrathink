<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"9f010bb4f0f35d6f249532493345c923d9bca7d6a9bc917595e010d8507ed834","sourceSha":"3d76ff9657f9b1028cff2b62e805eb04b8089f62","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` renders review verdicts and escalation markers, runs deterministic and multi-model reviews, and records per-PR review state for later runs.

## Interface

- `src/ship/muse-verdict-comment.ts`: exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; the latter two invoke `gh api` through an injectable `Run`.
- `src/ship/muse-work-order.ts`: exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts`, `src/ship/policy.ts`, `src/ship/precheck.ts`, `src/ship/pr-body.ts`: export `SHIP_CLI`/`shipNudge`, `shipApplies`, `shipPrecheck`, and `buildPr` respectively.
- `src/ship/opengrep.ts`: exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, and `runOpengrepStage`.
- `src/ship/review-continuum.machine.ts`: exports `REVIEW_CONTINUUM_VERSION`, escalation/handoff/context/event types, `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`.
- `src/ship/review-hierarchy.ts`: exports `HierarchyLeg`, `HierarchySession`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, provider/input/outcome types, `reviewWithHierarchy`, and `completeWithHierarchy`.
- `src/ship/review-memory.ts`: exports `PriorNotes` and `priorNotes`.
- `src/ship/review-node.ts`: exports node/phase/log types, `REVIEW_HELD_REASONS`, `reviewNodeKey`, `nodeForHead`, `latestNode`, `ensureReviewNode`, phase query/mutation helpers including `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, plus `REVIEW_NODE_MARKER`, `REVIEW_NODE_CHECK_PREFIX`, serialise/parse/render functions.
- `src/ship/review-tiers.ts`: exports `ReviewTier`, tier model constants, `resolveReviewTiers`, `ESCALATION_UNRESOLVED_ROUNDS`, `EscalationDecision`, and `evaluateEscalation`.
- `src/ship/run.ts`: exports `defaultRun`, a synchronous `Run` implementation.

## Contracts

- `buildVerdictComment` in `src/ship/muse-verdict-comment.ts` strips disposition-marker and HTML-comment lines, replaces comment/ledger/continuum delimiters, collapses whitespace, renders `reviewerSha` only when it matches 40 hex characters, caps located/unlocated ledger findings at 50 each and legacy findings at 10, and appends the ledger block last when a ledger is supplied. `cp02Line` renders a figure only for a plain decimal string when billing is complete and `acceptedTasks >= 1`; otherwise it renders a not-computable phrase. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty body; `upsertVerdictComment` returns `{ok:false,error}` truncated to 200 characters on failure and creates or patches only the marker comment from the two named bot logins.
- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless engine, `owner/repo` shape, ref kind/positive integer, non-empty task/requester, trigger kind, and optional 7–64 hex `head_sha` validate; `buildWorkOrderMarker` escapes `-->` as `--\u003e`. `detectCycling` counts findings only from rounds after the first and returns one with count at least 2. `buildEscalationTask` truncates to 2000 characters.
- `shipNudge` in `src/ship/nudge.ts` returns `undefined` when stop-hook-active, plan-less, skill-inapplicable, already merged/blocked/nudged, or precheck fails. `shipPrecheck` in `src/ship/precheck.ts` requires a named non-base branch ahead of `origin/<​base>`.
- `parseOpengrepOutput` in `src/ship/opengrep.ts` throws on missing `results` or any engine error; `opengrepFindingsFromOutput` keeps only vendored rule ids on added diff lines. Binary resolution probes `OPENGREP_BIN`, then PATH, then a pinned Linux-x64 download whose SHA-256 must match before rename/execution; scan failures become `status:"failed"` stage runs, unscannable/deleted/oversized/binary files are skipped, and the temporary scan directory is removed in `finally`.
- `src/ship/review-continuum.machine.ts` guards round sequence/in-flight state, cap escalation, new-head fixes, final scores bound to the current non-return head, and merge on green CI for the scored head. `sendReviewEvent` rejects duplicate `eventId`s before sending and treats absence of the id in `appliedEventIds` as refusal. `restoreReviewContinuum` throws when context or state-value validation fails, including cap, round, score/CI binding, escalation, and handoff checks.
- `reviewWithHierarchy` and `completeWithHierarchy` in `src/ship/review-hierarchy.ts` skip uncredentialed legs, try a sticky winning leg first, clear stickiness on total failure, and reject completed completer replies whose score/findings are inconsistent (maximum score with comments, or below-maximum with none). `completeWithHierarchy` shares one deadline across legs.
- `priorNotes` in `src/ship/review-memory.ts` includes only `provenance==="incumbent"` findings with open/disputed or waived/false-positive dispositions, sorted by severity, capped at 120 notes and 40,000 characters, fenced with a random nonce.
- `decodeLog` in `src/ship/review-node.ts` rejects logs exceeding node/transition/text/tier bounds, with mismatched repo/pr/key, duplicate keys, tier not equal to escalation count, non-latest nodes neither landed nor superseded, or phase histories that do not fold through the kernel as recorded. `applyPhaseEvent` throws on kernel refusal.
- `evaluateEscalation` in `src/ship/review-tiers.ts` triggers at 2 unresolved rounds or a non-blank repeated key, escalates one tier if available, otherwise returns `hold`.
- `defaultRun` in `src/ship/run.ts` never throws: timeout yields 124, signal kill 128, spawn failure 127, and `MUSE_BOT_SECRET_ENVS` are removed from the inherited environment.

## Connections

These files depend on `src/ship/findings.ts`, `src/ship/types.ts`, `src/ship/run.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/security.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/claude-review.ts`, `src/ship/muse-review.ts`, `src/ship/git-safe-diff.ts`, and `src/ship/muse-bot.ts`. They also use `xstate` and `src/continuum/kernel/driver.ts`/`phase-state.machine.ts`, review provider modules under `src/review` and `src/muse`, `src/claude/state.ts`, `src/decisions`, `src/redact.ts`, `src/track/gateway.ts`, and external `gh`, `git`, `curl`, and `opengrep` processes.

## Review notes

Check any change to marker strings, sanitiser replacements, ledger placement, or continuum replacement in `src/ship/muse-verdict-comment.ts` against forged-marker and split-line inputs, and keep caps and the CP02 decimal/billing guard aligned. For `src/ship/muse-work-order.ts` and `src/ship/review-node.ts`, verify builder/parser round-trips and that validation rejects foreign, tampered, or cross-PR payloads. For `src/ship/review-continuum.machine.ts`, test duplicate, out-of-order, return-head, stale-CI, and snapshot-restore cases. For `src/ship/review-hierarchy.ts` and `src/ship/opengrep.ts`, verify credential skipping, sticky-leg clearing, deadline sharing, pinned-hash failure, and added-line filtering.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`

## Files

- `src/ship/muse-verdict-comment.ts`
- `src/ship/muse-work-order.ts`
- `src/ship/nudge.ts`
- `src/ship/opengrep.ts`
- `src/ship/policy.ts`
- `src/ship/pr-body.ts`
- `src/ship/precheck.ts`
- `src/ship/review-continuum.machine.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
