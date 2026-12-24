<!-- openwiki:v1 {"module":"src/ship/panel","sourcesHash":"4977e56ce35bf479d3c8b1c35144652fe1932824f04edcf98ea7a55d2d5a7177","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/ship/panel/adapters.ts","src/ship/panel/brief.ts","src/ship/panel/shadow.ts","src/ship/panel/synthesis.ts","src/ship/panel/threshold.ts","src/ship/panel/waves.ts"]} -->
# src/ship/panel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module validates a panel brief, runs five review lenses in two waves, folds their findings into a signed verdict, and compares that verdict against an incumbent reviewer in shadow mode.

## Interface

- `src/ship/panel/brief.ts` exports `PANEL_LENSES`, `DEFAULT_ASSIGNMENT_LEASE_MS`, `PanelBriefInput`, `PanelBrief`, `PanelBriefError`, `parsePanelBrief`, `canonicalBrief`, `briefHash`, `LensAssignment`, `AssignmentError`, `issueAssignment`, and `verifyAssignment`. No file in this module calls `parsePanelBrief`, `issueAssignment`, or `verifyAssignment`; `briefHash` is called by `src/ship/panel/waves.ts`, `src/ship/panel/synthesis.ts`, and internally.
- `src/ship/panel/waves.ts` exports `WAVE_A`, `WAVE_B`, `LensContext`, `LensAdapter`, `LensRun`, `LensResult`, `PanelRunError`, `PanelRun`, `bindRaws`, `RunPanelOptions`, and `runPanel`. `runPanel` calls each adapter's `run(ctx, priorRaws)`; `src/ship/panel/shadow.ts` calls `runPanel`.
- `src/ship/panel/adapters.ts` exports `LENS_TOKEN_ESTIMATES`, `MAX_ADVERSARY_FINDINGS`, `emberAdapter`, `claudeAdapter`, `securityAdapter`, `kbAdapter`, and `adversaryAdapter`, each returning a `LensAdapter` for `runPanel`.
- `src/ship/panel/synthesis.ts` exports `PANEL_REPLACED_STAGE`, `PanelVerdict`, `VerdictError`, `SynthesizeOptions`, `canonicalJson`, `synthesizePanel`, `VerifyVerdictOptions`, `verifyVerdict`, and `VERDICT_REQUIRED_STAGES`. `src/ship/panel/shadow.ts` calls `synthesizePanel`; no shown file calls `verifyVerdict`.
- `src/ship/panel/shadow.ts` exports `ShadowIncumbent`, `IncumbentRunner`, `CostLedger`, `ShadowSpend`, `FindingsDiff`, `LensPrecision`, `ShadowReport`, `ShadowOptions`, `diffFindings`, `perLensPrecision`, and `runShadow`. `runShadow` calls the injected `IncumbentRunner`, `runPanel`, and `synthesizePanel`.
- `src/ship/panel/threshold.ts` exports `ENGAGEMENT_MODES`, `EngagementMode`, `DEFAULT_ENGAGEMENT`, `EngagementConfig`, `EngagementError`, `parseEngagementConfig`, `shouldEngagePanel`, `AblationObservation`, `AblationRow`, and `ablateEngagement`. `ablateEngagement` calls `shouldEngagePanel`; no other shown file calls these.

## Contracts

