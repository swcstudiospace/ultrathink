<!-- openwiki:v1 {"module":"src/ship (9/10)","sourcesHash":"ac2a3a0b0f0d68f7849bb8d8c3a7ca8a3f99e6a77d380d3e2fb5d7ae9928cfdf","sourceSha":"20409a333a1d9791b7cbeb67b79ccc87210765c9","sources":["src/ship/review-run.machine.ts","src/ship/review-tiers.ts","src/ship/round-cap.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts","src/ship/signals.ts","src/ship/stage-toggles.ts","src/ship/state.ts","src/ship/types.ts"]} -->
# src/ship (9/10)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase drives the review-fix loop, security stages, ship signals, and locked persistence of ship state for a pull request.

## Interface

- `src/ship/review-run.machine.ts` exports `ReviewRunPorts` and `runReviewRun(state, ports)`, which builds the XState machine with host-provided actors and returns `toPromise(actor)` after subscribing before `actor.start()`.
- `src/ship/review-tiers.ts` exports `ReviewTier`, `TIER1_CLAUDE_MODEL_ENV`, `TIER1_DEFAULT_MODEL`, `TIER2_OPENROUTER_MODEL_ENV`, `TIER2_DEFAULT_MODEL`, `resolveReviewTiers(env)`, `ESCALATION_UNRESOLVED_ROUNDS`, and `evaluateEscalation(input)`.
- `src/ship/round-cap.ts` exports `FIX_LOOP_MAX_ROUNDS_ENV`, `FIX_LOOP_MAX_ROUNDS_DEFAULT`, `resolveFixLoopMaxRounds(env)`, and `resolveFixLoopMaxRoundsInput(maxRounds)`.
- `src/ship/run.ts` exports `defaultRun`, a synchronous `Run` implementation.
- `src/ship/sca.ts` exports `SCA_STAGE`, `ScaAdvisory`, `advisorySeverityToFinding`, `parseBunAudit`, `parseNpmAudit`, `AcceptedRisk`, `parseAcceptedRisk`, `matchAcceptedRisk`, `ScaWaiver`, `ScaCoreResult`, `scaFindingsFromAudits`, `applyScaWaivers`, `npmInstalledVersions`, `bunInstalledVersions`, `ScaStageResult`, `touchesDependencyFiles`, and `runScaStage`.
- `src/ship/security.ts` exports `securityStageEnabled`, `PrDiff`, `parseDiffChangedFiles`, `parseDiffAddedLines`, `SecurityOutcome`, and `runSecurityStages`; it calls the SCA, Opengrep, and AI-security stage runners.
- `src/ship/signals.ts` exports `ShipDiff`, `verificationFileName`, `gsdToolsCandidates`, `GsdToolsLookup`, `GsdToolsInput`, `lookupGsdTools`, `resolveGsdTools`, `collectSignals`, and `gatherDiff`.
- `src/ship/stage-toggles.ts` exports `ShipStageKey`, `SHIP_STAGE_KEYS`, `parseStageToggleEnv`, `StageToggleResolution`, `StageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`.
- `src/ship/state.ts` exports `readShip`, `writeShip`, `archiveShip`, `appendAttempts`, `isFinished`, `sameHead`, `isValidHead`, `headsCompatible`, `isValidRepo`, `isValidPrRef`, `bindShip` with `BindShipResult`, and `markShipMerged` with `MarkShipMergedResult`.
- `src/ship/types.ts` exports the shared config, signal, assessment, review, PR, ship-state, attempt, waiver, and `Run`/`RunResult` types, plus `GREPTILE_MAX_SCORE`, `REVIEWERS`, `JUDGE_MODES`, `MERGE_METHODS`, `DEFAULT_SHIP_CONFIG`, `MAX_ATTEMPTS`, and `MAX_SHIP_HISTORY`.

## Contracts

