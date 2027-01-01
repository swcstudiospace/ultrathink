<!-- openwiki:v1 {"module":"src/ship (3/12)","sourcesHash":"edf1802d8bfe1f28774d65a985c8dd08bbc725a2e9588f7eccb36c90d0a76591","sourceSha":"cf1de382ae17b3efdff6ec9850ba6787084ec681","sources":["src/ship/cli.ts"]} -->
# src/ship (3/12)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/cli.ts` implements the ship workflow steps that assess work, open and review a pull request, gate and perform a merge, and maintain related session and phase records.

## Interface

- `ShipDeps` is the dependency bundle for the steps: `config`, `run`, `now`, `github`, `review`, `assess`, `signals`, `diff`, `engine`, `greptile`, and `sleep` are required, while `museReview`, `hierarchyReview`, `decisions`, and `phaseLoopStore` are optional. It also carries `phaseLoopDir`.
- `prPreflight({ config, github, pr, now })` is exported and returns `PrPreflight`, composed of `PreflightCredential` and `PreflightThreads`. `stepPr` calls it immediately before creating a PR.
- Non-exported step functions in this part include `stepAssess`, `stepPr`, `stepReview`, `stepMerge`, `stepRun`, `stepResolve`, `stepRepairRuntime`, and `stepVerifyPhase`. Their command-line dispatcher is not shown in this part.

## Contracts

- A missing or unparseable session record makes `stepAssess` return `ok: false`; failed ship-state writes return `ok: false` with `STATE_WRITE_ERROR`, including after a successful GitHub merge, where `MERGED_STATE_WRITE_ERROR` distinguishes the case.
- `writeReviewRound` runs under `withFileLock` with `HOOK_LOCK`. It carries prior ship fields only when the prior record verifies via `verifyOriginSealWithKey`, or when the record has no `originSeal` and the anchor key is `null`. It reseals only a verified prior; otherwise it drops `originSeal` before `writeFileAtomic`.
- `sessionOriginRepos` returns `effectiveOrigins(record)` only when `verifyOriginSeal` succeeds for the file stem; otherwise it returns `[]`. `originMismatch` compares case-insensitively and returns `true` when the target repo is absent.
- `authenticatedGhUser` returns `undefined` when no login is available, the login when it matches the shown pattern, and `null` for a present non-matching value. `authorOk` returns `false` when the status author is missing or the authenticated user is `undefined` or `null`.
- `stepPr` requires a done assessment, a current non-base branch matching the assessed branch, no dirty tracked files, a resolvable base, and a successful push. Strict preflight refusal occurs only when `ctx.strictPreflight` is set and `prPreflight` reports `ok: false`.
- In `stepReview`, a completed prior round for the same head is reused; otherwise local `HEAD` must equal the PR head. Reviewer `none` records a `ReviewWaiver` and a `review-waiver:<​sha>` audit instead of a round. Pending reviews become `timeout` after `reviewTimeoutMs`; blocked and unverified results write phase state but record no new completed round.
- `mergeOnce` requires the latest stored review or waiver to match the current head, re-reads threads for `source: "pr"` reviews, and calls the phase confirmation callback before `github.merge`. Local reviewers also require `approved`. `stepMerge` polls transient outcomes, tracks waiting time per head, and blocks after `mergeTimeoutMs`.
- `confirmPhaseMerge` returns a blocked, transient, or needs-agent result before merging when the phase record is quarantined, lacks the required `review:<​sha>`, `review-waiver:<​sha>`, or override confirmation, has open human items after confirmation, or was confirmed for a different record id.
- `stepVerifyPhase` loads through `restorePhaseLoop` and reports checks for record presence, transition sequence contiguity, transition-stat consistency, and optionally log rebuild failure. The shown code performs no ship-state write in this function.

## Connections

- Claude/session support: `../claude/atomic.ts`, `../claude/complete.ts`, `../claude/state.ts`, and `../claude/origin-seal.ts`.
- Configuration and decisions: `../config.ts`, `../decisions/gate.ts`, `../host/engine.ts`, and `../host/omp-phase.ts`.
- External services and credentials: `../mcp/client.ts`, `../mcp/store.ts`, and `./github.ts`.
- Phase-loop persistence: `../workflow/phase-loop-store.ts` and `../workflow/phase-loop.ts`.
- Ship-domain modules: `./assess.ts`, `./app-review.ts`, `./claude-review.ts`, `./muse-review.ts`, `./review-hierarchy.ts`, `./muse-check.ts`, `./muse-fix-loop.ts`, `./coderabbit-review.ts`, `./greptile.ts`, `./merge.ts`, `./pr-body.ts`, `./run.ts`, `./signals.ts`, `./state.ts`, and `./types.ts`.
- Platform APIs: `node:crypto`, `node:fs`, and `node:path`.

## Review notes

- Check any change to seal handling in `writeReviewRound` and `sessionOriginRepos` against verified, seal-absent with a `null` key, corrupt-key, and tampered-record cases.
- Check that waiver, review, and override paths keep the distinct ids `review-waiver:<​sha>`, `review:<​sha>`, and `override:<​sha>`, and that state is written before PR stop comments.
- Check head-sha equality across assessment, review reuse, phase confirmation, thread refresh, and `github.merge`.
- Check merge polling so changes to waiting state, `NO_CHECKS_MIN_MS`, timeout accounting, or error classification do not merge or block on a stale head.
- The sessions-anchor section is truncated in this part at `sessionsDirResetProven`; verify its complete predicate and callers in the full file before changing anchor reset, key, sidecar, or pin behaviour.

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

- `src/ship/cli.ts`