- `parsePanelBrief` throws the first `PanelBriefError` in fixed field order: repo must match `owner/name`, `pr` a positive integer, `headSha` 40 hex (lowercased on output), `base` 1–255 chars, `tier` one of `T0`–`T3`, `lenses` 1–5 unique known lenses, `perPrTokenCeiling` a positive integer, `runId` non-empty.
- `canonicalBrief` serialises with sorted keys and sorted lenses; `briefHash` is its SHA-256 hex. `issueAssignment` requires the lens on the brief, `workerId` 1–128 chars, `secret` at least 16 chars, finite `leaseMs > 0` (default `DEFAULT_ASSIGNMENT_LEASE_MS`), and a finite clock; it HMAC-SHA-256-signs `briefHash`, lens, worker, `issuedAt`, `expiresAt` joined by `\n`. `verifyAssignment` checks record shape, brief hash, lens membership, secret length, signature via length check plus `timingSafeEqual`, then expiry (`now >= expiresAt` throws), returning `true` or throwing `AssignmentError`.
- `runPanel` returns an empty run with `estimatedTokens: 0` when the `panel` stage toggle resolves disabled. It throws `PanelRunError` for an adapter whose lens is off-brief (before any lens runs), for a brief lens with no adapter, and for an empty brief lens list. If the summed `estimatedTokens` of brief lenses exceeds `perPrTokenCeiling`, it records `degraded: {mode: "degraded-driver-only", ...}` and runs only the `ember` adapter, or returns empty results when no ember adapter exists.
- Lenses execute sequentially in `WAVE_A` order (`kb-context`, `ember`, `claude`, `security`) filtered to brief lenses, then `adversary`, each receiving all previously bound raws as `priorRaws`. `runLens` converts any adapter throw into a `failed` stage run for that lens with empty raws. `bindRaws` drops raws whose body is non-string or blank (counted in `droppedInvalid`), keeps string-only `path`/`evidence`, integer-only `line`, normalises severity and kind, and overwrites provenance with the lens name.
- `claudeAdapter` returns a failed run when the result status is not `completed` or score is null. `securityAdapter` prepends an aggregate `security` stage run marked `failed` if any sub-stage failed. `kbAdapter` returns no raws. `adversaryAdapter` processes at most `maxFindings` (default `MAX_ADVERSARY_FINDINGS`) prior raws, maps severity blocker→blocker, major→minor, minor→advisory, otherwise speculative, emits one raw per target prefixed `adversary <​verdict>: ` with only the target's first body line, and sets `evidence` only for a `refuted` verdict.
- `synthesizePanel` throws `VerdictError` for a secret under 16 chars or a `run.briefHash` mismatch. Non-adversary raws enter the ledger with provenance rewritten to `panel:<​original>`; an adversary raw zeroes a finding only when its body starts `adversary refuted: `, its title matches an open ledger finding, and `evidence` is a non-blank string, marking it `false-positive` with the evidence as reason. `panelComplete` requires a `ran` stage run named for every brief lens; `gateEligible` additionally requires every missing rubric stage to equal `PANEL_REPLACED_STAGE` (`incumbent`) and, when an enforcement decision is supplied, `panel` enforcing. `verifyVerdict` checks shape, brief hash, secret, enforcement shape, signature via `timingSafeEqual` over `canonicalJson`, and that `computeDriverScore` recomputes the same numeric `score`, else throws.
- `runShadow` reserves `max(estimate, 1)` tokens before `runPanel` when a cost ledger is supplied, settles with the same figure on success, and abandons on error (suppressing abandon errors) before rethrowing. An incumbent throw becomes an empty incumbent with a `failed` stage run; the panel verdict is still produced. `diffFindings` dedupes by `findingMatchKey` and sorts keys; `perLensPrecision` reports precision `1` when a lens raised nothing.
- `parseEngagementConfig` requires a tier threshold for `tiered` and a finite `minScoreTrigger` in 0..5 for `driver-triggered`. `shouldEngagePanel` returns `true` for `always`, for an unrecognised tier, and for a missing or non-finite driver score. `ablateEngagement` reports coverage `1` for zero observations and mean precision `1` when a policy engages nothing.

## Connections

- `src/ship/panel/brief.ts` and `src/ship/panel/synthesis.ts` use `node:crypto` (`createHash`, `createHmac`, `timingSafeEqual`); `brief.ts` also imports `RiskTier` from `src/review/policy.ts`.
- `src/ship/panel/adapters.ts` depends on `src/muse/complete.ts`, `src/review/muse-ember.ts`, `src/review/adversary.ts`, `src/ship/claude-review.ts`, `src/ship/kb-context.ts`, `src/ship/security.ts`, `src/ship/stage-toggles.ts`, `src/ship/types.ts`, and `src/ship/findings.ts`, all through injected completers or `run` seams.
- `src/ship/panel/waves.ts` depends on `src/ship/findings.ts` (`normaliseKind`, `normaliseSeverity`) and `src/ship/stage-toggles.ts` (`resolveStageToggle`, `stageRunForResolution`).
- `src/ship/panel/synthesis.ts` depends on `src/ship/findings.ts`, `src/ship/enforcement.ts`, and `src/shared.ts` (`isRecord`); `src/ship/panel/shadow.ts` depends on `src/ship/findings.ts`, `src/ship/enforcement.ts` (type only), and the `createLedger` type from `services/ultrathink/cost/ledger.ts`; `src/ship/panel/threshold.ts` depends on `TIER_RANK` from `src/review/policy.ts`.

## Review notes

- Check any change to `canonicalBrief`, `canonicalJson`, `assignmentPayload`, or `verdictPayload`: field sets and ordering define both hashes and signatures, so a drift silently invalidates existing assignments and verdicts.
- Check the string coupling between `src/ship/panel/adapters.ts` and `src/ship/panel/synthesis.ts`: refutation matching depends on the exact `adversary refuted: ` prefix, first-line-only bodies, and `findingTitle` agreement, and on `bindRaws` overwriting provenance with the lens name.
- Check stage naming: `panelComplete` matches stage-run names against lens names, so an adapter returning differently named stage runs (notably the aggregate plus sub-stages from `securityAdapter`) changes completeness and `gateEligible`.
- Check budget paths separately: the degraded-driver-only branch, the no-ember sub-branch, and `runShadow` reserving over all passed adapters rather than only brief lenses.
- Check `verifyVerdict` scope: it recomputes only the numeric driver score, not the full score record, findings, or `gateEligible`.

<!-- openwiki:generated -->

## Used by

- `scripts/hosted-swarm-experiment.ts`
- `src/ship/ci-suites.ts`

## Files

- `src/ship/panel/adapters.ts`
- `src/ship/panel/brief.ts`
- `src/ship/panel/shadow.ts`
- `src/ship/panel/synthesis.ts`
- `src/ship/panel/threshold.ts`
- `src/ship/panel/waves.ts`
