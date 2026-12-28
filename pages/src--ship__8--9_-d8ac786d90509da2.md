<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"a2f1aa3642859f693a2e6b7e88997d885728d080937f17773ec3f1e3bfadc0da","sourceSha":"6d215e00c69416ebe952966c7de2e33793dca67b","sources":["src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts","src/ship/signals.ts","src/ship/stage-toggles.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements branch-to-PR shipping support: readiness and signal collection, PR text, multi-provider review, deterministic security stages, escalation, and review-state recording.

## Interface

- `src/ship/policy.ts`: `shipApplies`; `src/ship/precheck.ts`: `shipPrecheck`; `src/ship/nudge.ts`: `SHIP_CLI`, `ShipNudge`, `shipNudge`; `src/ship/signals.ts`: `collectSignals`, `gatherDiff`, `lookupGsdTools`, `resolveGsdTools`, `gsdToolsCandidates`, `verificationFileName`.
- `src/ship/pr-body.ts`: `buildPr`, producing a title and body from a session record and optional assessment.
- `src/ship/run.ts`: `defaultRun`, the synchronous `Run` implementation used as the default by git, GitHub CLI, audit, and scan callers in this set.
- `src/ship/review-hierarchy.ts`: `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, `completeWithHierarchy`, plus hierarchy types.
- `src/ship/review-memory.ts`: `priorNotes`; `src/ship/review-tiers.ts`: `resolveReviewTiers`, `evaluateEscalation`, tier constants; `src/ship/muse-work-order.ts`: `ESCALATION_REQUIRES`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, `buildEscalationTask`.
- `src/ship/review-node.ts`: node lifecycle functions including `ensureReviewNode`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `gateReviewNode`, `approveReviewGate`, `escalateReviewNode`, serialisation, parsing, and `renderReviewNodeLog`.
- `src/ship/security.ts`: `runSecurityStages`, `securityStageEnabled`, `parseDiffChangedFiles`, `parseDiffAddedLines`; `src/ship/sca.ts`: `runScaStage` and pure audit parsers/cores; `src/ship/opengrep.ts`: `runOpengrepStage` and pure output parsers/cores; `src/ship/stage-toggles.ts`: `parseStageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, `parseShipStageToggles`.

## Contracts

- `shipPrecheck` returns `ok` only for a non-detached, non-base branch with commits ahead of `origin/<​base>`; `shipNudge` returns `undefined` when already active, planless, inapplicable, merged/blocked, already nudged, or precheck-incomplete.
- `buildPr` passes interpolated text through secret redaction, control-character removal, and local-path replacement; titles are capped at 72 characters.
- `defaultRun` does not throw: spawn failure is exit 127, timeout is 124, signal termination is 128, and missing exit code becomes 1.
- `reviewWithHierarchy` tries muse, claude, qwen, deepseek, then openrouter, skipping uncredentialed legs; a completer result is rejected when score and comments are inconsistent. On total failure it returns a failed result naming each leg. `completeWithHierarchy` applies the same chain under one shared deadline.
- `parseWorkOrderMarker` returns `undefined` unless engine, repo form, ref, task, trigger kind, requester, and optional `head_sha` all validate; `buildWorkOrderMarker` escapes `-->` in JSON. `detectCycling` ignores round 1 and reports a finding recurring in at least two later rounds.
- `runScaStage` reports only `(package, GHSA)` pairs absent from base; matched accepted risks produce waivers, and `applyScaWaivers` waives only still-open findings. `runOpengrepStage` keeps only vendored-rule matches on added diff lines. Either stage converts failures into a `failed` `StageRun` with empty findings.
- `decodeLog` in `src/ship/review-node.ts` rejects oversized, mismatched, duplicate-key, illegally folded, or tier-inconsistent node logs; `applyPhaseEvent` throws on a refused kernel transition.
- `resolveStageToggle` gives config precedence over env over default-on; malformed env or config values disable the stage and produce a `failed` run record.

## Connections

These files depend on shared types and findings in `src/ship/types.ts` and `src/ship/findings.ts`, process execution through `Run`, diff and prompt helpers in `src/ship/claude-review.ts` and `src/ship/git-safe-diff.ts`, continuum kernel types from `src/continuum/kernel/`, Claude session state, decision records, redaction, and provider completers under `src/review/` and `src/muse/`. External effects are via `git`, `gh`, `bun`/`npm audit`, `opengrep`, `node`, and filesystem reads in `src/ship/signals.ts`.

## Review notes

Check marker build/parse round-trips, diff hunk and quoted-path parsing, credential skipping and sticky-leg ordering, score/comment consistency, node supersession and kernel folding, tier counting, stage-toggle precedence, and that new failure paths produce explicit `failed` or `skipped` stage records rather than empty success.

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

- `src/ship/muse-work-order.ts`
- `src/ship/nudge.ts`
- `src/ship/opengrep.ts`
- `src/ship/policy.ts`
- `src/ship/pr-body.ts`
- `src/ship/precheck.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
- `src/ship/sca.ts`
- `src/ship/security.ts`
- `src/ship/signals.ts`
- `src/ship/stage-toggles.ts`