- `src/ship/review-run.machine.ts` runs `recording -> judging -> judged -> fixing -> checking -> checked -> reviewing -> recording`, with `judged` or `checked` diverting to final `settled` when `outcome` is set; an `unsaved` recording diverts to `settled` with a `needs-fixes` outcome. `filled` throws when a required context value is undefined, and the default `hosted` actors reject.
- `src/ship/round-cap.ts` returns `5` for unset or blank env, accepts only decimal positive safe integers otherwise, and throws naming the variable for malformed values; `resolveFixLoopMaxRoundsInput` applies the same check to an injected number.
- `src/ship/run.ts` never throws: spawn failure becomes exit `127`, timeout `124`, signal kill `128`, and a missing exit code becomes `1`; `MUSE_BOT_SECRET_ENVS` keys are removed from the inherited environment.
- `src/ship/sca.ts` raises findings only for `(package, GHSA)` pairs present at head and absent at base, deduplicates head pairs, maps unknown advisory severity to `major`, and in `runScaStage` converts tool or git failures into a `failed` `StageRun` with empty findings. `parseBunAudit` and `parseNpmAudit` throw on malformed shapes; `parseAcceptedRisk` returns `[]` on absent or malformed input, and `matchAcceptedRisk` rejects expired `reviewBy` entries. `applyScaWaivers` only waives a still-`open` ledger finding.
- `src/ship/security.ts` computes the diff once; on diff error every enabled stage records `failed` with that error, while disabled stages record via `stageRunForResolution`. `scanDiff` tracks hunk line counts so `---`/`+++` inside a hunk are treated as content.
- `src/ship/stage-toggles.ts` resolves config over env over default-on; malformed env or config yields a disabled resolution that `stageRunForResolution` reports as `failed`, and `parseShipStageToggles` throws on non-object input, unknown keys, or non-boolean values.
- `src/ship/state.ts` public writers return `undefined`, `false`-derived outcomes, or result objects instead of throwing; `updateShip`, `bindShip`, and `markShipMerged` each do one locked read-modify-write. `bindShip` returns `invalid`, `missing`, `mismatch`, `refused`, `unavailable`, `bound`, or `updated`, archives a finished prior PR, and strips review provenance on verified binds and merge marks. `markShipMerged` is idempotent only when a recorded passed merge attempt matches the bound head, and otherwise falls through to stamp a fresh attempt.
- `src/ship/signals.ts` probes fail open to `undefined`, `0`, or empty collections; `lookupGsdTools` skips the first `LOCAL_CANDIDATES` project-local candidates when `git ls-files` shows them tracked.

## Connections

- `src/ship/review-run.machine.ts` depends on `../continuum/kernel/xstate/xstate.esm.js`, `./fix-loop-rules.ts`, and `./muse-fix-loop.ts` types.
- `src/ship/sca.ts` and `src/ship/security.ts` depend on `./findings.ts`, `./run.ts`, `./types.ts`, `./git-safe-diff.ts`, `./claude-review.ts`, `./ai-security.ts`, `./opengrep.ts`, `./review-hierarchy.ts`, and `./stage-toggles.ts`.
- `src/ship/signals.ts` depends on `../claude/state.ts`, `./git-safe-diff.ts`, `./run.ts`, and `./types.ts`.
- `src/ship/state.ts` depends on `../claude/atomic.ts`, `../claude/state.ts`, `../claude/origin-seal.ts`, and `./types.ts`.
- `src/ship/types.ts` depends on `../decisions/types.ts`, `../muse/types.ts`, and `./findings.ts`.

## Review notes

- Check that any new machine state sets its inputs before entry, since `filled` throws at runtime, and that `recording` still precedes building on a round.
- Check env parsing in `src/ship/round-cap.ts`, `src/ship/review-tiers.ts`, and `src/ship/stage-toggles.ts` stays fail-closed with empty-string handling intact.
- Check SCA changes preserve base-minus-head filtering, GHSA provenance, and that waivers never overwrite non-`open` dispositions.
- Check `src/ship/state.ts` changes preserve single-lock cycles, inode/hash/confinement revalidation before writes, and provenance stripping on verified bind and merge paths.
- Check diff parsing in `src/ship/security.ts` against quoted paths, spaces in filenames, and content lines resembling headers inside hunks.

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

- `src/ship/review-run.machine.ts`
- `src/ship/review-tiers.ts`
- `src/ship/round-cap.ts`
- `src/ship/run.ts`
- `src/ship/sca.ts`
- `src/ship/security.ts`
- `src/ship/signals.ts`
- `src/ship/stage-toggles.ts`
- `src/ship/state.ts`
- `src/ship/types.ts`
