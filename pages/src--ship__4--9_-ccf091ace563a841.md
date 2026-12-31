<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"d20318553ff0520b21bcffe037736d6dfb98bb36c82d36b9e218a5a0706be6e0","sourceSha":"fc72c0139a146129196093daef715d8de2f4b9a3","sources":["src/ship/deep-decode.ts","src/ship/enforcement.ts","src/ship/finding-clusters.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings-return.ts","src/ship/findings.ts","src/ship/fix-loop-record.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship gate's findings ledger, scoring, reporting, enforcement decisions, and pre-push secret search.

## Interface

- `src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, and async `findDeepSecret`, which returns `DeepSecretVerdict` (`"clean"`, `"leak"`, or `"unfinished"`).
- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, pilot/enforcement types, `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`.
- `src/ship/finding-clusters.ts` exports `compareFindingIds`, `escapeInlineText`, `truncateInline`, `titleSignature`, `rootCauseKey`, `severityRank`, `clusterFindings`, `openSeverity`, `variantClusters`, and `clusterSummaryLines`.
- `src/ship/finding-comments.ts` exports `findingCommentBody` and `postFindingLineComments`; `src/ship/findings-return.ts` exports `sanitiseCommitAuthor`, `resolveReturnAddressee`, `buildFindingsReturnBundle`, and `postFindingsReturnComment`.
- `src/ship/finding-evidence.ts` exports `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`.
- `src/ship/findings.ts` exports severity/kind constants and defaults, `RUBRIC_VERSION`, `RUBRIC_V2`, `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `reverifyLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, and related ledger/record types.
- `src/ship/fix-loop-record.ts` exports `FIX_LOOP_RECORD_MARKER`, `fixLoopRecordBlock`, `parseFixLoopRecord`, and `resumePoint`.

No callers outside these files are shown in the given source.

## Contracts

- `findDeepSecret` in `src/ship/deep-decode.ts` splits text on whitespace, repeatedly applies its six word steps until no new form appears, and returns `"unfinished"` when the injected deadline passes or decoded characters exceed the budget. Secrets under the tiled threshold are matched literally; longer secrets are matched as 4-character pieces across decoded forms, in forward and reversed word order. Empty normalised secrets are skipped.
- `decideEnforcement` in `src/ship/enforcement.ts` is pure over injected `now`. Missing, malformed, stale, future-dated, or certificate-mismatched inputs produce typed reasons and `advisory` mode; a stage is `enforcing` only when its accumulated reasons list is empty. Certificate validation checks schema, stage roster, duplicate/missing stages, verdict values, reason arrays, `certified`/harness and ledger/`ledger-gate` agreement, and canonical hashing. Ledger validation checks record shape, outcome vocabulary, confidence range, and optional field types before calling live eligibility.
- `isOpenForScoring` in `src/ship/findings.ts` treats `open` and `disputed` as open; `waived`/`false-positive` resolve only with a non-empty reason; `addressed`/`superseded` resolve. `computeDriverScore` deducts 1 per open major, 0.5 per open minor capped at 2 total, caps at 2 with any open blocker, caps at 4 when a required stage in `RUBRIC_V2.requiredStages` has no `ran` record, floors at 0, and rounds to half steps.
- `reconcileRound` in `src/ship/findings.ts` reuses an open finding by match key, prior-path alias, or explicit `priorId` under path/line/kind/provenance/severity constraints; otherwise it allocates `F-<​nextId>`. An unseen open finding becomes `addressed` only when its cited line changed, or when a reviewer/reviewer-claimed added line satisfies `addedCodeLine`; path-only and unlocated findings are not auto-addressed on silence. Findings carrying unverified-relocation evidence are pinned against anchor moves and silence closure. `ledger.lastRound` only increases.
- `readjudicateLedger` in `src/ship/findings.ts` does nothing without `treeFiles`. It retargets confirmed renames, defers closure when a confirmed deletion has same-basename added candidates, and supersedes only when the path is absent from the tree and confirmed deleted. `reverifyLedger` supersedes only open, located, line-cited findings whose cited constructs are all absent from current content.
- `applyDispositionMarkers` in `src/ship/findings.ts` honours `muse-disposition:` lines only outside fences/blockquotes/indented code/HTML, only from allowlisted authors, and requires a sufficient reason for `waived`/`false-positive`. Comment ids are recorded only when a marker applied or was already satisfied and no marker in that comment was ignored. `rederiveImportedDispositions` reopens imported `addressed`/`superseded` closures, and reopens marker closures unless the cited live comment, author, applied-id membership, and marker text all verify.
- `parseLedgerFromComment` in `src/ship/findings.ts` trusts only the last ledger block, validates every finding and closure-evidence shape, recomputes `nextId`/`lastRound`, prunes applied ids to cited marker closures, validates any findings-return record against the imported ids, drops imported `priorPaths`, and returns `undefined` on any failure. `serialiseLedger` emits plain base64 up to 100,000 chars, then gzipped base64 up to 200,000 chars, then trims bodies of machine-closed findings, then of all findings.
- `changedRangesFromDiff` in `src/ship/finding-evidence.ts` records only old-side ranges with count > 0, so pure insertions contribute nothing; `locationChanged` returns false for missing ranges or missing line. `addedCodeLine` rejects quoted lines under 12 non-space characters or comment-only lines.
- `postFindingLineComments` in `src/ship/finding-comments.ts` skips non-open, already-posted, or unlocated findings, mutates `lineCommentId` only on a positive integer id from a zero-exit run, counts failures, and never throws. `postFindingsReturnComment` in `src/ship/findings-return.ts` rejects malformed repo/PR before invoking `gh`, and returns `{ok:false}` on non-zero exit or unusable id.
- `parseFixLoopRecord` in `src/ship/fix-loop-record.ts` uses only the last record block, bounds inflation, validates loop/round/stage shapes and repo/PR match, rejects records counting fewer rounds than `ledger.lastRound`, and throws internally (caught to `undefined`) if a referenced finding id is absent.

## Connections

- `src/ship/enforcement.ts` depends on `eligibility` and `CalibrationRecord` from `src/review/calibration.ts`, certificate hashing/schema from `src/ship/calibration/certificate.ts`, `SHIP_STAGE_KEYS` from `src/ship/stage-toggles.ts`, and `isRecord` from `src/shared.ts`.
- `src/ship/findings.ts` depends on `node:zlib`, diff helpers from `src/ship/finding-evidence.ts`, and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`. `src/ship/finding-clusters.ts` depends on finding types and `isOpenForScoring` from `src/ship/findings.ts`.
- `src/ship/finding-comments.ts` and `src/ship/findings-return.ts` depend on `defaultRun`/`Run` from `src/ship/run.ts` and `src/ship/types.ts`; the latter also uses `redactSecrets` from `src/redact.ts`.
- `src/ship/fix-loop-record.ts` depends on `node:zlib`, `isRecord` from `src/shared.ts`, finding types from `src/ship/findings.ts`, and `ReviewedRound` from `src/ship/fix-loop-rules.ts`.

## Review notes

- Check any change to step order, printable-output guards, or budgets in `src/ship/deep-decode.ts` against termination and `"unfinished"` behaviour.
- Check changes to validation in `src/ship/enforcement.ts` for new paths to `enforcing` with an empty reasons list.
- Check `src/ship/findings.ts` changes for disposition, alias, relocation, marker-visibility, and ledger-parse paths that could close or duplicate a finding without diff, content, or verified-marker evidence.
- Check rendering changes in `src/ship/finding-clusters.ts` and `src/ship/findings-return.ts` for unescaped titles, paths, ids, or author text, and for altered budget fallbacks.
- Check serialisation changes in `src/ship/findings.ts` and `src/ship/fix-loop-record.ts` for size limits, last-block selection, recomputed counters, and rejection on malformed input.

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

- `src/ship/deep-decode.ts`
- `src/ship/enforcement.ts`
- `src/ship/finding-clusters.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings-return.ts`
- `src/ship/findings.ts`
- `src/ship/fix-loop-record.ts`
