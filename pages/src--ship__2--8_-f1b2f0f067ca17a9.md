<!-- openwiki:v1 {"module":"src/ship (2/8)","sourcesHash":"0944725057f921edbe001b87c6887f59cec0832ee710ac13e6c685ebe21e72ce","sourceSha":"c33dec7bab793eda6d4739bba6530903e78a9b49","sources":["src/ship/claude-review.ts","src/ship/cli.ts"]} -->
# src/ship (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the `ship` flow that assesses work, opens and reviews a pull request, and merges it only after gated checks, including a Claude-based diff reviewer.

## Interface

- `src/ship/claude-review.ts` exports `CLAUDE_REVIEW_MODEL`, `CLAUDE_REVIEW_TIMEOUT_MS`, `MAX_DIFF_BYTES`, `claudeReviewPrompt(nonce)`, `parseReview(stdout)`, `baseBranch(stdout)`, `fenceDiff(diff, nonce)`, `reviewWithClaude(input)`, `usesClaudeReviewer(config)`, and types `ParsedComment` and `ParsedReview`.
- `usesClaudeReviewer` returns true only for `config.reviewer === "claude"`. In the provided part of `src/ship/cli.ts`, `stepReview` selects `reviewWithClaude` on that predicate, alongside app, Muse, hierarchy, CodeRabbit, Greptile, and `"none"` branches.
- `src/ship/cli.ts` exports `ShipDeps`, `PreflightCredential`, `PreflightThreads`, `PrPreflight`, and `prPreflight(input)`. `prPreflight` is called by `stepPr` immediately before PR creation.
- Internal steps visible in this part of `src/ship/cli.ts` include `stepAssess`, `stepPr`, `stepReview`, `stepMerge`, `stepRun`, `stepResolve`, `stepRepairRuntime`, and `stepVerifyPhase`. No dispatcher beyond these definitions was shown.

## Contracts

- `parseReview` accepts one JSON object, optionally inside a single code fence. It requires an integer score in `0..GREPTILE_MAX_SCORE` and a `comments` array; blank string comments are skipped, and any other unusable comment entry fails the whole parse. Malformed `resolved` entries are dropped individually.
- `reviewWithClaude` returns `ReviewResult` with `source: "cli"`. Failures from `gh pr view`, `git fetch`, `git diff`, empty diff, diff over `MAX_DIFF_BYTES`, non-zero `claude` exit, or unparsable output become `status: "failed"`, `score: null`, and a redacted one-line error truncated to 200 chars by `shortError`.
- A completed result must be consistent: score `GREPTILE_MAX_SCORE` with any comment fails, and a lower score with zero comments fails.
- `baseBranch` returns `undefined` for non-JSON, missing `baseRefName`, empty names, and names starting with `-`. The diff is `origin/<​base>...<​headSha>` using `SAFE_DIFF_FLAGS`.
- `fenceDiff` generates delimiters containing a per-call nonce and replaces `<​<​<​UNTRUSTED_PR_DIFF_` prefixes inside the diff with `[escaped]`.
- In `src/ship/cli.ts`, `stepReview` requires local `HEAD` to equal the PR head unless reusing a completed round for that head. `mergeOnce` requires the latest passing review, or a valid waiver, for the exact current head.
- State-write failures are surfaced as failures. `writeReviewRound` runs under `withFileLock` and carries prior rounds or ship fields forward only for a verified origin seal, or for a seal-absent record when the anchor key is `null`.
- Reviewer `"none"` records a `ReviewWaiver` and a `review-waiver:<​sha>` phase audit; it does not fabricate a completed round. Completed reviews record `review:<​sha>` audits.
- `stepVerifyPhase` performs checks on transition sequence contiguity and `transitionStats` consistency without writing, based on the shown implementation.

## Connections

- `src/ship/claude-review.ts` depends on `../redact.ts` (`redactSecrets`), `./findings.ts`, `./git-safe-diff.ts`, `./run.ts`, and `./types.ts`, and invokes `gh`, `git`, and `claude` through the injected `Run`.
- The provided part of `src/ship/cli.ts` depends on ship modules for assessment, PR body, GitHub access, Greptile, merge gating, state, signals, and each reviewer, plus `../claude/*`, `../config.ts`, `../decisions/gate.ts`, `../host/*`, `../mcp/*`, and `../workflow/phase-loop*`.

## Review notes

- Check any change to parsing against score range, score/comment consistency, bare-string comments, `priorId` matching `/^F-\d+$/`, and bounded `resolved` claims.
- Check diff handling for nonce generation, fence escaping, empty-diff and byte-limit failures, and rejection of `-`-prefixed base names.
- Check reviewer selection, head-SHA equality, round reuse, retry counting, and that failed or timed-out rounds do not count as failed completed rounds in `countFailedRounds`.
- Check ordering around state writes, stopped comments, phase audits, and merge confirmation; several paths return failure when a write or audit does not land.
- Check origin-seal, session-anchor, owner-allowlist, and waiver logic for fail-closed behaviour on missing, invalid, or mismatched values.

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

- `src/ship/claude-review.ts`
- `src/ship/cli.ts`
