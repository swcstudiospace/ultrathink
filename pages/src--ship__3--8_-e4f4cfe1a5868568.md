<!-- openwiki:v1 {"module":"src/ship (3/8)","sourcesHash":"c426516439f77bc6623ca5fb2c69c2fb9cbee0b4e2be782b27ff8a72e7ab931b","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/cli.ts","src/ship/coderabbit-review.ts","src/ship/cp02/compare.ts","src/ship/cp02/export.ts","src/ship/cp02/reconcile.ts","src/ship/cp02/types.ts","src/ship/cp02/validate.ts","src/ship/deep-decode.ts"]} -->
# src/ship (3/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` anchors session state to a verified directory and pull request, maps external review evidence into ship decisions, accounts for CP02 evaluation exports, and searches encoded text for leaked secrets.

## Interface

- `src/ship/cli.ts` (part 2 only): exports `runShip(argv, deps)`, `judgeSessionModel(modelResolution)`, `establishMarkerForTest(lexical, candidate)`, and `resetEstablishedMarkerPinForTest(lexical?)`. `runShip` dispatches to internal `stepBind`, `stepBound`, `stepFind`, `stepMarkMerged`, and other command steps via `runShipInner`; `main` wires concrete dependencies when run as the entry point.
- `src/ship/coderabbit-review.ts`: exports `reviewWithCodeRabbit(input)`, `usesCodeRabbitReviewer(config)`, and `usesNoReviewer(config)`.
- `src/ship/cp02/compare.ts`: exports `compareCp02(cohort, baseline, candidate)`.
- `src/ship/cp02/export.ts`: exports `buildCp02ExportForPr(sources)`, `cp02VerdictInfo(rec)`, and the `Cp02PrSources` / `Cp02VerdictInfo` types.
- `src/ship/cp02/reconcile.ts`: exports `reconcileCp02(data)` and `quantiseDecimal(numerator, denominator, dp)`.
- `src/ship/cp02/types.ts`: exports the `Cp02Task`, `Cp02Attempt`, `Cp02Review`, `Cp02BillingRow`, `Cp02Export`, `Cp02Reconciliation`, `Cp02Cohort`, `Cp02FamilyResult`, and `Cp02Comparison` types, plus `CP02_TRUST_BOUNDARY` and `CP02_LIMITS`.
- `src/ship/cp02/validate.ts`: exports `Cp02Invalid`, `requireCp02`, `isIdent`, `isDigest`, `isAmount`, `isRecord`, `indexed`, the `TASK_FIELDS` / `ATTEMPT_FIELDS` / `REVIEW_FIELDS` / `BILLING_FIELDS` constants, and row types.
- `src/ship/deep-decode.ts`: exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, `findDeepSecret`, and the `DeepSecretVerdict` type.

## Contracts

- `sessionsPin` in `src/ship/cli.ts` returns `undefined` when the sessions path is missing, symlinked, not a directory, mismatched with its anchor, or previously proven deleted in-process; deletion proof uses `fstatSync(...).nlink === 0` or a `/proc/self/fd/` `(deleted)` suffix via `pinWasDeleted`.
- Anchor, marker, and key reads require `O_NOFOLLOW` opens, regular-file checks, size limits, and identity matches on `dev`/`ino`/`real`/`pdev`/`pino`; `hasEstablishedMarker` also requires a `timingSafeEqual` MAC match, and `writeAnchorWithBootstrapKey` rolls back via recorded backups and landed identities when later writes fail.
- `stepBind`, `stepBound`, `stepFind`, and `stepMarkMerged` re-check `inSessionsDir` around GitHub calls and require GitHub status, head compatibility (`headVerified` / `attemptHeadOk`), author continuity, non-fork proof (`forkUnproven`), and URL-repo equality before reporting or recording a PR.
- `readRecordNoFollowBound` binds a record to one inode by re-reading the fd and requiring identical bytes, size, `mtimeMs`, and `ctimeMs`; `stepFind` counts unparsable or replaced files as `skipped`.
- `src/ship/cp02/validate.ts` throws `Cp02Invalid` through `requireCp02` on wrong shapes; `indexed` requires exact field sets, valid idents, and identical duplicates.
- `reconcileCp02` accepts a task only when its current-revision verdict set is exactly `{pass}`, marks `{pass, fail}` contested, lists superseded reviews as stale, and emits `usd_per_accepted_task` only when billing is complete and at least one task is accepted; `compareCp02` additionally requires distinct arm scopes, cohort/rubric equality, and disjoint billing references.
- `findDeepSecret` returns `"leak"` on a literal or tiled match, `"unfinished"` when the deadline or character budget is exceeded, and `"clean"` only after every distinct word is expanded through all decoders.

## Connections

- `src/ship/cli.ts` calls Node filesystem and crypto APIs (`openSync`, `fstatSync`, `readSync`, `realpathSync`, `createHash`, `createHmac`, `timingSafeEqual`, `randomBytes`), injected `deps.github`, and same-module helpers such as `bindShip`, `markShipMerged`, `readAnchor`, and `writeAnchor` whose definitions are outside the shown excerpt.
- `src/ship/coderabbit-review.ts` imports `ReviewThread` / `ReviewThreads` from `src/ship/github.ts`, `openThreadComments` from `src/ship/greptile.ts`, and result/config types from `src/ship/types.ts`.
- `src/ship/cp02/compare.ts` depends on `reconcileCp02`, `quantiseDecimal`, validators, and `CP02_LIMITS`; `src/ship/cp02/reconcile.ts` depends on validators and `CP02_TRUST_BOUNDARY`; `src/ship/cp02/export.ts` depends only on CP02 types and `isIdent` / `requireCp02`.
- `src/ship/deep-decode.ts` depends on `Buffer` decoding and `setImmediate` yields; it has no filesystem access in the shown code.

## Review notes

- Check every identity comparison in `src/ship/cli.ts` still covers `dev`, `ino`, `real`, `pdev`, and `pino`, and that new return paths in `sessionsDirResetProven`, `sessionsPin`, and the step functions fail closed (`false` / `undefined` / `ok: false`) rather than falling through.
- Check rollback in `writeAnchorWithBootstrapKey` against concurrent replacement: `recordLanded`, `preExisting`, and `landed` must agree before any backup is renamed or unlinked.
- Check GitHub-gated paths keep the post-call `inSessionsDir` re-check and thread `expectedDev` / `expectedIno` / `expectedHash` from `readBoundSnapshot` into the locked writers.
- Check CP02 changes preserve exact-field validation, producer-versus-reviewer exclusion, `BigInt` money math, and half-even quantisation; check `findDeepSecret` changes preserve the `MIN_PIECE`, budget, and deadline behaviour so `"clean"` is never returned from a truncated search.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/fix-pipeline.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`
- `src/ship/boot/pipeline.ts`

## Files

- `src/ship/cli.ts`
- `src/ship/coderabbit-review.ts`
- `src/ship/cp02/compare.ts`
- `src/ship/cp02/export.ts`
- `src/ship/cp02/reconcile.ts`
- `src/ship/cp02/types.ts`
- `src/ship/cp02/validate.ts`
- `src/ship/deep-decode.ts`
