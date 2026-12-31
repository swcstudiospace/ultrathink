<!-- openwiki:v1 {"module":"src/ship/panel","sourcesHash":"2a4b84c42da506e4bde6688751b05a699c4888cc45ddac729c77851c43e6700f","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/ship/panel/adapters.ts","src/ship/panel/brief.ts","src/ship/panel/shadow.ts","src/ship/panel/synthesis.ts","src/ship/panel/threshold.ts","src/ship/panel/waves.ts"]} -->
# src/ship/panel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements a multi-lens PR review panel, from validated work orders and signed lens assignments through wave execution, signed verdict synthesis, shadow comparison against an incumbent, and engagement policy.

## Interface

`src/ship/panel/brief.ts` exports `PANEL_LENSES`, `DEFAULT_ASSIGNMENT_LEASE_MS`, `PanelBrief`, `PanelBriefInput`, `PanelBriefError`, `parsePanelBrief`, `canonicalBrief`, `briefHash`, `LensAssignment`, `AssignmentError`, `issueAssignment`, and `verifyAssignment`. `src/ship/panel/waves.ts` exports `WAVE_A`, `WAVE_B`, `LensContext`, `LensAdapter`, `LensRun`, `LensResult`, `PanelRun`, `PanelRunError`, `bindRaws`, and `runPanel`. `src/ship/panel/adapters.ts` exports `LENS_TOKEN_ESTIMATES`, `MAX_ADVERSARY_FINDINGS`, `emberAdapter`, `claudeAdapter`, `securityAdapter`, `kbAdapter`, and `adversaryAdapter`. `src/ship/panel/synthesis.ts` exports `PANEL_REPLACED_STAGE`, `PanelVerdict`, `VerdictError`, `canonicalJson`, `synthesizePanel`, `verifyVerdict`, and `VERDICT_REQUIRED_STAGES`. `src/ship/panel/shadow.ts` exports `ShadowIncumbent`, `IncumbentRunner`, `ShadowReport`, `ShadowOptions`, `diffFindings`, `perLensPrecision`, and `runShadow`. `src/ship/panel/threshold.ts` exports `ENGAGEMENT_MODES`, `DEFAULT_ENGAGEMENT`, `EngagementConfig`, `EngagementError`, `parseEngagementConfig`, `shouldEngagePanel`, and `ablateEngagement`. Within the supplied sources, `runShadow` calls `runPanel`, `synthesizePanel`, `diffFindings`, and `perLensPrecision`; no other callers are shown.

## Contracts

`parsePanelBrief` validates fields in fixed order and throws the first `PanelBriefError`: repo must match `owner/name`, `pr` a positive integer, `headSha` 40 hex (lowercased in output), `base` 1–255 chars, `tier` one of `T0`–`T3`, `lenses` 1–5 unique known lenses, `perPrTokenCeiling` a positive integer, and `runId` non-empty. `issueAssignment` requires the lens on the brief, a worker id of 1–128 chars, a secret of at least 16 chars, and a finite positive lease (default 10 minutes); it HMAC-SHA256-signs `briefHash`, lens, worker, `issuedAt`, and `expiresAt` joined by newlines. `verifyAssignment` checks record shape, brief hash, lens membership, and secret length, compares signatures by length check plus `timingSafeEqual`, then throws `expired` when `now >= expiresAt`, otherwise returns `true`.

`runPanel` returns an empty run when the `panel` stage toggle is disabled. It throws `PanelRunError` for an adapter whose lens is off-brief or for a brief lens with no adapter. If summed adapter estimates exceed `perPrTokenCeiling`, it runs only the ember adapter and records `degraded`, or returns an empty degraded run when ember is absent. Lenses run sequentially in `WAVE_A` then `WAVE_B` order filtered to the brief; each lens receives all previously bound findings as `priorRaws`. `runLens` converts any adapter throw into a `failed` stage run with no findings. `bindRaws` drops empty or non-string bodies (counted in `droppedInvalid`), keeps only integer lines and string `path`/`evidence`, normalises severity and kind via `normaliseSeverity`/`normaliseKind`, and overwrites provenance with the producing lens.

