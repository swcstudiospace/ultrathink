<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"6a31dce1aaef7f722c88666ea2fca74a957bbe831c8acb77c33cd7d8a5037767","sourceSha":"fc72c0139a146129196093daef715d8de2f4b9a3","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-run.machine.ts","src/ship/review-tiers.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements PR review orchestration, verdict reporting, escalation, and ship-readiness checks under `src/ship`.

## Interface

- `src/ship/muse-verdict-comment.ts`: `MUSE_VERDICT_MARKER`, `buildVerdictComment`, `readVerdictCommentBody`, `upsertVerdictComment` build and create-or-update the single marker-tagged PR comment via `gh api`.
- `src/ship/muse-work-order.ts`: `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, `buildEscalationTask`, plus `WorkOrder`, `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`.
- `src/ship/nudge.ts`: `SHIP_CLI`, `shipNudge`; `src/ship/policy.ts`: `shipApplies`; `src/ship/precheck.ts`: `shipPrecheck`; `src/ship/pr-body.ts`: `buildPr` returns `{title, body}`.
- `src/ship/opengrep.ts`: `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `runOpengrepStage`.
- `src/ship/review-continuum.machine.ts`: `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, `sendReviewEvent` and related context/event types. `src/ship/review-continuum-persistence.ts`: `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, `restoreReviewContinuumFromNode`.
- `src/ship/review-node.ts`: node log creation, phase and domain transitions, serialisation/parsing and rendering, including `ensureReviewNode`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, `serialiseReviewNodeLog`, `parseReviewNodeLog`, `parseReviewNodeCheckText`, `renderReviewNodeLog`.
- `src/ship/review-hierarchy.ts`: `reviewWithHierarchy`, `completeWithHierarchy`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`. `src/ship/review-memory.ts`: `priorNotes`. `src/ship/review-tiers.ts`: `resolveReviewTiers`, `evaluateEscalation`. `src/ship/review-run.machine.ts`: `runReviewRun` driven by host-supplied `ReviewRunPorts`. Callers outside the given sources are not shown.

## Contracts

- Verdict rendering passes interpolated text through `safeVerdictText`/`kbToken`/`evidenceToken` paths shown in the code, caps several lists, renders `reviewerSha` only when it matches 40 hex digits, and renders the CP02 figure only for a plain decimal with complete billing and at least one accepted task. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty body; `upsertVerdictComment` returns `{ok:false, error}` on `gh` failure or non-positive created id.
- `parseWorkOrderMarker` returns `undefined` unless engine, repo form, ref, task, trigger kind, requester, and optional `head_sha` pass its checks; marker building replaces `-->` with `--\u003e`. `detectCycling` counts findings only after round 1 and requires at least two recurrences.
- `shipNudge` returns `undefined` for active stop hook, missing plan/skill, inapplicable policy, merged/blocked/already-nudged ship state, or failed precheck. `shipApplies` is false when disabled or `ULTRATHINK_SHIP=0`; an empty skill list applies to any skill, otherwise prefix match. `shipPrecheck` fails for non-repo, detached HEAD, missing base, being on base, or no commits ahead.
- `parseOpengrepOutput` throws on missing results array or engine errors. `opengrepFindingsFromOutput` keeps only vendored-rule matches on added diff lines. `runOpengrepStage` returns a `failed` `StageRun` for binary/scan/parse failures, skips unscannable, oversized, or NUL-containing files, verifies the pinned linux-x64 SHA-256 before execution, and caps scan timeout at 240,000 ms.
- Continuum guards require sequential rounds, forbid final score from the return head or non-current head, clear CI/score state on `FIX_PUSHED`, and allow `MERGE` only with green CI bound to the scored head. Duplicate `eventId`s are refused by `sendReviewEvent`. Snapshot restore validates context shape, ranges, state/context agreement, and cross-field bindings, throwing on mismatch. Node projection is prefix-only; divergence returns `{appended:0, diverged:true}`. Node-log decoding rejects bad identity binding, duplicate keys, illegal kernel folds, tier/escalation-count mismatch, unbounded text, or non-latest mid-flight nodes.
- Hierarchy legs run sequentially, not in parallel; credential-absent legs are skipped, score/comment inconsistency fails a leg, and total failure returns `status:"failed"`, `score:null`, with per-leg errors. `priorNotes` includes only `incumbent` findings, caps notes/chars/block size, and returns `undefined` when empty. Tier escalation triggers at two unresolved rounds or a non-blank repeated finding key, escalates one rung, or returns `hold` when exhausted.

## Connections

- Findings and scoring: `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/fix-loop-record.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, `src/ship/security.ts`, `src/ship/types.ts`.
- Execution and GitHub/git access: `src/ship/run.ts`, `src/ship/git-safe-diff.ts`, `src/ship/claude-review.ts`, `src/ship/muse-review.ts`.
- Continuum kernel: `src/continuum/kernel/xstate/xstate.esm.js`, `src/continuum/kernel/driver.ts`, `src/continuum/kernel/phase-state.machine.ts`; round caps from `src/ship/round-cap.ts`; fix-loop rules/types from `src/ship/fix-loop-rules.ts` and `src/ship/muse-fix-loop.ts`.
- Providers: `src/review/provider-registry.ts`, `src/review/api-providers.ts`, `src/review/qwen.ts`, `src/review/omp-openrouter.ts`, `src/review/json-object.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/decisions/gate.ts`, `src/mcp/store.ts`.
- Ship inputs and redaction: `src/claude/state.ts`, `src/decisions/types.ts`, `src/redact.ts`, `src/track/gateway.ts`.

## Review notes

- Check any change to markers, base64 blocks, or JSON shapes against the parsers in the same files: verdict ledger, work-order marker, review-node log, and continuum snapshot.
- Check sanitisation changes field-by-field in the verdict, PR body, KB/CP02 lines, TREX evidence, and node rendering; interpolated values have different tokenisers.
- Check caps and truncation: findings lists, escalation task length, hierarchy error length, prior-notes bounds, node-log bounds, and snapshot history/applied-id bounds.
- Check head binding after fixes: new heads must clear CI and score state, the return head must remain unscoreable, and node supersession must remain recorded once.
- Check failure paths remain distinct: verdict/comment `gh` failures are returned, Opengrep stage failures become failed stage runs, continuum restore/decode failures reject, and hierarchy exhaustion names every skipped or failed leg.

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
