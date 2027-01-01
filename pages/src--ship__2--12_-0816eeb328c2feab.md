<!-- openwiki:v1 {"module":"src/ship (2/12)","sourcesHash":"3f7ba22fc168d123a67a7603f1673bc7ec93e9a9ab0872c778956273107f5990","sourceSha":"cf1de382ae17b3efdff6ec9850ba6787084ec681","sources":["src/ship/ci-suites.ts","src/ship/ci-uplift.ts","src/ship/claude-review.ts"]} -->
# src/ship (2/12)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` wires the shadow CI suites, CI uplift prefix, and headless Claude review that run alongside the incumbent PR review.

## Interface

`src/ship/ci-suites.ts` exports `createCiSuitesSession(options)`, which returns a `CiSuitesSession` with `enforcement`, `prefixFor`, `uplift`, `substrate`, `runRound`, `verdictInfo`, and `close`. It also exports the types `CiSuitesVerdictInfo`, `CiSuitesSeams`, `CiSuitesSessionOptions`, and `CiSuitesRoundInput`; `CiSuitesSeams` supplies test doubles for the completer, panel adapters, sandbox/Realm hosts, KB builder, diff fetch, certificate build, artefact write, substrate session, uplift prefix, and `trexLoop`. Internally, `createCiSuitesSession` calls `decideEnforcement` once, optionally builds a certificate, registers a substrate session, and its `runRound` calls `runShadow`, `loadRepoRunPlan`/`runRepro`, and the optional `trexLoop` seam per round.

`src/ship/ci-uplift.ts` exports `ULTRATHINK_CI_UPLIFT_ENV`, `GSD_POTETO_COMMAND`, `isCiUpliftEnabled(env)`, `buildCiUpliftPrefix(input)`, and `ciSwarmCommandAvailable(env, fsSeam?)`, plus the types `CiUpliftPrefixInput`, `CiSwarmFsSeam`, and `CiSwarmAvailability`. `createCiSuitesSession.prefixFor` calls `buildCiUpliftPrefix` unless a seam overrides it.

`src/ship/claude-review.ts` exports `CLAUDE_REVIEW_MODEL`, `CLAUDE_REVIEW_TIMEOUT_MS` (600,000), `MAX_DIFF_BYTES` (2 MiB), `claudeReviewPrompt(nonce)`, `parseReview(stdout)`, `baseBranch(stdout)`, `fenceDiff(diff, nonce)`, `reviewWithClaude(input)`, and `usesClaudeReviewer(config)`, plus the types `ParsedComment` and `ParsedReview`. `reviewWithClaude` is the only function there that runs external commands.

## Contracts

In `src/ship/ci-suites.ts`, `runRound` returns per-suite `ran`/`skipped`/`failed` records rather than propagating most errors: a panel secret under 16 chars, missing diff, invalid brief, disengaged panel, missing TREX plan, disabled TREX toggle, empty rehearsal, missing host, or `static-only` ladder each yield a `skipped` record, and caught exceptions yield `failed` or `skipped` records with a redacted, 200-char detail. Three paths instead return `blocked: true` with panel and TREX marked `skipped`: an abandoned `trexLoop` still live at round entry, any quarantine/`blockedThisRound` state after the loop runs, and a non-empty `trexProvenanceViolation` from the post-run check. Artefact writes go through `redactArtefact`, which deep-redacts strings and keys, checks joined, boundary-crossing, overlap-merged, fragment-tiled, reversed, rotated, transformed, and decoded forms against the secret set under a shared 10-second deadline, and substitutes a shape-preserving withheld marker on any suspected leak, key collision, or budget excess. Module-level `abandonedTrexLoopsByCwd` and `unrestoredTrexCwds` plus the on-disk quarantine marker carry trexLoop quarantine across sessions for the same `cwd`; a stored artefact counts as unrestored only when its `hasUnrestoredPaths` field is exactly `true`.

In `src/ship/ci-uplift.ts`, `isCiUpliftEnabled` accepts only `1`, `true`, or `on` after trim and lower-casing. `buildCiUpliftPrefix` XML-escapes and control-collapses every interpolated value, renders the PR number only for a positive safe integer, caps the goal at 500 chars and each file label at 300 chars with surrogate-safe truncation that also backs off partial HTML entities, dedupes files on their rendered label, and lists at most 50 files plus a remainder count.

In `src/ship/claude-review.ts`, `parseReview` strips one optional code fence, requires a JSON object with an integer score in range and a `comments` array, drops blank string comments, and fails the whole parse on any other unusable comment entry; malformed `resolved` entries are dropped individually. `reviewWithClaude` fails with `status: "failed"` and `score: null` on any non-zero `gh`/`git`/`claude` exit, an unusable or `-`-prefixed base branch, an empty diff, a diff over `MAX_DIFF_BYTES`, an unparseable reply, a max score with comments, or a below-max score with none.

## Connections

`src/ship/ci-suites.ts` imports from `src/muse/complete.ts`, `src/redact.ts`, `src/review/calibration.ts`, `src/review/kb-context.ts`, `src/review/muse-ember.ts`, and `src/review/routing.ts`, plus sibling modules for calibration certificates, enforcement, panel adapters/brief/shadow/threshold, stage toggles, TREX ladder/plans/repo-plans/reproduce/loop, git diff flags, and the default process runner. It reads `MUSE_PANEL_SECRET`, `MUSE_CALIBRATION_CERTIFICATE`, `MUSE_CALIBRATION_LEDGER`, `MUSE_PILOT_EVIDENCE`, `MUSE_CALIBRATION_BUILD`, `MUSE_KB_FEED`, `SUBSTRATE_URL`, `SUBSTRATE_TOKEN`, and `MUSE_OAUTH_TOKEN` from the supplied `env`, and writes under `.muse-review-artifacts/` in `cwd`.

`src/ship/ci-uplift.ts` depends only on `node:fs` and `node:path`; swarm detection probes four fixed directories under `env.HOME`.

`src/ship/claude-review.ts` depends on `node:crypto` for the fence nonce, `src/redact.ts`, and sibling `findings.ts`, `git-safe-diff.ts`, `run.ts`, and `types.ts`. It shells out to `gh pr view`, `git fetch`, `git diff`, and `claude -p` with `--tools ""` and `--setting-sources ""`.

## Review notes

Check any change to `redactArtefact` in `src/ship/ci-suites.ts` against the fail-closed paths: deadline expiry, key collision, and encoded/fragmented leak detection must withhold the artefact, not publish the first-pass value. Check trexLoop changes for the quarantine lifecycle — abort-time marker write, 30-second grace and entry waits, clean-settlement clearing only on explicit `hasUnrestoredPaths === false`, and artefact writes skipped when blocked or when the target path is a symlink. Verify panel changes preserve the seam precedence: injected `panelAdapters` win over `panelLenses` routing and suppress KB feeding. In `src/ship/ci-uplift.ts`, test escaping, caps, and dedupe with hostile file names and goals, since the rendered labels are grep-visible text. In `src/ship/claude-review.ts`, test `parseReview` edge cases (blank strings versus other malformed entries, score/comment mismatch) and confirm `baseBranch` still rejects option-like branch names before they reach `git`.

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

- `src/ship/ci-suites.ts`
- `src/ship/ci-uplift.ts`
- `src/ship/claude-review.ts`
