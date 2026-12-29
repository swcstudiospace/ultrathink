<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"69887a37dc520a0e9416fa47cfb76664bc72918a926a6d4285fcfda201ae38e9","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds the human- and machine-readable outputs of the automated review-and-ship flow and orchestrates reviewer selection, escalation, and recording across runs.

## Interface

- `src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; the latter two shell out to `gh api` and match only comments from `muse-code-review[bot]` or `github-actions[bot]`.
- `src/ship/muse-work-order.ts` exports `ESCALATION_REQUIRES`, `WorkOrder`, `WorkOrderTriggerKind`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/pr-body.ts` exports `buildPr`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`.
- `src/ship/review-continuum.machine.ts` exports `REVIEW_CONTINUUM_VERSION`, `ReviewEscalationRecord`, `ReviewHandoffRecord`, `ReviewContinuumContext`, `ReviewContinuumEvent`, `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`.
- `src/ship/review-hierarchy.ts` exports `HierarchySession`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, `completeWithHierarchy`, and related input/outcome/seam types.
- `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`; `src/ship/review-node.ts` exports the node types plus `reviewNodeKey`, `nodeForHead`, `latestNode`, `ensureReviewNode`, `reviewNodePhase`, `reviewNodeHoldReason`, `reviewNodeGateQuestion`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, `REVIEW_NODE_MARKER`, `REVIEW_NODE_CHECK_PREFIX`, serialise/parse/render helpers; `src/ship/review-tiers.ts` exports `ReviewTier`, the tier env/model constants, `resolveReviewTiers`, `ESCALATION_UNRESOLVED_ROUNDS`, and `evaluateEscalation`; `src/ship/run.ts` exports `defaultRun`.

## Contracts

- Verdict rendering neutralises interpolated text: `stripDispositionMarkerLines` drops lines containing `muse-disposition:` or matching `F-\d+ (false-positive|waived|disputed)` plus the following line when the token appears, and drops lines containing the ledger marker or ``, `--!>`, ledger/disposition markers and `review-continuum:` with `_` and collapses whitespace; `kbToken` also replaces `,;` and markdown/HTML metacharacters. `reviewerSha` renders only when it matches `/^[0-9a-f]{40}$/`; the CP02 figure renders only when it matches `/^-?\d+(\.\d+)?$/`, billing is complete, and accepted tasks ≥ 1, otherwise it renders as not computable. Every pre-existing line has `review-continuum:` rewritten to `review-continuum_` before caller-supplied `continuum` lines are spliced in; a ledger, when present, is appended via `ledgerCommentBlock` after all other lines. Without a ledger, addressed counts derive from earlier-round findings absent from the final round and outstanding findings are capped at 10 with 140-char truncation; with a ledger, outstanding findings come from `isOpenForScoring`, are grouped located/unlocated, capped at 50 each, and confirmed addressed findings are capped at 50.
- `readVerdictCommentBody` returns `undefined` on any non-zero `gh` exit or empty body; `upsertVerdictComment` returns `{ok:false, error}` (error truncated to 200 chars) on lookup, PATCH, POST, or a non-positive-integer created id, and `{ok:true, action, id}` otherwise.
- `buildWorkOrderMarker` escapes `-->` as `--\u003e`; `parseWorkOrderMarker` tries successive ` -->` suffix positions, then requires `engine==="wonder"`, `repo` matching `owner/repo`, a positive-integer `ref.number`, non-empty `task` and `requester`, a known trigger kind, and optional `head_sha` matching 7–64 hex chars, else returns `undefined`. `detectCycling` counts findings only from rounds after the first, returning the most-recurrent key with count ≥ 2. `buildEscalationTask` caps output at 2000 chars and lists at most 5 findings at 140 chars each.
- `shipNudge` returns `undefined` when the stop hook is already active, there is no plan, the skill does not apply, the ship phase is `merged`/`blocked` or already nudged, or the precheck lacks branch/base. `shipApplies` is false when disabled or `ULTRATHINK_SHIP==="0"`, true for any skill when the list is empty, else prefix-match. `shipPrecheck` rejects non-git, detached HEAD, missing origin default branch, being on the base, or ≤ 0 commits ahead.
- `parseOpengrepOutput` throws on malformed JSON, a missing `results` array, or any engine-reported error; it skips results whose check id lacks `muse.`, or with empty path or non-positive line, and maps `muse_severity` when listed in `FINDING_SEVERITIES`, else ERROR→major, WARNING→minor, else nit. `opengrepFindingsFromOutput` keeps only matches whose rule id is in the known set (when supplied) and whose line is in the diff's added-lines map. `runOpengrepStage` returns a `failed` stage rather than throwing for binary-resolution failure, unexpected scan exit codes (0 and 1 accepted), or thrown errors; it skips unscannable paths, files over 512 KiB, binary content, and files `git show` cannot produce, and always removes its temp scan directory.
- The continuum machine accepts `ROUND_STARTED` only for `roundsUsed+1` with no round in flight, `ROUND_COMPLETED` only for the next/in-flight round; `FINAL_SCORE` requires the head to be current and not `returnHeadSha`; `FIX_PUSHED` requires a head different from both current and return heads; `MERGE` requires `ciGreen`, `ciHeadSha===headSha`, a non-null `finalScore`, and `scoreHeadSha===headSha`. A new head clears CI and score state. `sendReviewEvent` refuses duplicate `eventId`s before sending and treats absence of the id in `appliedEventIds` as refusal. `restoreReviewContinuum` throws when the recorded context fails its bounded/cross-field validation (including `maxRounds` ≤ the env-resolved cap, `roundsUsed ≤ maxRounds`, escalation/handoff coherence) or when the state value disagrees with the context.
- Hierarchy legs are skipped when their credential check fails; a completer reply is rejected when it fails to parse or when score and comment emptiness disagree with `GREPTILE_MAX_SCORE`; `reviewWithHierarchy` and `completeWithHierarchy` try the sticky leg first, clear stickiness when all legs fail, and return an error naming each leg. `completeWithHierarchy` gives each leg only the remaining time budget and skips later legs once it is spent.
- `priorNotes` includes only `provenance==="incumbent"` findings whose disposition maps to open (`open`/`disputed`) or closed-by-maintainer (`waived`/`false-positive`), sorts by severity rank, and caps at 120 notes, 300 chars per body, and 40 000 block chars, fencing the block with a random nonce and replacing `<​<​<​`/`>>>` in bodies.
- Review-node phase truth is folded through the kernel machine on every read; `applyPhaseEvent` throws when the kernel refuses, leaving the node unchanged. `decodeLog` (used by both parse entry points) rejects logs over 256 nodes or 1024 transitions per node, out-of-range text fields, nodes whose key does not recompute or whose repo/pr differ from the log's, histories that do not fold as recorded, tiers not equal to the recorded escalation count, and non-latest nodes that are neither landed nor superseded.
- `evaluateEscalation` triggers at ≥ 2 unresolved rounds or a non-blank repeated finding key, escalates one tier while a next rung exists, and otherwise returns `hold`. `defaultRun` never throws: timeout maps to exit 124, signal kill to 128, spawn failure to 127, with a 120 000 ms default timeout.

## Connections

- `src/ship/muse-verdict-comment.ts` depends on `src/ship/findings.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/run.ts`, and `src/ship/types.ts`.
- `src/ship/muse-work-order.ts` depends only on `src/ship/types.ts`; `src/ship/nudge.ts` on `src/claude/state.ts`, `src/ship/policy.ts`, `src/track/gateway.ts`, and `src/ship/types.ts`; `src/ship/pr-body.ts` on `src/claude/state.ts`, `src/decisions/types.ts`, and `src/redact.ts`; `src/ship/precheck.ts` and `src/ship/run.ts` on `src/ship/types.ts`, with `src/ship/run.ts` also importing `src/ship/muse-bot.ts`.
- `src/ship/opengrep.ts` depends on `src/ship/findings.ts`, `src/ship/run.ts`, `src/ship/security.ts`, and Node fs/crypto/os/path; it executes `git show`, `curl`, and the resolved Opengrep binary.
- `src/ship/review-continuum.machine.ts` depends on `xstate` and `src/ship/muse-fix-loop.ts`; `src/ship/review-node.ts` on `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`.
- `src/ship/review-hierarchy.ts` depends on `src/decisions/gate.ts`, `src/mcp/store.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/redact.ts`, `src/review/omp-openrouter.ts`, `src/review/api-providers.ts`, `src/review/provider-registry.ts`, `src/review/json-object.ts`, `src/review/qwen.ts`, and within `src/ship` on `claude-review.ts`, `git-safe-diff.ts`, `muse-review.ts`, `run.ts`, and `types.ts`; `src/ship/review-memory.ts` on `src/ship/findings.ts`; `src/ship/review-tiers.ts` on `src/ship/review-hierarchy.ts` for the `HierarchyLeg` type.

## Review notes

- Check sanitiser changes against forged ledger, disposition, continuum, and HTML-comment markers in every interpolated field, including the ledger-absent path and the KB `as_of`/`head_sha` fields, which pass through `safeVerdictText`.
- Verify binary-resolution changes preserve SHA-256 verification before any execution of a downloaded or cached binary, and that new platforms fail as a `failed` stage rather than running an unverified binary.
- Test continuum guards with out-of-sequence, duplicate, return-head, and stale-head events, plus snapshot round-trips and tampered snapshots for each state family.
- When changing hierarchy credential checks, sticky-leg ordering, or score/comment consistency, confirm an all-legs failure still names every leg and never fabricates a score; check `completeWithHierarchy` budget exhaustion leaves later legs unsent.
- Confirm node-log validation stays ahead of rendering: any new field must be bounded, folded, and rendered through `renderRecordText`, and tier changes must remain derivable from recorded `escalate` events.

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
- `src/ship/review-continuum.machine.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
