<!-- openwiki:v1 {"module":"src/pstack (1/2)","sourcesHash":"3fa3265d3898a52755863bafa7607d8ac972b28fadf5b10f597927d312127557","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/pstack/archetypes.ts","src/pstack/background-host.ts","src/pstack/brief.ts","src/pstack/contract.ts","src/pstack/dispatcher.ts","src/pstack/envelope.ts","src/pstack/gate-intake.ts","src/pstack/ingest.ts","src/pstack/outcome.ts","src/pstack/phase-summary.ts","src/pstack/startup.ts","src/pstack/subagents.ts","src/pstack/templates.ts","src/pstack/workbook-conformance.ts"]} -->
# src/pstack (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements pstack fleet resolution, phase dispatch, compiled-workbook lifecycle checks, and related presentation and session supervision.

## Interface

- Workbook selection and citation: `src/pstack/archetypes.ts` exports `WorkbookArchetype`, `isWorkbookArchetype`, `ArchetypeError`, and `selectWorkbookForArchetype`; `src/pstack/contract.ts` exports `WorkbookRef`, `EContractError`, `workbookRefFor`, `isWorkbookRef`, and `verifyDigestOrRefuse`; `src/pstack/brief.ts` exports `renderBrief`.
- Dispatch and fleet outcome: `src/pstack/dispatcher.ts` exports `DispatchPhasePlaybookInput`, `dispatchPhasePlaybook`, and `shouldAdvancePhase`; `src/pstack/outcome.ts` exports `resolveStrictFlag`, `redactReason`, `workbookDigest`, `fleetStateFor`, `fleetStageFor`, and `resolveFleetOutcome`; `src/pstack/subagents.ts` exports `PLAYBOOK_ROUTES`, `playbookForStage`, `resolveSubagentFleet`, and `renderSubagentRoster`.
- Execution checking: `src/pstack/ingest.ts` exports `InMemoryStepStateStore`, `ingestStepEvent`, and `progressOf`; `src/pstack/gate-intake.ts` exports `verdictForFindings` and `evaluateWorkbook`; `src/pstack/envelope.ts` exports `buildStepTransitionEvent`, `buildLoopTransitionEvent`, `validateEnvelopeEvent`, `emitEnvelopeEvent`, and `projectWorkbookSteps`; `src/pstack/workbook-conformance.ts` exports `runWorkbookConformance`.
- Session and startup: `src/pstack/background-host.ts` exports timing constants, `EVENT_STATUS`, `makeRunId`, and `BackgroundHost`; `src/pstack/startup.ts` exports `createStartupClock`, `budgetCheck`, `createCapsule`, `validateCapsule`, and `resolveCapsule`; `src/pstack/templates.ts` exports the per-archetype `*_TEMPLATE_V1` constants, `TEMPLATE_REGISTRY`, `validateTemplate`, `loadTemplate`, `diffTemplate`, and `recordDeviation`.
- Presentation: `src/pstack/phase-summary.ts` exports `sanitizeRenderText`, `wordTagForState`, `elideWithTruncatedMarker`, `fleetToken`, `formatPhaseSummaryLine`, `resolvePhaseSummaryLine`, and four `render*Surface` functions plus `renderProvenanceLines`. Within the shown source, callers are mainly sibling files; external callers are not shown.

## Contracts

