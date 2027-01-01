<!-- openwiki:v1 {"module":"src/ship (6/12)","sourcesHash":"22140d5266fcf94ad02f514108f2ee04e3cd8b3e6619ec4cb696d1e918f51f8a","sourceSha":"cf1de382ae17b3efdff6ec9850ba6787084ec681","sources":["src/ship/findings.ts","src/ship/fix-loop-record.ts","src/ship/fix-loop-rules.ts","src/ship/git-safe-diff.ts"]} -->
# src/ship (6/12)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines first-class per-PR review findings with driver-computed scoring, persisted fix-loop state, review/fix loop decisions, and safe patch-rendering git invocations.

## Interface

- `src/ship/findings.ts` exports `RUBRIC_VERSION`, `RUBRIC_V2`, `FINDING_SEVERITIES`, `FINDING_KINDS`, `DEFAULT_FINDING_SEVERITY`, `DEFAULT_FINDING_KIND`, `INCUMBENT_PROVENANCE`, types `Finding`, `RawFinding`, `FindingLedger`, `FindingDisposition`, `DriverScore`, `StageRun`, `ResolvedClaim`, `FindingsReturnRecord`, and functions `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `reverifyLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, plus `FINDINGS_LEDGER_MARKER`. Within the shown source, `src/ship/fix-loop-rules.ts` calls `normaliseSeverity`, and `src/ship/fix-loop-record.ts` imports its types.
- `src/ship/fix-loop-record.ts` exports `FIX_LOOP_RECORD_MARKER`, `fixLoopRecordBlock`, `parseFixLoopRecord`, `resumePoint`, and types `FixLoopRecord`, `ResumePoint`. `parseFixLoopRecord` requires a `FindingLedger` and reconstructs `ReviewedRound` values from ledger findings.
- `src/ship/fix-loop-rules.ts` exports types `ReviewedRound`, `FixLoopState`, `FixRequest` and functions `openFixLoop`, `withRound`, `latestRound`, `newSevereFindings`, `isQuietRound`, `settle`, `judgeReview`, `judgeFix`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags(argv)`.

## Contracts

- In `src/ship/findings.ts`, `computeDriverScore` starts at `RUBRIC_V2.base`, deducts 1 per open major and 0.5 per open minor capped at 2 total, caps at 2 with any open blocker, caps at 4 when a required stage (`incumbent`, `sca`, `opengrep`, `ai-security`) lacks a `ran` record, clamps below at 0, and rounds to half steps. `isOpenForScoring` counts `open` and `disputed`, counts `waived`/`false-positive` only without a non-empty reason, and excludes `addressed`/`superseded`/`decided`. Nits are counted, not deducted.
- `reconcileRound` allocates ids `F-<​nextId>` incrementing `nextId`, matches re-raises by normalised path, kind, and first 120 whitespace-collapsed body characters (line excluded), also matches `priorPaths` aliases and `priorId` via `namesRecord` (same provenance/kind/path, within 20 lines, no severity increase). Duplicate raises of one id in a round are dropped. Owner-`decided` matches and qualifying human-closed repeats are returned as `repeats`, not re-raised. An unseen open finding is marked `addressed` only when its cited line changed via `locationChanged`, or via a verified `ResolvedClaim`/`resolution` for incumbent minor/nit non-security located findings where `addedCodeLine` confirms the quoted line; path-only and unlocated findings, same-head findings, disputed findings, and findings with `unverified relocation candidate` evidence are skipped. Re-raises delete `resolution` and, unless anchor-pinned, update head/location and `priorPaths`.
- `readjudicateLedger` returns no closures when `snapshot.treeFiles` is undefined, only processes `open` located findings, retargets on confirmed rename (except pinning prior paths when relocation is unverified), supersedes only when the path is absent from the tree and confirmed in `deletedFiles` with no same-basename added file, and otherwise leaves findings open when same-basename added candidates exist. `reverifyLedger` returns no closures without `snapshot.fileContent`, skips open findings without `lineStart`, prefers fenced constructs over inline spans, ignores constructs under 12 non-space characters or comment-only lines, and supersedes only when no construct appears in whitespace-normalised file content.
- `applyDispositionMarkers` honours only lines outside fences/HTML comments/blockquotes/indented code matching `muse-disposition: F-<​n> <​status> [reason]`, skips verdict comments, requires allowlisted authors (case-insensitive), requires a reason of at least 10 characters and two words for `waived`/`false-positive`/`decided`/`reopen`, treats `decided` as terminal except for `reopen`, and records a comment id in `appliedDispositionCommentIds` only when a marker applied or was satisfied and none was ignored. `rederiveImportedDispositions` reopens imported `addressed`/`superseded` unconditionally and reopens marker closures unless the cited live comment, author, applied id, status, and reason all verify; on undefined comments it also clears `appliedDispositionMarkers`.
- `serialiseLedger` normalises severity/kind, emits plain base64 up to 100,000 chars, then `gz:` base64 up to 200,000 chars, then trims bodies to 300 chars first for machine-closed then all findings. `parseLedgerFromComment` uses only the last ledger block, returns `undefined` on any validation failure, recomputes `nextId` and `lastRound` from records, drops imported `priorPaths`, prunes applied comment ids to ids cited by marker closures, and validates `findingsReturn` shape, score range/half-steps, ids, and head/round relations.
- In `src/ship/fix-loop-record.ts`, `fixLoopRecordBlock` drops oldest rounds into `before` until the gzipped block is at most 8,000 chars. `parseFixLoopRecord` uses the last block, inflates with a 1,000,000-byte limit, returns `undefined` on mismatch of repo/pr, invalid shape, score outside 0..5, unknown status, or `before + rounds.length <​ ledger.lastRound`; a missing finding id throws inside and is caught as `undefined`. `resumePoint` returns `standing` for the latest head, `pushed` when head equals `push`, otherwise folds all rounds into `before` with no rounds.
- In `src/ship/fix-loop-rules.ts`, `judgeReview` settles `passed` only from the chart snapshot, settles `blocked`/`needs-fixes` for non-completed or empty-comment reviews before any fix, then applies stop, cap, and Candidate B branches before returning a fix request. `newSevereFindings` counts blocker/major comments whose identity (ledger id or path/line/first-line content) is new or escalated in severity. `judgeFix` rejects failed, uncommitted, same-head, already-seen-head, and same-tree results; `openFixLoop` bounds prior-head fingerprint git calls to 64 and only for hex-like heads.
- In `src/ship/git-safe-diff.ts`, `withSafeDiffFlags` inserts `--no-ext-diff --no-textconv` after recognised patch subcommands only, removes caller `--ext-diff`/`--textconv`/`--no-` variants before any `--` separator, and returns other argv unchanged.

## Connections

- `src/ship/findings.ts` depends on `node:zlib`, `addedCodeLine`, `ChangedRanges`, and `locationChanged` from `src/ship/finding-evidence.ts`, and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/fix-loop-record.ts` depends on `node:zlib`, `isRecord` from `src/shared.ts`, and types from `src/ship/findings.ts`, `src/ship/fix-loop-rules.ts`, and `src/ship/types.ts`.
- `src/ship/fix-loop-rules.ts` depends on types from `src/ship/absolute-check.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/review-continuum.machine.ts`, and `src/ship/types.ts`, plus `normaliseSeverity` from `src/ship/findings.ts` and `FIX_LOOP_MAX_ROUNDS_ENV` from `src/ship/round-cap.ts`.
- `src/ship/git-safe-diff.ts` has no imports in the shown source.