In `src/ship/panel/adapters.ts`, `claudeAdapter` returns a failed run unless the result status is `completed` with a non-null score; `securityAdapter` marks the lens `failed` if any sub-stage failed and prepends a summary stage run; `kbAdapter` returns no findings; `adversaryAdapter` processes at most `maxFindings` (default `MAX_ADVERSARY_FINDINGS`) prior findings, maps severity blocker→blocker, major→minor, minor→advisory, otherwise speculative, and sets `evidence` only for `refuted` verdicts.

`synthesizePanel` throws `VerdictError` for a short secret or brief-hash mismatch. Non-adversary findings enter the ledger with `panel:`-prefixed provenance. An adversary finding zeroes a target only when its body starts with `adversary refuted: `, its title matches an open ledger finding, and `evidence` is a non-empty string; it then sets disposition `false-positive` with the evidence as reason. `panelComplete` requires a `ran` stage run for every brief lens. `gateEligible` additionally requires every missing rubric stage to be `incumbent` and, when an enforcement decision is supplied, the `panel` stage to be enforcing. `verifyVerdict` checks record shape, brief hash, secret length, and enforcement-record shape, recomputes the HMAC over the canonical payload, and requires the recomputed driver score to equal the recorded score.

`runShadow` reserves estimated tokens before running when a cost ledger is supplied, settles on success, and on error abandons the reservation (suppressing abandon errors) and rethrows. An incumbent throw is caught and replaced with a failed `incumbent` stage run and no findings. `diffFindings` and `perLensPrecision` operate on sets of `findingMatchKey` values; precision is 1 when a lens raised nothing, and recall divides by `max(incumbent set size, 1)`.

`parseEngagementConfig` requires a tier threshold for `tiered` and a finite `minScoreTrigger` in 0..5 for `driver-triggered`. `shouldEngagePanel` returns `true` for `always`, for unknown tiers, for missing or non-finite driver scores, and as a fallthrough for configs lacking their threshold. `ablateEngagement` reports coverage 1 for zero observations and mean precision 1 for a policy engaging nothing.

## Connections

`src/ship/panel/brief.ts` and `src/ship/panel/synthesis.ts` use `node:crypto` (`createHash`, `createHmac`, `timingSafeEqual`). `src/ship/panel/adapters.ts` depends on `../../muse/complete.ts`, `../../review/muse-ember.ts`, `../../review/adversary.ts`, `../claude-review.ts`, `../kb-context.ts`, `../security.ts`, `../stage-toggles.ts`, `../types.ts`, and `../findings.ts`. `src/ship/panel/waves.ts` depends on `../findings.ts` and `../stage-toggles.ts`. `src/ship/panel/synthesis.ts` depends on `../findings.ts`, `../enforcement.ts`, and `../../shared.ts`. `src/ship/panel/shadow.ts` depends on `../findings.ts`, `../enforcement.ts` (type only), and a type-only ledger import from `../../../services/ultrathink/cost/ledger.ts`. `src/ship/panel/threshold.ts` and `src/ship/panel/brief.ts` depend on `../../review/policy.ts`. Adapters and runners receive external effects through injected parameters: completers, a `run` seam, environment, and stage toggles.

## Review notes

Check any change to `assignmentPayload`, `canonicalBrief`, `canonicalJson`, or `verdictPayload` against both signing and verification, since field order, sorting, undefined-field handling, and the `enforcement: null` substitution must stay symmetric. Check the adversary body format in `src/ship/panel/adapters.ts` against `REFUTED_PREFIX` and `findingTitle` matching in `src/ship/panel/synthesis.ts`; a format change silently stops zeroing. Check `severityTier` mapping, the adversary cap, and truncation counting together. Check budget paths in `runPanel` and `runShadow`: estimates sum adapters differently (brief lenses in `runPanel`, all passed adapters in `runShadow`), and the degraded path reports `estimatedTokens` from the ember adapter only. Check that `bindRaws` provenance overwriting and set-based deduplication in `diffFindings`/`perLensPrecision` still match caller expectations when duplicate or multi-lens findings appear.

<!-- openwiki:generated -->

## Used by

- `scripts/hosted-swarm-experiment.ts`
- `src/ship/ci-suites.ts`
- `src/ship/diff-risk.ts`

## Files

- `src/ship/panel/adapters.ts`
- `src/ship/panel/brief.ts`
- `src/ship/panel/shadow.ts`
- `src/ship/panel/synthesis.ts`
- `src/ship/panel/threshold.ts`
- `src/ship/panel/waves.ts`