- `selectWorkbookForArchetype` in `src/pstack/archetypes.ts` normalizes the archetype, maps `research` to `investigation` and the other four archetypes to `feature`, builds ordered steps with empty `requiredTools`/`requiredSkills`, derives the playbook digest as sha256 of `` `<​name>@​1` ``, and returns `{ok:false, error}` for unknown archetypes, blank units, or unexpected exceptions. `verifyDigestOrRefuse` in `src/pstack/contract.ts` requires a 64-hex expected digest, distinguishes `predecessor` matches as `stale` from other unequal digests as `mismatch`, then re-validates workbook content.
- `dispatchPhasePlaybook` in `src/pstack/dispatcher.ts` checks in code order: blank `planContext`, missing or unreadable required workbook files, fleet resolution failure (recorded as landed-vanilla unless strict, then blocked), then absence of the routed playbook in the resolved fleet. `shouldAdvancePhase` returns true only for a non-empty record whose units all have outcome `landed`. Workbook compilation failure inside `compileBoundWorkbook` yields no citation rather than a blocked record.
- `ingestStepEvent` in `src/pstack/ingest.ts` refuses malformed events, wrong workbook digest, unknown steps, duplicates, `started` after other transitions, checks before `started`, evidence before `started`, evidence without a check (`skip-check`), and evidence after `check-failed`. Starting a step also requires every earlier workbook step to be complete. `evaluateWorkbook` in `src/pstack/gate-intake.ts` yields `pass` only with no findings, `rework` if any finding is `failed-evidence`, otherwise `partial`.
- `BackgroundHost` in `src/pstack/background-host.ts` keeps one `activeRunId`, returns the existing live handle on repeated `start`, caps start attempts at `MAX_START_ATTEMPTS = 2` and restarts at one, marks handles stale when `now() - lastSeenAt` exceeds the threshold, and moves failed or timed-out stops to `orphaned` while invoking `reap`. Terminal outcomes invoke `onOutcome` at most once per run state.
- `validateCapsule` in `src/pstack/startup.ts` requires `runId`, `payload`, and `digest`, checks run-id equality, and recomputes sha256 over canonical JSON with recursively sorted keys. `budgetCheck` throws `RangeError` for a negative or non-finite budget; most other exported entry points shown catch exceptions and return typed results.

## Connections

- Workbook types and helpers come from `src/pstack/workbook.ts`, whose contents are not shown: `CompileWorkbookInput`, `Workbook`, `compileWorkbook`, `validateWorkbook`, `workbookHandle`, `BoundWorkbookRef`, and `WorkbookRegistry`.
- Fleet and file resolution depend on `resolveSubagentFleet`/`renderSubagentRoster` in `src/pstack/subagents.ts`, which uses `../cursor/pstack.ts` and `resolveVendoredSkillsDir` from `../swarm/pool.ts`. Secret masking delegates to `redactSecrets` in `../redact.ts` from `src/pstack/background-host.ts` and `src/pstack/outcome.ts`, while `src/pstack/phase-summary.ts` applies its own local patterns.
- Other dependencies shown are `node:crypto`, `node:fs`, `node:os`, and `node:path`; `../workflow/guard-catalogue.ts` and `../workflow/phase-loop.ts` and `../workflow/preconditions.ts`; `../gateway/settings.ts` and `../gateway/substrate.ts` in `src/pstack/envelope.ts`; and `isRecord` from `../shared.ts`.

## Review notes

- Check digest agreement when changing playbook naming: `src/pstack/archetypes.ts` and `compileBoundWorkbook` in `src/pstack/dispatcher.ts` both hash `` `<​playbook>@​1` ``, and `src/pstack/contract.ts` assumes `workbookHandle(digest)` equals the cited handle.
- Keep archetype step ids synchronized across `stepsFor` in `src/pstack/archetypes.ts`, `workbookSkeleton.stepSuffixes` in `src/pstack/templates.ts`, and the transition order enforced in `src/pstack/ingest.ts`; `src/pstack/workbook-conformance.ts` assumes `started -> check-passed -> evidence-attached` completes every step.
- When altering summary lines, verify the token shape in `src/pstack/dispatcher.ts`, `src/pstack/outcome.ts`, and `src/pstack/phase-summary.ts` together, including that workbook digests stay out of `summaryLine` and that truncation appends `TRUNCATED_MARKER`.
- Re-test strict precedence in `resolveStrictFlag`, host bounds and single-active-run behavior in `src/pstack/background-host.ts`, and the local fabric-rule mirror in `validateEnvelopeEvent` whenever event fields change.

<!-- openwiki:generated -->

## Used by

- `src/claude/hook.ts`
- `src/doctor/pstack-check.ts`
- `src/gateway/loop-recall.ts`
- `src/gateway/trace.ts`
- `src/workflow/phase-loop.ts`
- `src/workflow/program-closeout.ts`
- `tools/canary/canary.ts`
- `tools/scorecard/scorecard.ts`

## Files

- `src/pstack/archetypes.ts`
- `src/pstack/background-host.ts`
- `src/pstack/brief.ts`
- `src/pstack/contract.ts`
- `src/pstack/dispatcher.ts`
- `src/pstack/envelope.ts`
- `src/pstack/gate-intake.ts`
- `src/pstack/ingest.ts`
- `src/pstack/outcome.ts`
- `src/pstack/phase-summary.ts`
- `src/pstack/startup.ts`
- `src/pstack/subagents.ts`
- `src/pstack/templates.ts`
- `src/pstack/workbook-conformance.ts`
