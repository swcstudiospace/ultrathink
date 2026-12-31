<!-- openwiki:v1 {"module":"src/ship (8/10)","sourcesHash":"26480f3b639f4a26c9172552c4aa2b21542bc709bebde81252a7ea499408cc7b","sourceSha":"b64d80162530635111a927dc63dac12ec9ab5027","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/readiness.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts"]} -->
# src/ship (8/10)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds the PR review verdict and supporting review state, runs deterministic and multi-provider review stages, and decides whether finished work should be shipped.

## Interface

- `src/ship/muse-verdict-comment.ts`: exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`. `buildVerdictComment` composes score, findings, optional ledger, driver score, stages, KB, CP02, readiness, route, continuum, and fix-loop sections; the other two find and create or patch the marker comment via `gh api`.
- `src/ship/muse-work-order.ts`: exports `WorkOrder`, `WorkOrderTriggerKind`, `ESCALATION_REQUIRES`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`; `src/ship/policy.ts` exports `shipApplies`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/pr-body.ts` exports `buildPr`.
- `src/ship/opengrep.ts`: exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepMatch`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`.
- `src/ship/readiness.ts`: exports `ReadinessInputs`, `ReadinessVerdict`, `assessReadiness`, and `renderReadinessLine`, the latter called by `buildVerdictComment`.
- `src/ship/review-continuum.machine.ts`: exports `REVIEW_CONTINUUM_VERSION`, `ReviewEscalationRecord`, `ReviewHandoffRecord`, `ReviewContinuumContext`, `ReviewContinuumEvent`, `reviewContinuumMachine`, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, `SendReviewEventResult`, and `sendReviewEvent`.
- `src/ship/review-continuum-persistence.ts`: exports `ContinuumSyncResult`, `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`.
- `src/ship/review-hierarchy.ts`: exports hierarchy session, credential, model-resolution, completion, and review entry points including `createHierarchySession`, `anyHierarchyLegCredentialed`, `extractJsonObjectReply`, `reviewWithHierarchy`, and `completeWithHierarchy`.
- `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`; `src/ship/review-node.ts` exports review-node types, phase operations, serialisation, parsing, decoding, and rendering functions including `ensureReviewNode`, `applyPhaseEvent`, `appendNodeEvent`, `landReviewNode`, `holdReviewNode`, `serialiseReviewNodeLog`, `parseReviewNodeLog`, and `renderReviewNodeLog`.

## Contracts

- `buildVerdictComment` sanitises interpolated text through `safeVerdictText`, `kbToken`, and `evidenceToken`, strips disposition and ledger marker lines, truncates several lists, renders `reviewerSha` only when it matches 40 lowercase hexadecimal characters, and neutralises `review-continuum:` and fix-loop markers outside supplied driver blocks. CP02 counts must be non-negative safe integers and its figure must be a plain decimal with complete billing and at least one accepted task, otherwise the line reports non-computability.
- `readVerdictCommentBody` returns `undefined` on `gh` failure or empty output. `upsertVerdictComment` returns `{ ok: false, error }` on failed lookup, update, creation, or an invalid created id.
- `parseWorkOrderMarker` returns `undefined` for malformed JSON, wrong engine, invalid repo/ref/task/requester, unknown trigger, invalid evidence shape, or invalid optional `head_sha`; `buildWorkOrderMarker` escapes `-->` inside JSON as `--\u003e`.
- `shipNudge` returns `undefined` when the stop hook is active, there is no plan or applicable skill, the ship is merged/blocked/already nudged, or precheck lacks branch/base; `shipPrecheck` rejects non-repository, detached, base-branch, and not-ahead states. `buildPr` scrubs secrets, control characters, and local paths and caps the title at 72 characters.
- `parseOpengrepOutput` throws on malformed JSON, missing `results`, or engine errors. `opengrepFindingsFromOutput` keeps only vendored-rule matches on diff-added lines. `runOpengrepStage` returns a `failed` stage rather than throwing for binary, scan, or processing failures.
- `assessReadiness` blocks on missing/below-threshold gate score, red/pending/unknown CI, open blockers, failing acceptance checks, exhausted budget with open findings, and failed binding; majors, unrun acceptance checks, near-exhausted budget, and off/unknown binding produce warnings.
- The continuum refuses duplicate `eventId`s, out-of-sequence rounds, scores for the return or non-current head, fixes to the same/return head, and merge unless CI is green for the scored head. Snapshot restore validates context bounds, cross-field bindings, state/context agreement, and node-history corroboration.
- Hierarchy legs run sequentially, are skipped without credentials, and fall through on any failure; a winning review must have score/findings consistency. Review-node decoding bounds sizes, recomputes keys, checks tier equals recorded escalations, requires earlier nodes to be landed or superseded, and requires phase histories to fold as recorded.

## Connections

These files depend on `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/fix-loop-record.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/diff-risk.ts`, `src/ship/ci-suites.ts`, `src/ship/run.ts`, and `src/ship/types.ts`. They also use `gh` and `git` through the injected `Run`, the continuum kernel under `src/continuum/kernel`, review provider modules under `src/review`, Muse completion under `src/muse`, decision types under `src/decisions`, and secret redaction from `src/redact.ts`.

## Review notes

Check marker and HTML-comment neutralisation on every new verdict field, ledger-versus-legacy counting, list truncation, CP02 numeric validation, work-order round-trip parsing, continuum guards and snapshot bounds, review-node fold/tier validation, hierarchy credential and deadline handling, and Opengrep binary pinning, rule filtering, timeout, and temporary-directory cleanup.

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
