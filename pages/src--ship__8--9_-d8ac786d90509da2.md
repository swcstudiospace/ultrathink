<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"6b1bb3880caa5523d008d9ddf25c8be958015e493dd03d5687aa93d67e192b24","sourceSha":"31497d0941f67d126d2a2b5c29116885257f5baf","sources":["src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-tiers.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts","src/ship/signals.ts","src/ship/stage-toggles.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements PR shipping support in `src/ship`, including local readiness checks, PR-body construction, multi-model review, deterministic security stages, escalation tiers, and Session Lane work-order marking.

## Interface

`src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `src/ship/pr-body.ts` exports `buildPr`.

`src/ship/review-hierarchy.ts` exports `HierarchyLeg`, `HierarchySession`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, `completeWithHierarchy`, and related input, seam, and outcome types. `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`. `src/ship/review-tiers.ts` exports tier constants, `ReviewTier`, `resolveReviewTiers`, `ESCALATION_UNRESOLVED_ROUNDS`, `EscalationDecision`, and `evaluateEscalation`.

`src/ship/security.ts` exports `securityStageEnabled`, `PrDiff`, `parseDiffChangedFiles`, `parseDiffAddedLines`, `SecurityOutcome`, and `runSecurityStages`, which calls `runScaStage` in `src/ship/sca.ts` and `runOpengrepStage` in `src/ship/opengrep.ts`. The latter files also export their pure parsers and cores: `parseBunAudit`, `parseNpmAudit`, `parseAcceptedRisk`, `matchAcceptedRisk`, `scaFindingsFromAudits`, `applyScaWaivers`, `npmInstalledVersions`, `bunInstalledVersions`, `touchesDependencyFiles`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, and `opengrepFindingsFromOutput`.

`src/ship/stage-toggles.ts` exports `SHIP_STAGE_KEYS`, `parseStageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`. `src/ship/signals.ts` exports `ShipDiff`, `verificationFileName`, `gsdToolsCandidates`, `lookupGsdTools`, `resolveGsdTools`, `collectSignals`, and `gatherDiff`. `src/ship/run.ts` exports `defaultRun`. `src/ship/muse-work-order.ts` exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.

## Contracts

`shipPrecheck` returns `ok:false` with `ahead:0` or the available branch/base for non-repository, detached HEAD, missing base, base-branch, or no-ahead states; success requires a non-base branch with commits ahead of `origin/<​base>`. `shipApplies` returns false when disabled or `ULTRATHINK_SHIP=0`, true for an empty skill list, otherwise requires a skill-name prefix match. `shipNudge` returns undefined for active stop hooks, missing plans, inapplicable skills, merged/blocked/already-nudged ship state, or failed prechecks.

`buildPr` scrubs interpolated text through secret redaction, ASCII-control stripping except newline/tab, and local-path replacement; titles are whitespace-collapsed and truncated to 72 characters.

`reviewWithHierarchy` tries legs in `muse`, `claude`, `qwen`, `deepseek`, `openrouter` order, with a sticky winning leg first when a session is supplied. Credential-absent legs are skipped without spawning. A completer result fails when parsing fails or when score and comments are inconsistent at the maximum or below it. Total failure clears the sticky leg and returns `status:"failed"`, `score:null`, and an error naming each leg. `completeWithHierarchy` applies the same chain, validator, sticky behaviour, and a shared deadline; expired remaining legs are recorded as skipped.

`priorNotes` returns undefined for no eligible incumbent findings, includes only open/disputed or waived/false-positive states, sorts by severity rank, and caps notes, note length, and total block size. `evaluateEscalation` ignores empty repeated keys, triggers at two unresolved rounds or a non-empty repeated key, escalates only while a higher tier exists, otherwise returns `hold`.

`parseWorkOrderMarker` returns undefined for missing markers, malformed JSON, non-object payloads, wrong engine, invalid `owner/repo`, invalid reference, empty task/requester, unknown trigger, or a present `head_sha` not matching 7–64 hex characters. `buildWorkOrderMarker` replaces `-->` inside the JSON with `--\u003e`. `detectCycling` ignores round one, deduplicates within later rounds, and returns only a key recurring at least twice. `buildEscalationTask` includes at most five findings and truncates the complete task to 2000 characters.

`defaultRun` maps timeout to exit 124, signals to 128, and spawn exceptions to 127. `runScaStage` and `runOpengrepStage` convert failures into `status:"failed"` stage runs with empty findings; `runSecurityStages` records disabled stages through `stageRunForResolution` and fails every enabled stage with the same reason when diff acquisition fails.

## Connections

These files depend on sibling types and helpers in `src/ship/types.ts`, `src/ship/findings.ts`, `src/ship/run.ts`, `src/ship/claude-review.ts`, `src/ship/muse-review.ts`, `src/ship/git-safe-diff.ts`, `src/ship/ai-security.ts`, and `src/ship/muse-bot.ts`; on `src/claude/state.ts`, `src/decisions/types.ts`, `src/decisions/gate.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/review/*`, `src/mcp/store.ts`, `src/track/gateway.ts`, and `src/redact.ts`; and on Node/Bun filesystem, process, crypto, path, and temporary-directory APIs.

## Review notes

Check builder/parser symmetry and validation in `src/ship/muse-work-order.ts`, score-consistency and sticky-session clearing in `src/ship/review-hierarchy.ts`, tier env names and model defaults in `src/ship/review-tiers.ts`, introduced-only and waiver matching in `src/ship/sca.ts`, added-line and vendored-rule filtering in `src/ship/opengrep.ts`, config-over-env precedence and malformed-value handling in `src/ship/stage-toggles.ts`, tracked project-local tool exclusion in `src/ship/signals.ts`, and secret stripping in `src/ship/run.ts` and `src/ship/pr-body.ts` when any of those areas change.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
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
- `src/review/omp-openrouter.ts`

## Files

- `src/ship/muse-work-order.ts`
- `src/ship/nudge.ts`
- `src/ship/opengrep.ts`
- `src/ship/policy.ts`
- `src/ship/pr-body.ts`
- `src/ship/precheck.ts`
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
- `src/ship/sca.ts`
- `src/ship/security.ts`
- `src/ship/signals.ts`
- `src/ship/stage-toggles.ts`
