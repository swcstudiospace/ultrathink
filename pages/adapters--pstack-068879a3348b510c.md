<!-- openwiki:v1 {"module":"adapters/pstack","sourcesHash":"9a584745c2de6a090fecf7922c92fae8243a9c91c98de3731aa82cfe11f809ef","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/render.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts","adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh","adapters/pstack/skills/show-me-your-work/scripts/log.sh"]} -->
# adapters/pstack

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the `adapters/pstack` poteto-mode scripts for watching GitHub pull-request stacks until they are ready, blocked, or merged, plus standalone worktree-audit and decision-log shell helpers.

## Interface

- `adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts` exports `ensureDependenciesInstalled()`, which no caller in the given source invokes.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts` exports `CliOptions`, `CliRuntime`, `parseArgs(argv, io)`, and `main(argv, runtime?)`. `main` calls `parseArgs`, `resolveContext`, `discoverStack`, `runSimple`/`runQueued`, and the renderers.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts` exports the GraphQL query constants, `WatcherQueryError`, `ChecksUnavailable`, `GhGitHubReader`, parsers `parseFastCheck`, `mapRollupNode`, `parseReviewThreadPage`, `buildReviewThreads`, `parsePullRequest`, and resolvers `resolveChecks`, `resolveReviewThreads`, `resolveContext`, `orderStack`, `discoverStack`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts` exports `assessGitHubMerge`, `readSnapshot`, `classifyPr`, `selectTierMajorStackDecision`, `queryBackoffSeconds`, `verdictFactory`, `statusQueryVerdict`, `runSimple`, `runQueued`, and the queue functions `createQueueState`, `planQueue`, `applyQueueSnapshot`, `evaluateQueue` with their types.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/render.ts` exports `renderJson`, `renderStatusTable`, and `renderPretty`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts` exports the shared model: branded `PrNumber` with `parsePrNumber`, `NonEmpty` with `nonEmpty`, `PrContext`, `PullRequestFacts`, `Check`, `CiState`, `PrSnapshot`, `ReadyPr`, `MergeBlocker`, `QueryFailure`, all verdict types, `GitHubReader`, and `PollingOptions`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts` exports `passingCheck`, `pendingCheck`, `failedCheck`, and `fakeReader(options)`, an in-memory `GitHubReader` that records method names in `calls`; no caller is shown in the given source.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts` exports nothing; it exercises `types.ts` with `satisfies` values and `@​ts-expect-error` assertions.
- `adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh` and `adapters/pstack/skills/show-me-your-work/scripts/log.sh` are executable entry points with no exported names.

## Contracts

- `parsePrNumber` in `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts` accepts only positive integers and throws otherwise; `nonEmpty` returns `null` for empty arrays. `CliOptions` validation in `adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts` rejects non-positive numbers, duplicate stack PRs, and `--stack-prs` without `--queued-stack`; `--stack` conflicts with `--queued-stack`.
- In `adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts`, malformed JSON, non-zero command exits, and missing or invalid fields throw `WatcherQueryError` with `retryable: true`; an unparseable PR URL throws with `retryable: false`. `ChecksUnavailable` is a `WatcherQueryError` subclass. `parsePullRequest`, `parseReviewThreadPage`, and `mapRollupNode` validate field types and enum membership before constructing values.
- `resolveChecks` returns the `gh pr checks` result when non-empty, otherwise pages the GraphQL rollup, and throws `ChecksUnavailable` when both are empty. `resolveReviewThreads` follows `endCursor` pagination to completion.
- `readSnapshot` in `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts` returns `merged` when state is `MERGED` or `mergedAt` is non-null, `closed` when state is `CLOSED`, otherwise `open` with threads and a classified `CiState`. `assessGitHubMerge` returns `refused` only for `BLOCKED` with head rollup `ERROR` or `FAILURE`.
- `classifyPr` checks blockers in the order merge-conflicts, review-threads, failing-checks, merge-gate, then waiting, then ready/merged, and throws if no decision applies. `selectTierMajorStackDecision` applies each blocker tier across all rows before gate blockers, waiting, and clear. A `ReadyPr` requires `ci-clean`, zero threads, no conflict, no gate reason, and a review decision other than `CHANGES_REQUESTED`.
- Terminal exit codes are fixed by verdict type in `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts` and `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts`: `READY`/`STATUS`/`COMPLETE` are 0, merge-conflicts 2, review-threads 3, failing-checks 4, `TIMEOUT` 5, merge-gate 6, status-query 7. A `CommanderError` in `main` returns 64, or 0 when its exit code is 0. `pollUntilTerminal` retries retryable `WatcherQueryError`s with `queryBackoffSeconds` backoff, emits `RETRY`, and returns a status-query blocker at `maxQueryErrors` or a `TIMEOUT` past the deadline.
- Queue functions throw on a snapshot that does not match the sweep head, a completed sweep missing a snapshot, evaluation with no work in flight, and an empty queue completing. `evaluateQueue` suppresses repeated `WAITING` emissions when its wait key is unchanged.
- `ensureDependenciesInstalled` in `adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts` returns early only when the `commander` package exists and the stored install key equals the SHA-256 of `package.json`, a NUL byte, and `bun.lock`. Otherwise it runs `bun install --frozen-lockfile`, throws on non-zero exit or a still-missing `commander` package, writes the key, respawns the current process with `process.execArgv` and the original arguments, and exits with the child's code or 1.
- `adapters/pstack/skills/show-me-your-work/scripts/log.sh` requires exactly six arguments, creates the log directory when needed, appends a header row only when the file is missing or empty, and replaces tab, newline, and carriage-return characters in each cell with spaces while prefixing cells starting with `=`, `+`, `-`, or `@​` with a single quote.
- `adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh` exits 2 on unknown options or a missing `-b` argument, 1 when not in a git repo or no base ref resolves, and emits a tab-separated table sorted by size descending; its only removal is `rm -f` on its own temporary PR-list file.

## Connections

- `adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts` depends on `node:crypto`, `node:fs`, `node:path`, and the Bun runtime globals `Bun.spawnSync` and `import.meta.dir`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts` depends on `commander`, `node:timers/promises`, and its sibling modules `github.ts`, `policy.ts`, `render.ts`, and `types.ts`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts` depends on `node:child_process` `spawn` and shells out to `gh` (`pr view`, `pr list`, `pr checks`, `api graphql`) and `git remote get-url origin`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts` depends on `resolveChecks`, `resolveReviewThreads`, and `WatcherQueryError` from `github.ts`; `render.ts` depends only on `types.ts`.
- `adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh` depends on `git`, `jq`, `rg`, `du`, `stat`, `date`, and optionally the `origin` or `gh` CLI for PR state.

