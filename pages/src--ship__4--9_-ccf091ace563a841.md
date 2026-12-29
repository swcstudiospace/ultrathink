<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"37c231f61f19eaa18ebd309b04dbd140a82d0375624f00c70ada13014b6e48ba","sourceSha":"95dad6d8ad49c77d64761bc780ffd250491ae115","sources":["src/ship/deep-decode.ts","src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings-return.ts","src/ship/findings.ts","src/ship/fix-loop-record.ts","src/ship/fix-loop-rules.ts","src/ship/git-safe-diff.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship pipeline's findings ledger and driver scoring, fix-loop state and rules, deep credential decoding, per-stage enforcement decisions, and safe handling of untrusted git diffs.

## Interface

- `src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, `DeepSecretVerdict`, and `findDeepSecret(text, secrets, deadline, charBudget?)`; `findDeepSecret` is the only async entry point and composes the decoders internally.
- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, `PilotStageEvidence`, `PilotEvidenceRecord`, `EnforcementMode`, `EnforcementReasonCode`, `EnforcementReason`, `StageEnforcement`, `EnforcementDecision`, `EnforcementInput`, `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`.
- `src/ship/finding-comments.ts` exports `findingCommentBody` and `postFindingLineComments`, which posts via an injected or default `Run` and mutates posted findings' `lineCommentId`.
- `src/ship/finding-evidence.ts` exports `ChangedRanges`, `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`; `src/ship/findings.ts` calls the first, second, and fourth of these helpers.
- `src/ship/findings-return.ts` exports `sanitiseCommitAuthor`, `resolveReturnAddressee`, `buildFindingsReturnBundle`, and `postFindingsReturnComment`.
- `src/ship/findings.ts` exports the finding and ledger types, `RUBRIC_VERSION`, `FINDING_SEVERITIES`, `FINDING_KINDS`, `DEFAULT_FINDING_SEVERITY`, `DEFAULT_FINDING_KIND`, `INCUMBENT_PROVENANCE`, `RUBRIC_V2`, `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `FINDINGS_LEDGER_MARKER`, `serialiseLedger`, `ledgerCommentBlock`, and `parseLedgerFromComment`.
- `src/ship/fix-loop-record.ts` exports `FIX_LOOP_RECORD_MARKER`, `FixLoopRecord`, `fixLoopRecordBlock`, `parseFixLoopRecord`, `ResumePoint`, and `resumePoint`.
- `src/ship/fix-loop-rules.ts` exports `ReviewedRound`, `FixLoopState`, `FixRequest`, `openFixLoop`, `withRound`, `latestRound`, `settle`, `judgeReview`, and `judgeFix`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags(argv)`.

## Contracts

- `findDeepSecret` splits text on whitespace, expands each distinct word by repeatedly applying its six decode steps until no new form appears, and returns `"leak"`, `"clean"`, or `"unfinished"`; exceeding the deadline or decoded-character budget returns `"unfinished"`, and pieces shorter than four characters are not indexed as tiled evidence.
- Individual decoders leave a run unchanged when its decoded bytes fall outside printable ASCII, when base32 leftover bits are non-zero or length is invalid, when hex length is odd, or when an escape code point exceeds `0x10FFFF`.
- `decideEnforcement` marks every stage `"advisory"` unless certificate, live ledger, and pilot checks all produce no reasons; any malformed, missing, stale, future-dated, duplicated, or certificate-mismatched input adds a typed `EnforcementReason` instead of throwing, and `isStageEnforcing` is true only for an explicit `"enforcing"` entry.
- `computeDriverScore` deducts 1 per open major and 0.5 per open minor capped at 2 total, caps at 2 with any open blocker, caps at 4 when a required stage has no `"ran"` record, and rounds to half steps clamped at 0; `isOpenForScoring` counts `open` and `disputed`, and counts `waived` or `false-positive` only when a non-empty reason is present.
- `reconcileRound` reuses an open finding on match-key, prior-path alias, or an explicit prior id satisfying path, proximity, kind, provenance, and non-increasing severity; it marks an unseen open finding `addressed` only when its cited line changed or a reviewer claim quotes a qualifying added code line, and disputed findings are skipped.
- `readjudicateLedger` returns no closures when `treeFiles` is absent, retargets confirmed renames, defers supersession when a same-basename added file exists, and otherwise supersedes only paths absent from the tree and confirmed deleted.
- `parseLedgerFromComment` uses only the last ledger block, rejects any finding failing its field, disposition, or evidence-shape checks, recomputes `nextId` and `lastRound` from validated records, drops `priorPaths`, and returns `undefined` on any failure; `serialiseLedger` falls back from plain base64 to gzip to body-trimmed gzip by encoded size.
- `applyDispositionMarkers` honours markers only outside fences, blockquotes, indented code, and HTML comments or blocks, only from allowlisted authors, and requires a reason of at least 10 characters in at least two words for `waived` or `false-positive`.
- `parseFixLoopRecord` returns `undefined` when the last block is absent, fails to inflate or parse, fails shape checks, mismatches the ledger repo or PR, counts fewer rounds than the ledger, or references a missing finding id; `fixLoopRecordBlock` drops oldest rounds while the encoded block exceeds 8,000 characters.
- `withSafeDiffFlags` inserts `--no-ext-diff` and `--no-textconv` only after a listed patch-rendering git subcommand, strips caller spellings of those switches before any `--`, and returns other argv unchanged.

## Connections

- `src/ship/findings.ts` depends on `src/ship/finding-evidence.ts` and on `GREPTILE_MAX_SCORE` from `src/ship/types.ts`; `src/ship/finding-comments.ts` depends on `src/ship/findings.ts`, `src/ship/run.ts`, and `src/ship/types.ts`.
- `src/ship/findings-return.ts` depends on `redactSecrets` from `src/redact.ts`, the `Finding` type, `defaultRun`, and `Run`.
- `src/ship/fix-loop-record.ts` depends on `isRecord` from `src/shared.ts`, zlib gzip helpers, and types from `src/ship/findings.ts`, `src/ship/fix-loop-rules.ts`, and `src/ship/types.ts`; `src/ship/fix-loop-rules.ts` depends on types from `src/ship/muse-fix-loop.ts`, `src/ship/review-continuum.machine.ts`, `src/ship/round-cap.ts`, and `src/ship/types.ts`, and shells out through the injected `Run` for `git show`.
- `src/ship/enforcement.ts` depends on `eligibility` from `src/review/calibration.ts`, certificate helpers from `src/ship/calibration/certificate.ts`, `SHIP_STAGE_KEYS` from `src/ship/stage-toggles.ts`, and `isRecord` from `src/shared.ts`.
- `src/ship/deep-decode.ts`, `src/ship/finding-evidence.ts`, and `src/ship/git-safe-diff.ts` have no imports in the given source; the first two of these and `src/ship/findings.ts` use `Buffer`, and `src/ship/findings.ts` and `src/ship/fix-loop-record.ts` use `node:zlib`.

## Review notes

- Check any change to match keys, path normalisation, or alias handling in `src/ship/findings.ts` against duplicate-id allocation and retargeted findings, and any scoring change against `RUBRIC_V2` arithmetic and cap ordering.
- Check decoder changes for termination and for the printable-output and round-trip guards, and enforcement changes for a new path that reaches `"enforcing"` without all gates passing.
- Check ledger and fix-loop parsing changes for rejection of malformed trailing blocks, recomputation rather than trust of counters, and preservation of ids.
- Check diff-parsing changes for the old-side-only, zero-context, and insertion-excluded behaviour, and `withSafeDiffFlags` changes for global-option skipping and pathspec handling after `--`.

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
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings-return.ts`
- `src/ship/findings.ts`
- `src/ship/fix-loop-record.ts`
- `src/ship/fix-loop-rules.ts`
- `src/ship/git-safe-diff.ts`
