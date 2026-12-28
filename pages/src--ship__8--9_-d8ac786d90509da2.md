<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"533c2a1203b62602e7bee5ef9b9bef973812f035a4428fc53e9860d2195e489b","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts","src/ship/signals.ts","src/ship/stage-toggles.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship flow's gating checks, review orchestration, deterministic security stages, escalation markers, and PR and nudge construction.

## Interface

- `src/ship/muse-work-order.ts` exports `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`; no caller is shown inside the module excerpt.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `shipNudge` calls `shipApplies` from `src/ship/policy.ts`, which also exports `shipApplies`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, and `runOpengrepStage`; `src/ship/security.ts` calls `runOpengrepStage`.
- `src/ship/pr-body.ts` exports `buildPr`; `src/ship/precheck.ts` exports `shipPrecheck`; neither has a shown caller.
- `src/ship/review-hierarchy.ts` exports `HierarchyLeg`, `HierarchySession`, `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `HierarchyProviderSeams`, `HierarchyReviewInput`, `HierarchyCompletionOutcome`, `HierarchyCompletionInput`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`; `src/ship/security.ts` uses its seam and session types.
- `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`; `src/ship/run.ts` exports `defaultRun`, used as the default `Run` in `src/ship/opengrep.ts`, `src/ship/sca.ts`, `src/ship/security.ts`, `src/ship/signals.ts`, and `src/ship/review-hierarchy.ts`.
- `src/ship/sca.ts` exports `SCA_STAGE`, `ScaAdvisory`, `advisorySeverityToFinding`, `parseBunAudit`, `parseNpmAudit`, `AcceptedRisk`, `parseAcceptedRisk`, `matchAcceptedRisk`, `ScaWaiver`, `ScaCoreResult`, `scaFindingsFromAudits`, `applyScaWaivers`, `npmInstalledVersions`, `bunInstalledVersions`, `ScaStageResult`, `touchesDependencyFiles`, and `runScaStage`; `src/ship/security.ts` calls `runScaStage`.
- `src/ship/security.ts` exports `securityStageEnabled`, `PrDiff`, `parseDiffChangedFiles`, `parseDiffAddedLines`, `SecurityOutcome`, and `runSecurityStages`; it calls the SCA, Opengrep, and AI-security stages.
- `src/ship/signals.ts` exports `ShipDiff`, `verificationFileName`, `gsdToolsCandidates`, `GsdToolsLookup`, `GsdToolsInput`, `lookupGsdTools`, `resolveGsdTools`, `collectSignals`, and `gatherDiff`; no caller is shown.
- `src/ship/stage-toggles.ts` exports `ShipStageKey`, `SHIP_STAGE_KEYS`, `StageToggleEnvParse`, `parseStageToggleEnv`, `StageToggleResolution`, `StageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`; `src/ship/security.ts` calls `resolveStageToggle` and `stageRunForResolution`.

## Contracts

- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless the engine, repo form, ref kind and positive integer number, non-empty task and requester, known trigger kind, and optional hex `head_sha` all validate; `buildWorkOrderMarker` escapes `-->` as `--\u003e`, and parsing retries later ` -->` occurrences when JSON parsing fails. `detectCycling` ignores the first round, counts each finding once per later round, and returns only a count of at least two. `buildEscalationTask` truncates the whole task to 2,000 characters.
- `shipNudge` in `src/ship/nudge.ts` returns `undefined` when the stop hook is active, there is no plan or skill, `shipApplies` is false, the phase is `merged` or `blocked`, a nudge already occurred, or the precheck lacks branch or base. `shipApplies` in `src/ship/policy.ts` returns false when config is disabled or `ULTRATHINK_SHIP` is `"0"`, true for an empty skills list, and otherwise requires a skill-name prefix match.
- `parseOpengrepOutput` in `src/ship/opengrep.ts` throws when the JSON lacks a results array or reports engine errors; `opengrepFindingsFromOutput` keeps only vendored rule ids matching `vendoredRuleIds` and lines present in the diff's added-lines map. `runOpengrepStage` converts failures into a `failed` `StageRun` with empty findings, skips unscannable paths, binary-looking or NUL-containing content, and files over 512 KiB, and always removes its scan directory.
- `buildPr` in `src/ship/pr-body.ts` passes interpolated text through secret redaction, ASCII control-character removal except newline and tab, and local-path replacement; titles are capped at 72 characters with an ellipsis. `shipPrecheck` in `src/ship/precheck.ts` fails for a non-repository, detached HEAD, unknown base, being on the base branch, or zero commits ahead.
- `reviewWithHierarchy` in `src/ship/review-hierarchy.ts` tries legs in `muse`, `claude`, `qwen`, `deepseek`, `openrouter` order, or a sticky winning leg first; credential-missing legs are skipped, completer legs reject a maximum score with comments or a lower score without comments, and total failure returns a `failed` `ReviewResult` with `score: null`. `completeWithHierarchy` shares one deadline across legs and applies optional `validate` rejection per leg.
- `priorNotes` in `src/ship/review-memory.ts` includes only `incumbent` findings whose disposition maps to `open` or `closed-by-maintainer`, sorts by severity rank, caps output at 120 notes and 40,000 characters, truncates bodies, and replaces `<​<​<​` and `>>>` inside note bodies.
- `defaultRun` in `src/ship/run.ts` deletes `MUSE_BOT_SECRET_ENVS` keys from the inherited environment, returns exit code 124 on timeout, 128 on signal termination, and 127 on spawn failure.
- `parseBunAudit` and `parseNpmAudit` in `src/ship/sca.ts` throw on malformed shapes or, for Bun, a missing GHSA id; `parseAcceptedRisk` instead returns an empty list on malformed input, and `matchAcceptedRisk` rejects expired `review_by` entries. `scaFindingsFromAudits` emits only head advisories absent from base, and `applyScaWaivers` waives only ledger findings still `open`.
- `runSecurityStages` in `src/ship/security.ts` resolves toggles before running; a diff failure records the same error on every enabled stage, and disabled stages produce the resolution's run record. Diff scanning in `scanDiff` uses hunk line counts so `--- ` and `+++ ` inside a hunk are not treated as file headers.
- `parseShipStageToggles` in `src/ship/stage-toggles.ts` throws for a non-object value, unknown stage key, or non-boolean stage value; `resolveStageToggle` prefers config over env over default-on, and malformed values resolve to disabled with source `malformed-config` or `malformed-env`.

## Connections

- Shared local types and helpers come from `src/ship/types.ts`, `src/ship/findings.ts`, `src/ship/claude-review.ts`, `src/ship/git-safe-diff.ts`, `src/ship/muse-review.ts`, `src/ship/muse-bot.ts`, and `src/ship/ai-security.ts`, plus session and decision types from `src/claude/state.ts` and `src/decisions/types.ts`.
- Review provider construction depends on `src/muse/complete.ts`, `src/muse/types.ts`, `src/review/api-providers.ts`, `src/review/qwen.ts`, `src/review/omp-openrouter.ts`, `src/review/json-object.ts`, `src/decisions/gate.ts`, and `src/mcp/store.ts`; redaction uses `src/redact.ts` and shell quoting uses `src/track/gateway.ts`.
- External processes invoked through `Run` include `git`, `gh`, `curl`, `bun`, `npm`, `node`, and the resolved Opengrep binary; filesystem access uses Node `node:fs`, `node:path`, `node:os`, and `node:crypto`.

## Review notes

- Check marker changes in `src/ship/muse-work-order.ts` against both emission and parsing: prefix, suffix, escaping, validation regexes, and trigger-kind lists must stay aligned.
- Check any new severity, stage key, or toggle name across `src/ship/sca.ts`, `src/ship/opengrep.ts`, `src/ship/stage-toggles.ts`, and `src/ship/security.ts`, including malformed-value behaviour.
- Check diff-parsing changes in `src/ship/security.ts` for quoted paths, spaces in paths, hunk boundaries, and `/dev/null` headers, because `changedFiles` and `addedLines` drive both the SCA trigger and Opengrep filtering.
- Check credential gating and leg ordering in `src/ship/review-hierarchy.ts` whenever a provider, env var, or model resolver changes; a skipped leg and a failed leg are recorded differently.
- Check `src/ship/pr-body.ts` and `src/ship/signals.ts` for any new interpolated or executed path: `buildPr` relies on `scrub` coverage, and `lookupGsdTools` skips tracked project-local `gsd-tools.cjs` candidates for the first four candidates only.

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
- `src/ship/run.ts`
- `src/ship/sca.ts`
- `src/ship/security.ts`
- `src/ship/signals.ts`
- `src/ship/stage-toggles.ts`
