<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"096c570d555406fe969f7794ecce04cfd2ce0589debbeeb1ebf64dadf318931c","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts","src/ship/signals.ts","src/ship/stage-toggles.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` decides whether finished work should be shipped, builds its PR text, runs deterministic and model-based review stages, and records their findings for scoring.

## Interface

- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; the latter returns a `block` stop-hook decision or `undefined`.
- `src/ship/policy.ts` exports `shipApplies(config, skillName, env)`, called by `shipNudge`.
- `src/ship/precheck.ts` exports `shipPrecheck(cwd, run)`, returning branch, base, ahead count, and a reason.
- `src/ship/pr-body.ts` exports `buildPr(record, assessment)`, returning `{title, body}`.
- `src/ship/signals.ts` exports `collectSignals`, `gatherDiff`, `lookupGsdTools`, `resolveGsdTools`, `gsdToolsCandidates`, and `verificationFileName`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, and `runOpengrepStage`.
- `src/ship/sca.ts` exports `SCA_STAGE`, audit parsers `parseBunAudit`/`parseNpmAudit`, `scaFindingsFromAudits`, `applyScaWaivers`, version extractors, `touchesDependencyFiles`, and `runScaStage`.
- `src/ship/security.ts` exports `PrDiff`, `parseDiffChangedFiles`, `parseDiffAddedLines`, `securityStageEnabled`, and `runSecurityStages`, which calls the SCA, Opengrep, and AI-security stages.
- `src/ship/review-hierarchy.ts` exports `createHierarchySession`, `usesHierarchyReviewer`, `hierarchyEnabled`, `anyHierarchyLegCredentialed`, `resolveHierarchyOpenRouterModel`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`.
- `src/ship/review-memory.ts` exports `priorNotes(ledger)`.
- `src/ship/stage-toggles.ts` exports `parseStageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`.
- `src/ship/run.ts` exports `defaultRun`, the synchronous child-process runner used as the default `Run` implementation across these files.

## Contracts

- `shipNudge` returns `undefined` when the stop hook is already active, there is no plan, no skill, `shipApplies` is false, the ship phase is `merged`/`blocked`, a nudge was already recorded, or the precheck lacks `ok`, branch, or base.
- `shipApplies` is false when config is disabled or `ULTRATHINK_SHIP=0`; with an empty skill list it applies, otherwise the skill name must start with a configured prefix.
- `shipPrecheck` succeeds only on a non-base branch with at least one commit ahead of `origin/<​base>`; detached HEAD, missing base, being on base, and zero-ahead all return `ok:false`.
- `buildPr` passes interpolated text through `scrub`, which applies `redactSecrets`, strips ASCII control characters except newline and tab, and replaces absolute local paths; titles are truncated to 72 characters.
- `parseOpengrepOutput` throws on malformed JSON, a missing results array, or engine-reported errors; `opengrepFindingsFromOutput` keeps only vendored-rule matches on diff-added lines. `runOpengrepStage` converts failures into a `failed` `StageRun` with empty findings.
- SCA findings are only advisories present at head and absent at base; `applyScaWaivers` waives only still-open ledger findings matching an accepted-risk waiver. `parseAcceptedRisk` returns no acceptances for absent or malformed input, while malformed Bun/npm audit output throws in the parsers.
- In `review-hierarchy.ts`, legs run sequentially in the order muse, claude, qwen, deepseek, openrouter unless a sticky session reorders them; credential-missing legs are skipped, a reply scoring maximum with comments or below maximum without comments fails that leg, and total failure returns a `failed` result naming each leg.
- `defaultRun` returns exit `127` on spawn failure, `124` on timeout, and `128` on signal termination, and removes `MUSE_BOT_SECRET_ENVS` keys from the inherited environment.
- Stage toggles resolve config over env over default-on; malformed env or config values disable the stage and produce a `failed` stage run, while `parseShipStageToggles` throws on unknown keys or non-boolean values.

## Connections

- These files depend on `src/claude/state.ts`, `src/decisions/types.ts`, `src/decisions/gate.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/mcp/store.ts`, `src/redact.ts`, `src/track/gateway.ts`, and sibling `src/ship` modules for findings, types, diff safety, review prompts, and providers.
- Runtime dependencies are Node/Bun APIs for filesystem, crypto, path, and process execution, plus external commands invoked through `Run`: `git`, `gh`, `curl`, `bun`, `npm`, `node`, and `opengrep`.

## Review notes

- Check guard-order changes in `shipNudge` and `shipApplies`, especially once-per-session behaviour via `nudgedAt`.
- Check that new stages remain independently degradable in `runSecurityStages` and still emit a `StageRun` when disabled, malformed, or failed.
- Check diff parsing in `security.ts` against quoted paths, hunk boundaries, and added-line numbering, since Opengrep filtering depends on it.
- Check hierarchy changes for credential gating, sticky-leg updates, score/comment consistency, and that failures never synthesize a score.
- Check `pr-body.ts` scrubbing whenever a new field is interpolated, and SCA changes for base-versus-head comparison and waiver expiry handling.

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
