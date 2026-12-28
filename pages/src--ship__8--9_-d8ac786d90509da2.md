<!-- openwiki:v1 {"module":"src/ship (8/9)","sourcesHash":"56a591ba66b46654f6c85bc96920a83df0cc50001013091cf985e735059f41a2","sourceSha":"52f3d1eaf5d85a527cca0baea68f0a54923036e1","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts","src/ship/review-tiers.ts","src/ship/run.ts","src/ship/sca.ts","src/ship/security.ts"]} -->
# src/ship (8/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` renders review verdicts and escalation markers, decides stop-hook nudges and PR readiness, runs deterministic security stages and fallback reviewers, and carries prior-review and continuum state between rounds.

## Interface

`src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment` for the driver to build, recover, create, or update the single marked PR comment. `src/ship/muse-work-order.ts` exports `ESCALATION_REQUIRES`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`. `src/ship/nudge.ts` exports `SHIP_CLI` and `shipNudge`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/pr-body.ts` exports `buildPr`. `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, and `runOpengrepStage`; `src/ship/sca.ts` exports `SCA_STAGE`, advisory parsers/matchers, `scaFindingsFromAudits`, `applyScaWaivers`, version extractors, `touchesDependencyFiles`, and `runScaStage`; `src/ship/security.ts` exports `securityStageEnabled`, `parseDiffChangedFiles`, `parseDiffAddedLines`, and `runSecurityStages`. `src/ship/review-hierarchy.ts` exports hierarchy session helpers, credential checks, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`; `src/ship/review-memory.ts` exports `priorNotes`; `src/ship/review-node.ts` exports node lifecycle, serialisation/parsing, and rendering functions; `src/ship/review-tiers.ts` exports tier constants, `resolveReviewTiers`, and `evaluateEscalation`; `src/ship/run.ts` exports `defaultRun` as the injectable `Run` seam used throughout.

## Contracts

`buildVerdictComment` sanitises interpolated text through `stripDispositionMarkerLines`, `safeVerdictText`, `kbToken`, and `evidenceToken`, renders `reviewerSha` only when it matches 40 lowercase hex characters, validates the CP02 figure as a plain decimal only when billing is complete and at least one task was accepted, caps several finding lists at 50 (legacy at 10), neutralises `review-continuum:` in pre-existing lines, splices supplied continuum lines before the outcome, and appends `ledgerCommentBlock(ledger)` last when a ledger exists. `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty output; `upsertVerdictComment` returns `{ok:false,error}` (truncated by `short`) on `gh` failure or a non-positive created id, otherwise `created`/`updated` with the id. `parseWorkOrderMarker` returns `undefined` for malformed JSON or any field failing its type checks (engine, `owner/repo` shape, positive integer ref number, non-empty task/requester, known trigger kind, optional 7–64 hex `head_sha`); `buildWorkOrderMarker` escapes `-->` as `--\u003e`; `detectCycling` counts a finding key in two or more rounds after round 1. `shipNudge` returns `undefined` when the hook is already active, there is no plan/skill match, the ship phase is `merged`/`blocked` or already nudged, or the precheck lacks branch/base; `shipPrecheck` rejects non-repositories, detached HEAD, missing base, being on the base, and zero commits ahead. `buildPr` scrubs secrets, control characters, and absolute local paths from every interpolated value and truncates the title at 72 characters. `parseOpengrepOutput` and the SCA audit parsers throw on malformed documents or engine-reported errors; their stage wrappers convert failures into `StageRun{status:"failed"}` with empty findings, filter Opengrep matches to vendored rule ids on diff-added lines, and report only head-minus-base SCA advisories, applying accepted-risk waivers only to still-open ledger records matched by `findingMatchKey`. `runSecurityStages` records disabled stages via `stageRunForResolution`, fails every enabled stage with the same error when diff acquisition fails, and runs SCA, then Opengrep, then the AI stage over accumulated raws. Hierarchy legs are skipped (not spawned) without credentials, a leg wins only on a completed score-consistent reply (max score with comments, or below-max without comments, both fail), the sticky session leg is tried first and cleared when all legs fail, and `completeWithHierarchy` shares one deadline across legs. `priorNotes` includes only `incumbent`-provenance open/disputed or waived/false-positive findings, bounded to 120 notes, 300 chars each, 40,000 chars total, fenced with a random nonce. `decodeLog` in `src/ship/review-node.ts` rejects logs exceeding node/transition/text/tier caps, with mismatched or duplicate node keys, tier not equal to the recorded `escalate` count, histories that do not fold through the kernel as recorded, or a non-latest node that is neither landed nor superseded; `applyPhaseEvent` throws when the kernel refuses a transition. `evaluateEscalation` triggers at two unresolved rounds or a non-blank repeated key, escalating one tier or returning `hold` when the ladder is exhausted. `defaultRun` never throws: timeout becomes exit 124, signal kill 128, spawn failure 127, and `MUSE_BOT_SECRET_ENVS` are removed from the inherited environment.

## Connections

These files depend on `src/ship/findings.ts`, `src/ship/types.ts`, `src/ship/run.ts`, `src/ship/claude-review.ts`, `src/ship/muse-review.ts`, `src/ship/git-safe-diff.ts`, `src/ship/stage-toggles.ts`, `src/ship/ai-security.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/ci-suites.ts`, and `src/ship/muse-bot.ts`; on `src/claude/state.ts`, `src/decisions/types.ts`, `src/decisions/gate.ts`, `src/redact.ts`, `src/track/gateway.ts`, `src/muse/complete.ts`, `src/muse/types.ts`, `src/mcp/store.ts`, `src/review/*` completers and parsers, and `src/continuum/kernel/driver.ts` plus `src/continuum/kernel/phase-state.machine.ts`; and externally on `gh`, `git`, `bun`/`npm audit`, `curl`, and the Opengrep binary resolved from `OPENGREP_BIN`, PATH, or the SHA-256-pinned linux-x64 download.

## Review notes

Check that every new interpolated verdict field passes through `safeVerdictText`, `kbToken`, or `evidenceToken` and cannot forge a ledger, disposition, or continuum marker; that the ledger block remains last and caps/truncation messages stay accurate; that `parseWorkOrderMarker` and `decodeLog` validation stays symmetric with their builders; that stage wrappers keep failing as disclosed `failed`/`skipped` runs rather than throwing or silently omitting findings, and keep diff-added-line and head-minus-base filtering intact; that hierarchy changes preserve replacement (not parallel) order, credential skipping, score-consistency rejection, and shared-deadline accounting; that node writes go through the kernel via `applyPhaseEvent` so recorded histories still fold; and that `defaultRun` exit-code mapping and secret stripping are untouched.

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
- `src/ship/review-hierarchy.ts`
- `src/ship/review-memory.ts`
- `src/ship/review-node.ts`
- `src/ship/review-tiers.ts`
- `src/ship/run.ts`
- `src/ship/sca.ts`
- `src/ship/security.ts`
