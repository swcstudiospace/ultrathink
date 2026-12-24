<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"0801593c6262f397a0ee28a817587ea156fceec36aeae167253bd33b584e7d35","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` materialises a pinned-commit worktree, verifies its integrity before and during execution, and manages the lease, run, and removal lifecycle for sandbox handles.

## Interface (exported names and what calls them)

The slice ends a factory function that returns an object with `limits`, `acquire(workdir, acquireOptions)`, `heartbeat(handle, heartbeatOptions)`, `yield(handle)`, `run(handle, cmd, runOptions)`, `kill(handle)`, `killAll()`, `liveHandles(now)`, and `whenIdle()`. `acquire`, `heartbeat`, and the internal record type expose a public handle stripped of `killed`, `leaseMs`, `source`, `pinnedSha`, `configFingerprint`, `infoAttrsBaseline`, `workdirParent`, `plantsAtAcquire`, `inFlight`, `pendingRuns`, `removalScheduled`, and `expiryRearm`. File-local helpers in this slice include `verifyPristine(dir, sha, sourceRoot, knownPlants)`, `cleanPlantedConfig(record)`, `removeWorktree(record)`, `scheduleRemoval(record)`, `releaseRecord`, `release`, `liveValid`, `sweep`, and `stageRecord(entry)`, which formats `${mode} ${oid} 0\t${path}`.

## Contracts (invariants and failure behaviour the code enforces)

`acquire` throws `SandboxError` with code `bad-limits` for an empty workdir, `no-slots` when every slot is live or in `pendingSlots`, `filter` for `FilterAttrError`, and `transport` for other materialisation failures. It resolves the source root and `HEAD^{commit}`, rejects a SHA not matching `expectedHeadSha` or a previously pinned SHA, records source-leaf descriptors at acquire, creates the worktree under a `mkdtempSync` parent, and only registers the handle after `materialiseWorktree`, unchanged driver snapshots, `verifyPristine`, and a non-null `configSnapshot`.

Materialisation writes regular files with `O_WRONLY|O_CREAT|O_EXCL` at `0600`, then `fchmodSync` to `0755` for mode `100755` else `0644`; directories are pinned to `0755`; gitlinks (mode `160000`) become empty directories; symlinks (mode `120000`) are created only if `symlinkTargetResolvesContained` passes. A missing blob throws `missing blob ${oid} for ${path}`. Failures remove the admin and scratch directories.

`verifyPristine` returns `false` on any mismatch and `true` only after three passes: it validates the `.git` file, `gitdir`/`commondir`/`HEAD` agreement, `ls-files --stage` and `ls-files -v` (every flag must be `H`), a directory walk rejecting non-`0755` directories, non-`0777` symlinks, special bits, and files not `0644`/`0755` or not owned by `process.getuid()` when available, converted-blob hashes re-derived per pass, source-leaf checks via `sourceFileIntact`/`sourceLinkMatchesPin`, config and common-input snapshots, `plantedAncestor`, and a final `lstatSync` bigint stamp comparison (`dev:ino:mode:size:mtimeNs:ctimeNs`).

`run` throws `bad-command` for an empty or non-string command, non-positive `timeoutMs`, or non-positive-integer `maxBytes`; uses the stored record's workdir rather than the presented handle; burns the handle (deletes the slot and schedules removal) if pristine, config, fingerprint, index-digest, or pinned-git checks fail before, during polling, or after the run. It returns `exitCode: null` when the controller was aborted, otherwise the child code, with stdout/stderr truncated by `truncateByBytes` when `maxBytes` is set.

`liveValid` throws `unknown-handle` for a missing, token-mismatched, or killed record and `expired` past `expiresAt`, releasing the record. `heartbeat` extends `expiresAt` and re-arms in-flight expiry timers. `whenIdle` drains `pendingRemovals` and throws `transport` aggregating `removalFailures` once, then clears them.

## Connections (what it depends on)

This slice calls Node `fs` synchronous APIs (`lstatSync`, `realpathSync`, `openSync`, `writeSync`, `symlinkSync`, `hostGit`/`hostGitRecords`, `fetchBlobToFile`, `streamConvertedBlob`, `listTree`, `treeAttrs`, `hashFile`, `indexDigest`, `indexStampFor`, `collectConfigIncludes`, `dangerousConfigSnapshot`, `driverSnapshot`/`driverOverrides`, `pinnedGitEnv`, `trustedRunEnv`/`trustedConfigPairs`, `makeTrustedHome`/`disposeTrustedHome`, `plantedAncestor`, `cleanPlantedAncestors`, `sourcePlantsViolated`, `fingerprintPaths`/`fingerprintsUnchanged`, `resolveCommandFiles`, and `spawn`. It reads and writes git metadata under the source common dir, per-worktree admin dirs, `info/attributes`, and a scratch directory under `tempRoot`.

## Review notes (what to check when it changes)

Check that any removed re-verification pass in `verifyPristine` or `run` (`.git` layout, index multiset, config snapshot, ancestor plants, common inputs, final stamp recheck) is not load-bearing for a swap between passes. Check exact-mode and ownership comparisons in `exactMode`/`hasExpectedOwnership` against every mode materialisation can produce. Check that pins (`pinnedHeads`, `pinnedSourceLeaves`, `sharedPinnedCommonInputs`, `commandPins`) are never first established inside a verification path. Check `cleanPlantedConfig` excess-multiset arithmetic, symlink and oversized-file handling, and its `transport` failure paths, since `acquire` refuses bricked sources in `sharedBrickedSources`. Check expiry-timer generation guards, poll slicing in `run`, and that `scheduleRemoval`/`pendingSlots` still defer removal until `pendingRuns` settle.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
