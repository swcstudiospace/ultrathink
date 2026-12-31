<!-- openwiki:v1 {"module":"src/ship (9/11)","sourcesHash":"9287c07a8acedd3625e874879c0a33e180647ec1dd566bf1c6e2078458b40d47","sourceSha":"e65a0e4e798aaae18e7c6c55c1e7ee4e7e2c3867","sources":["src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts","src/ship/opengrep.ts","src/ship/policy.ts","src/ship/pr-body.ts","src/ship/precheck.ts","src/ship/readiness.ts","src/ship/review-continuum-persistence.ts","src/ship/review-continuum.machine.ts","src/ship/review-hierarchy.ts","src/ship/review-memory.ts","src/ship/review-node.ts"]} -->
# src/ship (9/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` builds the PR verdict comment, ship prompts and PR body, deterministic security findings, a five-provider review fallback, and the persistent review-continuum and per-head node records.

## Interface

- `src/ship/muse-verdict-comment.ts` exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`; the latter two invoke `gh api` through an injectable `Run`. `src/ship/muse-work-order.ts` exports `ESCALATION_REQUIRES`, `WorkOrder`, `WorkOrderTriggerKind`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts` exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`. `src/ship/policy.ts` exports `shipApplies`; `src/ship/pr-body.ts` exports `buildPr`; `src/ship/precheck.ts` exports `shipPrecheck`; `src/ship/readiness.ts` exports `ReadinessInputs`, `ReadinessVerdict`, `assessReadiness`, and `renderReadinessLine`.
- `src/ship/opengrep.ts` exports `OPENGREP_STAGE`, `normaliseRuleId`, `vendoredRuleIds`, `OpengrepMatch`, `parseOpengrepOutput`, `opengrepFindingsFromOutput`, `OpengrepBinary`, `OpengrepStageResult`, and `runOpengrepStage`. `src/ship/review-hierarchy.ts` exports hierarchy session, credential, model-resolution, completion, and review entry points including `reviewWithHierarchy` and `completeWithHierarchy`. `src/ship/review-memory.ts` exports `PriorNotes` and `priorNotes`.
- `src/ship/review-continuum.machine.ts` exports the machine, context/event/record types, `createReviewContinuum`, `snapshotReviewContinuum`, `restoreReviewContinuum`, and `sendReviewEvent`. `src/ship/review-continuum-persistence.ts` exports `syncReviewContinuumNode`, `syncReviewContinuumActor`, `continuumMatchesNode`, and `restoreReviewContinuumFromNode`. `src/ship/review-node.ts` exports node types plus creation, phase, serialisation, parsing, and rendering functions. No callers outside these supplied files are shown; internal calls include persistence calling the machine and node modules, and hierarchy legs calling Muse or completer providers.

## Contracts

- `buildVerdictComment` derives addressed/outstanding counts from a ledger when supplied, otherwise from findings disappearing after earlier rounds. It caps rendered lists, validates `reviewerSha` as 40 lowercase hex digits, sanitises interpolated text through `safeVerdictText` or `kbToken`, neutralises `review-continuum:` and fix-loop markers outside their appended blocks, and embeds the ledger last when present. CP02 counts must be non-negative safe integers; its figure requires a decimal string, complete billing, and at least one accepted task.
- `readVerdictCommentBody` returns `undefined` on non-zero `gh` exit or empty output. `upsertVerdictComment` patches the first matching bot-authored marker comment or creates one, returning `{ok:false,error}` truncated to one line on failure or invalid created id.
- `parseWorkOrderMarker` returns `undefined` unless engine, repository shape, reference, task, trigger, requester, and optional head SHA pass its checks; marker building escapes `-->` as `--\u003e`. `detectCycling` counts deduplicated findings only in rounds after the first and reports one recurring at least twice. `buildEscalationTask` truncates output to 2,000 characters.
- `shipNudge` returns `undefined` when the stop hook is active, no plan or matching skill exists, ship already merged/blocked or nudged, or precheck lacks branch/base. `shipPrecheck` rejects detached/base branches and no ahead commits. `assessReadiness` blocks on missing/below-threshold score, non-green CI, open blockers, exhausted budget with open findings, failing acceptance checks, and failed binding; majors, near-exhaustion, unrun acceptance checks, and off/unknown binding are warnings.
- Opengrep parsing throws on malformed JSON, missing results, or engine errors; findings survive only for vendored rule ids and diff-added lines. Downloaded Linux x64 binaries must match the pinned SHA-256 before execution or reuse. `runOpengrepStage` converts failures into a `failed` `StageRun`, skips unscannable/deleted/binary/oversized files, caps scan timeout, and removes its temporary directory.
- The hierarchy tries legs sequentially, skips credential-less legs, rejects score/comment inconsistency, applies sticky-leg ordering when a session is supplied, shares one deadline across completion legs, and returns a combined failure naming each leg. The continuum refuses duplicate event ids, out-of-sequence rounds, scores for non-current or return heads, and merge without green CI for the scored head. Snapshot restoration validates context shape, bounds, cross-field bindings, and state/context agreement. Node-log decoding bounds sizes, recomputes keys, checks tier against escalation count, and requires phase histories to fold through the kernel.

## Connections

- Verdict rendering depends on `src/ship/findings.ts`, `src/ship/finding-clusters.ts`, `src/ship/fix-loop-record.ts`, `src/ship/kb-context.ts`, `src/ship/cp02/export.ts`, `src/ship/diff-risk.ts`, `src/ship/readiness.ts`, `src/ship/ci-suites.ts`, and `src/ship/types.ts`. Process execution goes through `src/ship/run.ts` and the `Run` type.
- Continuum code depends on `src/ship/round-cap.ts`, `src/ship/review-node.ts`, vendored XState under `src/continuum/kernel/xstate/`, and the phase kernel in `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`.
- Hierarchy code depends on Muse, Claude, DeepSeek, Qwen, and OpenRouter provider modules under `src/review/` and `src/muse/`, plus credential/store helpers. Nudge and PR-body code depend on session and decision types, `shellArg`, and `redactSecrets`.

## Review notes

- Check every new verdict interpolation for marker, HTML-comment, delimiter, newline, and disposition forgery; confirm ledger, continuum, fix-loop, and node blocks remain in their intended positions and only driver-supplied blocks retain live markers.
- Check hierarchy changes for sequential rather than parallel fallback, credential skipping, score consistency, sticky-session clearing, deadline accounting, and redacted bounded errors.
- Check continuum or node changes against round sequencing, head/CI binding, snapshot rejection, idempotent projection, kernel folding, and log-size/key/tier validation.
- Check Opengrep changes for pinned-version/hash handling, vendored-rule filtering, added-line filtering, temporary-file cleanup, and failures remaining explicit stage records.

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
