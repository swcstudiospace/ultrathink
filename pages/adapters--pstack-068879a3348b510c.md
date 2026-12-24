<!-- openwiki:v1 {"module":"adapters/pstack","sourcesHash":"5e014ecd207844b0990226ff81caf6ac1071d2a519b0eb78d684446abd47ee52","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/render.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts","adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts","adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh","adapters/pstack/skills/show-me-your-work/scripts/log.sh"]} -->
# adapters/pstack

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides `poteto-mode` tooling: a dependency bootstrap, a `watch-pr` poller for single, stacked, and queued pull requests, and shell helpers for worktree auditing and decision logging.

## Interface

- `adapters/pstack/skills/poteto-mode/scripts/bootstrap.ts` exports `ensureDependenciesInstalled()`, which no caller in the given source invokes.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/cli.ts` exports `CliOptions`, `CliRuntime`, `parseArgs(argv, io)`, and `main(argv, runtime?)`. `main` selects a renderer, resolves context, then calls `runQueued` or `runSimple` from `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts` and returns the verdict exit code.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/github.ts` exports the three GraphQL query constants, `WatcherQueryError`, `ChecksUnavailable`, `parseFastCheck`, `mapRollupNode`, `parseReviewThreadPage`, `buildReviewThreads`, `parsePullRequest`, `GhGitHubReader`, `resolveChecks`, `resolveReviewThreads`, `resolveContext`, `orderStack`, and `discoverStack`.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/policy.ts` exports `assessGitHubMerge`, `readSnapshot`, `classifyPr`, `selectTierMajorStackDecision`, `queryBackoffSeconds`, `verdictFactory`, `statusQueryVerdict`, queue state helpers (`createQueueState`, `planQueue`, `applyQueueSnapshot`, `evaluateQueue`), `runSimple`, and `runQueued`, plus `WatchClock` and `RunDependencies` types.
- `adapters/pstack/skills/poteto-mode/scripts/watch-pr/render.ts` exports `renderJson`, `renderPretty`, and `renderStatusTable`; `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.ts` exports the branded `PrNumber`, `NonEmpty`, `parsePrNumber`, `nonEmpty`, and all verdict, snapshot, blocker, and `GitHubReader` types. `adapters/pstack/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts` exports `passingCheck`, `pendingCheck`, `failedCheck`, and `fakeReader`.
- `adapters/pstack/skills/poteto-mode/scripts/worktree-audit.sh` takes `[-b|--base <​ref>] [repo-path]`; `adapters/pstack/skills/show-me-your-work/scripts/log.sh` takes `<​logfile> <​phase> <​decision> <​why> <​evidence> <​result>`.

## Contracts

- `bootstrap.ts` hashes `package.json` and `bun.lock` (SHA-256, NUL-separated). It returns early only if `commander/package.json` and the stored install key both exist and match; otherwise it runs `bun install --frozen-lockfile`, throws on non-zero exit or missing `commander`, writes the key, re-executes `process.argv`, and exits with the child code (or 1).
- `cli.ts` rejects non-positive, non-integer, duplicate, and miscombined options via `InvalidArgumentError`/`program.error`; `--stack-prs` requires `--queued-stack` and `--stack` conflicts with `--queued-stack`. `CommanderError` maps to 0 or 64 in `main`.
- `types.ts` encodes invariants in types, exercised by `adapters/pstack/skills/poteto-mode/scripts/watch-pr/types.compile.ts` with `@​ts-expect-error` assertions: `CiClean` requires `GitHubMergeAllowed`, `ReadyPr` requires full proof, and `BLOCKED` plus a failing rollup is a refusal, not an allowance. Exit codes are fixed per verdict kind: 0 ready/status/complete, 2 conflicts, 3 threads, 4 failing checks, 5 timeout, 6 merge gate, 7 status query.
- `policy.ts` checks blockers in tier order (conflicts, threads, CI, gate) before waiting or ready, throws on unclassifiable snapshots, retries only retryable `WatcherQueryError`s up to `maxQueryErrors` with `queryBackoffSeconds` capped at 300, and treats timeout 0 as no deadline. Queued mode sweeps the whole stack on `sweepInterval`, polls only the frontier between sweeps, and throws if a snapshot mismatches the sweep head.
- `github.ts` fails closed: malformed JSON, missing keys, wrong enum values, and non-zero command exits become `WatcherQueryError` with a `retryable` flag; only `invalid-context-url` is non-retryable. Pagination continues only while `hasNextPage` and a non-null cursor both hold.
- `worktree-audit.sh` exits 2 on bad options, 1 outside a repo or with no base ref, and only writes a temp file it later removes. `log.sh` exits 1 unless given exactly six arguments, creates the log directory, appends a header only to an empty/missing file, strips tabs/newlines/CR from cells, and prefixes cells starting with `=`, `+`, `-`, or `@​` with `'`.

## Connections

- `bootstrap.ts` depends on `node:crypto`, `node:fs`, `node:path`, and the Bun runtime (`Bun.spawnSync`, `process.execPath`).
- `cli.ts` depends on `commander` and `node:timers/promises`; `github.ts` shells out via `node:child_process` to `gh` (`pr view`, `pr list`, `pr checks`, `api graphql`) and `git remote get-url origin`. `policy.ts` depends only on `github.ts` and `types.ts`; `render.ts` depends only on `types.ts`.
- `worktree-audit.sh` depends on `git`, `jq`, `rg`, `du`, `stat`, and optionally the `origin` CLI before falling back to `gh`; it also reads transcripts under `$HOME/.cursor/projects/<​slug>/agent-transcripts`. `log.sh` depends only on core shell utilities and `date`.

## Review notes

- Check exit-code and blocker-kind mappings together across `types.ts`, `policy.ts` (`blockerVerdict`), `render.ts`, and `types.compile.ts`; a new blocker or verdict kind must update every exhaustive switch.
- Check tier ordering and frontier attribution in `classifyPr`, `selectTierMajorStackDecision`, and `evaluateQueue`, especially draft handling (`allowDraft` suppresses the gate blocker only while CI is pending) and the queued-mode sweep/frontier alternation in `planQueue`.
- Check parsing edges in `github.ts`: fork heads excluded from `byHead` in `orderStack`, empty-string review decision normalized only in `reviewDecision`, `Code Review Gate` reclassification in `gateOr`, and fast-path fallback from `gh pr checks` to the GraphQL rollup in `resolveChecks`.
- Check `bootstrap.ts` restart behaviour (cwd, env, inherited stdio) so a change cannot loop reinstalls, and check `log.sh` sanitization and `worktree-audit.sh` bucket precedence (wip, open PR, recent chat, merged/PR, review) against any new field.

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
