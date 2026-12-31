<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"423d02b8bee29ffec767d97ea4af3ea1d37bd83a6fa5dec10ffbffac1b352f33","sourceSha":"b143c7b36f60b295bd246f1f50b1b6300c04b2ee","sources":["src/ship/trex/runner-host.ts","src/ship/trex/runner-provenance.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex` materialises pinned Git worktrees for sandboxed command execution and verifies that the executing driver and pull request are trustworthy before that execution is allowed.

## Interface

In `src/ship/trex/runner-host.ts` (part 3), a factory returns an object exposing `limits`, `acquire(workdir, acquireOptions)`, `heartbeat(handle, heartbeatOptions)`, `yield(handle)`, `run(handle, cmd, runOptions)`, `kill(handle)`, `killAll()`, `liveHandles(now)`, and `whenIdle()`. No external caller of that object is shown in the given source. Internal helpers shown include `verifyPristine`, `materialiseWorktree` call sites, `cleanPlantedConfig`, `removeWorktree`, `scheduleRemoval`, `release`, `liveValid`, and `sweep`; the module-local `stageRecord(entry)` formats expected `git ls-files --stage` lines.

In `src/ship/trex/runner-provenance.ts`, exports are `RunnerProvenanceOk`, `RunnerProvenanceVerdict`, `VerifyRunnerProvenance`, `RunnerProvenanceSeams`, `createRunnerProvenanceVerifier(seams)`, and `defaultVerifyRunnerProvenance`. The last is created by calling the factory with no seams. A successful verifier returns `recheckTree`, a closure that re-runs its internal `treeProblem` check.

## Contracts

`src/ship/trex/runner-host.ts` (part 3) writes regular files with `O_EXCL` at mode `0600`, then widens them to `0644` or `0755` according to tree entry mode, pins directories to `0755`, and rejects missing blobs, unsafe parents, and symlink targets that do not resolve inside the worktree. Exact mode bits and same-uid ownership are checked for directories, files, and symlinks. `verifyPristine` returns `false` on mismatched HEAD, `.git` layout, index stage or flags, config or common-input fingerprints, planted ancestors, file bytes digested from freshly fetched blobs, source-checkout leaves, modes, link targets, or directory sets; exceptions also produce `false`. `acquire` throws `SandboxError` for empty workdirs, exhausted slots, moved or mismatched pinned HEAD, unreadable drivers or config, changed driver configuration, and non-pristine fresh worktrees. `run` throws `SandboxError` for malformed commands, timeout, or `maxBytes`, burns the handle on detected tampering, and returns `exitCode: null` when its abort signal fired. Removal throws when the worktree remains, config cleanup is incomplete, or source HEAD no longer matches the pinned SHA.

`src/ship/trex/runner-provenance.ts` returns `{ ok: false, reason }` for missing or malformed `REPO`, `PR_NUMBER`, or `GH_TOKEN`, for GitHub API failures, for a driver tree that is not a pristine worktree at the API-resolved default-branch head and tree, for masking index flags, replace refs, grafts, non-empty `info/attributes`, or listed dangerous local config keys, and when the API does not show a same-repo pull request.

## Connections

`src/ship/trex/runner-host.ts` (part 3) calls Node filesystem, hashing, and child-result facilities through identifiers such as `lstatSync`, `realpathSync`, `createHash`, `randomUUID`, and `spawn`, and calls same-module helpers including `hostGit`, `hostGitRecords`, `listTree`, `treeAttrs`, `fetchBlobToFile`, `streamConvertedBlob`, `hashFile`, `configSnapshot`, `driverSnapshot`, `pinnedGitEnv`, and `trustedRunEnv`. Their definitions are not in the given part.

`src/ship/trex/runner-provenance.ts` imports `spawnSync` from `node:child_process`, filesystem and path helpers, `fileURLToPath` from `node:url`, and `isRecord` from `../../shared.ts`. Its default seams run `git` with a sanitised environment and fetch `[link removed]` paths with the supplied token.

## Review notes

Check that changes to `src/ship/trex/runner-host.ts` (part 3) preserve pre-spawn and post-run pristine re-verification, blob-derived expected digests rather than worktree-derived baselines, handle burning on tamper checks, unique worktree paths, and failure propagation from `whenIdle`. Check that permission, ownership, index-flag, and symlink-containment checks remain exact rather than permissive.

Check that changes to `src/ship/trex/runner-provenance.ts` keep every failure path returning `{ ok: false }`, keep trust decisions based on GitHub API responses and local Git state rather than event payload contents, and keep verifier Git calls insulated from inherited `GIT_*` location and config variables.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
- `src/ship/trex/runner-provenance.ts`
