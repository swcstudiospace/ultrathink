<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"1af66abf2d81bde2199dd8b5401f3ce7657191729db6ceda8a0c9e7dc7673fed","sourceSha":"19d61698d014b39e33bdbfb082a87d9ecf1f2dde","sources":["src/ship/trex/runner-host.ts","src/ship/trex/runner-provenance.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides pinned, isolated git worktrees for executing reviewed code and verifies that the executing runner driver itself comes from a trusted checkout.

## Interface

In the provided fragment of `src/ship/trex/runner-host.ts` (part 3 of 3 only), a factory returns an object exposing `limits`, `acquire`, `heartbeat`, `yield`, `run`, `kill`, `killAll`, `liveHandles`, and `whenIdle`. `acquire` and `heartbeat` return a public handle with internal fields (`killed`, `leaseMs`, `source`, `pinnedSha`, `configFingerprint`, `infoAttrsBaseline`, `workdirParent`, `plantsAtAcquire`, `inFlight`, `pendingRuns`, `removalScheduled`, `expiryRearm`) stripped. `run` returns `{exitCode, stdout, stderr, timedOut}`. No external callers of this object are shown in the fragment.

`src/ship/trex/runner-provenance.ts` exports `parseGitHubRemoteUrl`, `createRunnerProvenanceVerifier`, `defaultVerifyRunnerProvenance`, and the types `RunnerProvenanceOk`, `RunnerProvenanceVerdict`, `VerifyRunnerProvenance`, and `RunnerProvenanceSeams`. A successful verdict carries `recheckTree`, which re-runs only the driver-tree checks.

## Contracts

`acquire` in `src/ship/trex/runner-host.ts` rejects an empty workdir (`bad-limits`), exhausted slots (`no-slots`, carrying the earliest expiry offset), a non-repository, an unresolvable or moved HEAD, changed driver configuration during materialisation, and a non-pristine fresh worktree (`transport`, or `filter` for `FilterAttrError`). HEAD is pinned per source on first acquire; later acquires resolving elsewhere fail unless the caller-supplied `expectedHeadSha` matches, in which case the shared pin is re-baselined. Source leaves are pinned at acquire, never first-pinned inside `verifyPristine`; in anchored mode every leaf must already match its anchored blob or link target.

Materialisation creates files with `O_EXCL` at `0600` and then widens to `0644`/`0755` by entry mode, pins directories to `0755`, requires parent and leaf realpaths to stay under the worktree root, rejects missing blobs and symlink targets that do not resolve contained, and removes the admin and scratch directories on failure.

`verifyPristine` returns `false` on any mismatch across repeated passes: the `.git` file, `gitdir`/`commondir`/HEAD back-pointers, index stage-0 entries matching the pinned tree, all `ls-files -v` flags equal to plain `H`, exact leaf/directory counts, exact modes (`0755` directories, `0644`/`0755` files, `0777` symlinks) plus driver-uid ownership, converted-blob hashes (SHA-1 or SHA-256 chosen by OID length), symlink targets, source-checkout leaves and links, config and common-input fingerprints, planted ancestors, and final leaf stamps (`dev:ino:mode:size:mtimeNs:ctimeNs`).

`run` validates the command, timeout, and `maxBytes`, then re-verifies pristine state, config fingerprint, command-file fingerprints and pins, and tamper fingerprints before spawn, polls index stamps/digests, fingerprints, config, and ancestors during execution, and re-judges all of them afterwards. Any tamper evidence — including on aborted or timed-out runs — deletes the handle, schedules removal with abort, and throws `transport` instead of returning a result. An untampered killed run returns `exitCode: null`. Removal is idempotent per record via `removalScheduled`, defers until `pendingRuns` settle, and records failures for `whenIdle` to throw once and clear.

`cleanPlantedConfig` strips only the multiset excess of dangerous config entries over the acquire baseline, across common, per-worktree, and included config files, restores or removes `info/attributes` per its baseline, and throws `transport` when excess remains, a file holding excess is unscanned, or stripped entries sat behind a symlinked include.

`createRunnerProvenanceVerifier` in `src/ship/trex/runner-provenance.ts` fails closed with `{ok: false, reason}` for missing or malformed `REPO`, `PR_NUMBER`, or `GH_TOKEN`; a driver `origin` that is not an `[link removed]`, `[link removed]`, or `git@​github.com:` remote (`.`/`..` components rejected); a driver owner differing case-insensitively from the reviewed repository's owner; or any API lookup failure. It requires the API-resolved default-branch head and tree to equal the local `HEAD` and `HEAD^{tree}`, an empty `git status --porcelain`, all `ls-files -v` entries tagged `H`, no replace refs, no grafts, an empty `info/attributes`, and no local config defining filter/include/attributes/excludes/URL-rewrite/diff/merge executable keys. It fires only when the API shows the PR's head and base repositories both equal `REPO`.

## Connections

`src/ship/trex/runner-host.ts` depends on Node filesystem and hashing APIs, host git plumbing through `hostGit`/`hostGitRecords`, blob fetching and conversion helpers, a `spawn` seam returning a `ChildResult`, and trusted-home and environment builders; several of these are defined outside the provided fragment. `src/ship/trex/runner-provenance.ts` depends on `node:child_process` (`spawnSync` for git), the global `fetch` against `[link removed]`, and `isRecord` from `src/shared.ts`.

## Review notes

Check mode and ownership constants, realpath containment before and after blob streaming, and that no check re-baselines from state captured after a possible plant. Check that `verifyPristine` keeps all passes and the final stamp recheck, that `run` burns the handle on every tamper path including throwing checks, that slot release waits for tracked removals, and that config cleanup consumes the excess multiset without deleting baseline lines. For `src/ship/trex/runner-provenance.ts`, check remote-URL patterns, raw `git config --get` (not `remote get-url`) for the origin, the owner comparison, and that environment values are used only as lookup coordinates, never as trusted facts.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
- `src/ship/trex/runner-provenance.ts`