## Review notes

- Check any change to `RUBRIC_V2`, severity/kind lists, `isOpenForScoring`, or reason sufficiency against score recomputation and imported-ledger validation in the same file.
- Check `findingMatchKey`, `namesRecord`, path normalisation/casing, `priorPaths` handling, and relocation-evidence pinning together; they jointly determine duplicate allocation and false addressing.
- Check marker visibility parsing (`linesOutsideFences`), verdict-comment exclusion, allowlist, blocked-callback, and one-shot comment-id recording together; a superset change in `commentHasVisibleDispositionMarker` must not become an application decision.
- Check serialisation size fallbacks and `parseLedgerFromComment` strictness together, including evidence-shape regexes, `findingsReturn` validation, and applied-id pruning.
- Check `src/ship/fix-loop-record.ts` round-count and finding-id reconstruction against ledger `lastRound`, and `src/ship/fix-loop-rules.ts` tree-cycle detection against SHA-only fallbacks when `fingerprint` returns undefined.
- Check `src/ship/git-safe-diff.ts` subcommand and global-option lists against argv forms that place values, `--`, or pathspecs before the subcommand.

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

- `src/ship/findings.ts`
- `src/ship/fix-loop-record.ts`
- `src/ship/fix-loop-rules.ts`
- `src/ship/git-safe-diff.ts`