## Review notes

- Check any change to `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts` against `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts`: the `@​ts-expect-error` lines pin that a refused merge assessment is not a `GitHubMergeAllowed` or `CiClean`, that `READY` cannot carry exit code 4, and that `ReadyPr` requires proof.
- Check blocker precedence and tier ordering in `classifyPr` and `selectTierMajorStackDecision`, the draft-gate suppression while CI is pending in `gateBlocker`, and that `frontier`/`pending` in waiting decisions come from the same row.
- Check pagination termination in `resolveChecks`, `resolveReviewThreads`, and `checkRollupPage`, the exact-name match for the code-review gate in `gateOr`, cross-repository exclusion in `orderStack`, and URL strictness in `parseRemote`/`parsePrUrl`.
- Check that verdict `sequence` increments per factory, that `pollUntilTerminal` caps sleeps at the remaining timeout, and that queue sweep/frontier transitions in `planQueue`, `applyQueueSnapshot`, and `evaluateQueue` still throw on mismatched snapshots.
- Check that `ensureDependenciesInstalled` still keys the cache on both `package.json` and `bun.lock` and preserves `process.execArgv` across the restart, and that cell sanitisation in `adapters/pstack/skills/show-me-your-work/scripts/log.sh` covers every written column.

<!-- openwiki:generated -->

## Files

- `adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/render.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts`
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts`
- `adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh`
- `adapters/pstack/skills/show-me-your-work/scripts/log.sh`
