<!-- openwiki:v1 {"module":"src/ship (2/8)","sourcesHash":"cdd93e8ad89718dac2375dcf0d03988b368fd6a3f446c527952a7801d6d29890","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/claude-review.ts","src/ship/cli.ts"]} -->
# src/ship (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements the ship workflow driver and one interchangeable PR reviewer that returns a scored, structured verdict for the merge gate.

## Interface

`src/ship/claude-review.ts` exports `CLAUDE_REVIEW_MODEL`, `CLAUDE_REVIEW_TIMEOUT_MS` (600_000), `MAX_DIFF_BYTES` (2 MiB), `claudeReviewPrompt(nonce)`, `parseReview(stdout)`, `baseBranch(stdout)`, `fenceDiff(diff, nonce)`, `reviewWithClaude(input)`, `usesClaudeReviewer(config)`, and the `ParsedComment`/`ParsedReview` types. `stepReview` in `src/ship/cli.ts` calls `reviewWithClaude` only when `usesClaudeReviewer` matches, passing `CLAUDE_REVIEW_TIMEOUT_MS`.

`src/ship/cli.ts` exports the `ShipDeps` dependency bag (config, `run`, `now`, `github`, `review`, injectable `museReview`/`hierarchyReview`, `assess`, `signals`, `diff`, judge `engine`, `greptile`, `sleep`, optional `decisions` and `phaseLoopStore`), the `PreflightCredential`, `PreflightThreads`, and `PrPreflight` types, and `prPreflight(input)`, which `stepPr` invokes immediately before PR creation. Internal steps visible here are `stepAssess`, `stepPr`, `stepReview`, `stepMerge`, `stepRun` (which chains assess → pr → review → merge), `stepResolve`, `stepRepairRuntime`, and `stepVerifyPhase`, plus merge helpers `mergeOnce`, `confirmPhaseMerge`, `blockMerge`, and `finishMerge`.

## Contracts

In `src/ship/claude-review.ts`, `reviewWithClaude` never throws to its caller in the paths shown: every failure returns a `ReviewResult` with `source: "cli"`, `status: "failed"`, `score: null`, empty comments, the input `headSha`, and a redacted single-line error truncated to 200 chars by `shortError`. It fails when `gh pr view` fails or yields no usable base branch, when `git fetch` or `git diff` fails, when the diff is empty, or when it exceeds `MAX_DIFF_BYTES`. `baseBranch` returns `undefined` for non-JSON, missing, blank, or `-`-prefixed names. The diff is taken as `origin/<​base>...<​headSha>` with `SAFE_DIFF_FLAGS`, and is fenced by `fenceDiff` using a per-call 16-byte hex nonce; any `<​<​<​UNTRUSTED_PR_DIFF_` inside the diff is replaced so it cannot close the fence. `parseReview` strips at most one surrounding code fence, requires a JSON object with an integer score in `0..GREPTILE_MAX_SCORE` and a comments array, drops blank string entries, converts bare strings via `normaliseSeverity`/`normaliseKind` defaults, and fails the whole parse on any other unusable entry. `reviewWithClaude` additionally rejects a maximum score with comments, or a lower score with none.

In `src/ship/cli.ts`, `writeReviewRound` re-reads state under `withFileLock` and carries prior rounds/ship fields only when the prior origin seal verifies, or when the prior is seal-absent and the anchor key is provably absent (`null`, not corrupt/`undefined`); `reviewWithClaude`'s result is recorded through it with `replaces` matching on `at`/`headSha`/`status`. `countFailedRounds` counts only `completed` rounds failing `reviewPasses`. `stepReview` reuses a prior completed round only for the same head, otherwise requires local `HEAD` to equal the PR head. Reviewer `"none"` fabricates no round; it records a `ReviewWaiver` and a phase audit under `review-waiver:<​sha>`. Failed/timed-out reviews do not count toward `maxRounds` but are retried up to `reviewRetries` per head. `mergeOnce` merges only when the latest review passes for the exact current head, re-reading current PR threads for `source: "pr"` rounds; `confirmPhaseMerge` blocks when the phase record is quarantined, unreadable, or confirmed for a different head. State-write failures surface as explicit errors rather than success.

## Connections

`src/ship/claude-review.ts` depends on `redactSecrets` from `../redact.ts`, finding normalisers from `src/ship/findings.ts`, `SAFE_DIFF_FLAGS` from `src/ship/git-safe-diff.ts`, `defaultRun` from `src/ship/run.ts`, and `GREPTILE_MAX_SCORE`, `ReviewResult`, `Run`, `ShipConfig` from `src/ship/types.ts`; it shells out via the injected `Run` to `gh`, `git`, `env`, and `claude -p` with `--tools ""`, `--setting-sources ""`, and `ANTHROPIC_API_KEY` unset.

`src/ship/cli.ts` depends on the other `src/ship` reviewers (`app-review.ts`, `muse-review.ts`, `review-hierarchy.ts`, `coderabbit-review.ts`, `greptile.ts`), `merge.ts` (`mergeGate`, `reviewPasses`, `isReviewWaiver`), `github.ts`, `state.ts`, `signals.ts`, `pr-body.ts`, and `assess.ts`, plus `../claude/atomic.ts`, `../claude/state.ts`, `../claude/origin-seal.ts`, `../config.ts`, `../decisions/gate.ts`, `../host/engine.ts`, `../host/omp-phase.ts`, `../mcp/client.ts`, `../workflow/phase-loop.ts`, and `../workflow/phase-loop-store.ts`.

## Review notes

When changing `src/ship/claude-review.ts`, check that nonce generation, fence escaping, and the size/empty-diff guards stay before the model call, that `parseReview` still fails closed on malformed entries rather than dropping them, and that the score/comments consistency check is preserved. When changing `src/ship/cli.ts`, check the seal-carry conditions in `writeReviewRound`, reuse-versus-fresh round selection and head equality in `stepReview`, that failed rounds stay out of `countFailedRounds`, that `mergeOnce` re-checks threads and exact head before merging, and that every state write is checked before any PR comment is posted.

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
