<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"074592642539a67567bf21e6402b15a402bab03313286f8be4bdd8f44d72a8f7","sourceSha":"ebfca923a414f9911faf6ab109e50e43282eb2a2","sources":["src/ship/trex/runner-host.ts","src/ship/trex/runner-provenance.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides a pinned-commit git worktree sandbox host with tamper-evident execution, plus a GitHub API-backed provenance gate for activating the runner.

## Interface

For `src/ship/trex/runner-host.ts` (part 3 of 3 only), the visible interface is the returned host object: `limits`, `acquire(workdir, acquireOptions)`, `heartbeat(handle, options)`, `yield(handle)`, `run(handle, cmd, runOptions)`, `kill(handle)`, `killAll()`, `liveHandles(now)`, and `whenIdle()`. `acquire`, `heartbeat`, and internal record handling strip internal fields (`killed`, `leaseMs`, `source`, `pinnedSha`, `configFingerprint`, `inFlight`, `pendingRuns`, and others) before returning a public handle. An internal helper, `stageRecord(entry)`, formats the expected `git ls-files --stage` line.

`src/ship/trex/runner-provenance.ts` exports `RunnerProvenanceOk`, `RunnerProvenanceVerdict`, `VerifyRunnerProvenance`, `RunnerProvenanceSeams`, `parseGitHubRemoteUrl(url)`, `createRunnerProvenanceVerifier(seams)`, and `defaultVerifyRunnerProvenance`. A successful verdict carries `recheckTree()`, which re-runs only the driver-tree checks.

## Contracts

In `src/ship/trex/runner-host.ts`, `acquire` validates a non-empty workdir, rejects when no slot is free or pending removal, resolves the repository top-level and `HEAD^{commit}`, and enforces a pinned SHA: in anchored mode it must equal `expectedHeadSha`; otherwise a moved HEAD against an existing pin throws `SandboxError` with code `transport`. It materialises a worktree under a random `mkdtemp` parent, verifies pristine state before yielding the handle, and cleans partial state on failure. `verifyPristine` requires the `.git` file to point into the expected common `worktrees` directory, `HEAD` and `rev-parse HEAD^{commit}` to equal the pinned SHA, index stage records and `ls-files -v` flags (`H` only) to match the pinned tree exactly, exact modes (directories `0755`, files `0644`/`0755` by entry mode, symlinks `0777`), matching ownership when `process.getuid` exists, contained symlink targets, empty gitlink directories, and unchanged config and common-input snapshots. It repeats these checks in multiple passes; any mismatch or exception returns `false`. With `trackedOnly=true`, the walk skips untracked paths that are neither pinned entries nor implied directories, while tracked content is still fully verified. `run` rejects empty commands, non-positive or non-finite `timeoutMs`, and invalid `maxBytes`; it re-verifies before spawn, polls fingerprints and index digests during execution, aborts on detected tampering, and burns the handle (deleting it and scheduling removal) rather than returning a result when tampering is found. `liveValid` throws `unknown-handle` for slot/token mismatch or killed records and `expired` past `expiresAt`, triggering release. `whenIdle` drains pending removals and throws a `transport` error aggregating recorded removal failures.

In `src/ship/trex/runner-provenance.ts`, the verifier returns `{ ok: false, reason }` for malformed `REPO`, `PR_NUMBER`, or missing `GH_TOKEN`; an unreadable or non-GitHub `origin` remote; a driver repository whose owner differs case-insensitively from the reviewed repository's owner; unresolvable default branch, head, or tree via the API; any driver-tree problem; or a PR whose `head.repo.full_name` or `base.repo.full_name` differs from `REPO`. `parseGitHubRemoteUrl` accepts only `[link removed]`, `[link removed]`, and `git@​github.com:` forms, rejecting `.`/`..` components. Tree checks require a worktree whose `HEAD` and `HEAD^{tree}` match the API values, empty `git status --porcelain`, all `ls-files -v` lines starting `H `, no replace refs, no non-empty `info/attributes` or `info/grafts`, and no local config keys for filter drivers, includes, `core.attributesfile`, `core.excludesfile`, URL rewrites, or diff/merge drivers.

## Connections

`src/ship/trex/runner-host.ts` depends on Node filesystem and crypto-hash APIs and on internal helpers visible only as call sites in this fragment, including `hostGit`, `hostGitRecords`, `listTree`, `treeAttrs`, `fetchBlobToFile`, `streamConvertedBlob`, `hashFile`, `configSnapshot`, `commonInputsSnapshot`, `driverSnapshot`, `pinnedGitEnv`, `trustedRunEnv`, `makeTrustedHome`/`disposeTrustedHome`, fingerprint helpers, and a `spawn` seam producing `ChildResult`. It shares process-level state through maps such as `pinnedHeads`, `pinnedSourceLeaves`, `sharedPinnedCommonInputs`, `commandPins`, and `sharedBrickedSources`.

`src/ship/trex/runner-provenance.ts` uses `spawnSync` for git, filesystem reads for attributes/grafts, `fetch` against `[link removed]`, and `isRecord` from `src/shared.ts`. Its git environment strips inherited `GIT_*` location/config variables, pins system/global config to the null device, sets `GIT_NO_REPLACE_OBJECTS=1`, and forces `core.fsmonitor=false` and `core.hooksPath` to the null device.

## Review notes

Check any change to mode or ownership comparisons in `src/ship/trex/runner-host.ts`, since loosening exact `0755`/`0644`/`0755`/`0777` checks or the UID test weakens every pristine and tamper verdict. Confirm `trackedOnly` remains reachable only for the post-run judgement and for handles with `completedJudgedRun` set, never for acquire or a first run. Verify that new fingerprint sets still cover config includes, source leaves, loose objects, gitlinks, ancestors, and the trusted HOME, and that poll-slice scaling does not skip the final full checks. In cleanup, confirm excess config stripping stays multiset-based per `(key, value)` pair and still fails closed on unscanned or symlinked-include entries. In `src/ship/trex/runner-provenance.ts`, check that remote parsing, the same-owner comparison, and the exact `full_name` equality against `REPO` are not relaxed, and that git calls continue to go through the sanitised environment with raw `git config --get` rather than `git remote get-url`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
- `src/ship/trex/runner-provenance.ts`
