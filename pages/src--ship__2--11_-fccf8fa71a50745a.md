<!-- openwiki:v1 {"module":"src/ship (2/11)","sourcesHash":"6483b37944a875b5e491481eca5f2b2afa9a6032dedf690e65cc9ae628122003","sourceSha":"03c3395cca880c88371c38875c5f37dcea3c69bc","sources":["src/ship/ci-uplift.ts","src/ship/claude-review.ts","src/ship/cli.ts"]} -->
# src/ship (2/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship` implements the ship workflow that assesses work, opens and reviews a pull request, and merges it only after gated checks, plus its CI prompt uplift and Claude-based reviewer.

## Interface

- `src/ship/ci-uplift.ts` exports `ULTRATHINK_CI_UPLIFT_ENV`, `GSD_POTETO_COMMAND`, types `CiUpliftPrefixInput`, `CiSwarmFsSeam`, `CiSwarmAvailability`, and functions `isCiUpliftEnabled(env)`, `buildCiUpliftPrefix(input)`, and `ciSwarmCommandAvailable(env, fsSeam?)`. No caller is shown in the given sources.
- `src/ship/claude-review.ts` exports `CLAUDE_REVIEW_MODEL`, `CLAUDE_REVIEW_TIMEOUT_MS` (600000), `MAX_DIFF_BYTES` (2 MiB), `claudeReviewPrompt(nonce)`, `parseReview(stdout)`, `baseBranch(stdout)`, `fenceDiff(diff, nonce)`, `reviewWithClaude(input)`, `usesClaudeReviewer(config)`, and types `ParsedComment` and `ParsedReview`. In `src/ship/cli.ts`, `stepReview` calls `reviewWithClaude` when `usesClaudeReviewer` matches and passes `CLAUDE_REVIEW_TIMEOUT_MS`.
- `src/ship/cli.ts` (part 1 of 2 only) exports `ShipDeps`, `PreflightCredential`, `PreflightThreads`, `PrPreflight`, and `prPreflight(input)`. Its internal steps include `stepAssess`, `stepPr`, `stepReview`, `stepMerge`, `stepRun`, `stepResolve`, `stepRepairRuntime`, and `stepVerifyPhase`.

## Contracts

- `isCiUpliftEnabled` returns true only for trimmed, case-insensitive `1`, `true`, or `on`. `buildCiUpliftPrefix` dedupes changed files after rendering, lists at most 50, caps goal text at 500 characters and each file label at 300, collapses control characters to spaces, XML-escapes `&<​>"`, replaces lone surrogates, and avoids splitting escaped entities at a cap. `prLabel` renders only a positive safe integer supplied as a number or canonical decimal string.
- `ciSwarmCommandAvailable` checks four fixed directories under trimmed `env.HOME` through the injected or default `existsSync`; missing HOME or any thrown error returns `{available: false}`.
- `parseReview` accepts one JSON object, optionally fenced, requires an integer score from 0 to `GREPTILE_MAX_SCORE` and a comments array, drops blank string comments, and returns `{ok: false}` for any other unusable comment entry. Malformed `resolved` entries are dropped rather than failing the parse.
- `reviewWithClaude` returns a `failed` `ReviewResult` on `gh pr view`, `git fetch`, or `git diff` failure, on an empty diff, on a diff over `MAX_DIFF_BYTES`, on a non-zero `claude` exit, on an unparsable reply, and when score 5 has comments or a lower score has none. Errors pass through `shortError`, which redacts, collapses whitespace, and truncates to 200 characters. `baseBranch` returns undefined for names starting with `-`.
- In `src/ship/cli.ts`, `writeReviewRound` carries prior rounds/ship fields only when the prior origin seal verifies, or when the prior is seal-absent and the anchor key is exactly `null`. State-write failures return `state write failed` outcomes before comments are posted. `stepReview` reuses a completed round only for the same head SHA, otherwise requires local `HEAD` to equal the PR head. `mergeOnce` merges only after `reviewPasses` and `mergeGate` pass for the exact head, then after `confirmPhaseMerge` accepts a recorded audit, waiver, or owner override for that head.

## Connections

- `src/ship/ci-uplift.ts` depends only on `node:fs` and `node:path`.
- `src/ship/claude-review.ts` depends on `../redact.ts`, `./findings.ts`, `./git-safe-diff.ts`, `./run.ts`, and `./types.ts`, and invokes `gh`, `git`, and `claude` through the injected `Run`.
- `src/ship/cli.ts` depends on `../claude/atomic.ts`, `../claude/state.ts`, `../claude/origin-seal.ts`, `../config.ts`, `../decisions/gate.ts`, `../host/engine.ts`, `../host/omp-phase.ts`, `../mcp/client.ts`, `../workflow/phase-loop.ts`, and sibling `src/ship` modules for assessment, reviewers, GitHub, merge gating, PR body, signals, and state.

## Review notes

- Check any change to escaping, capping, or deduping in `src/ship/ci-uplift.ts` against values containing newlines, controls, entities, and surrogate pairs, since the rendered labels enter a prompt prefix.
- Check reviewer dispatch in `stepReview`: config selection, reused-round handling, pending-to-timeout conversion, retry and max-round counting, and the Muse fix loop's persisted rounds.
- Check that score/comment consistency, diff-size failure, and nonce fencing in `src/ship/claude-review.ts` stay aligned with `parseReview` and `GREPTILE_MAX_SCORE`.
- Check seal-carrying conditions in `writeReviewRound` and audit citation in `confirmPhaseMerge` (`review:<​sha>`, `review-waiver:<​sha>`, `override:<​sha>`) before any merge-path change.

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

- `src/ship/ci-uplift.ts`
- `src/ship/claude-review.ts`
- `src/ship/cli.ts`
