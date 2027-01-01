<!-- openwiki:v1 {"module":"src/ship/trex (3/4)","sourcesHash":"3ee0b1188fe02a7bf36a7c08c722cd2e71719df471e4aada29ae4ddb496416b7","sourceSha":"ebfca923a414f9911faf6ab109e50e43282eb2a2","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` implements guarded host-side git execution, verified object and tree reading, attribute handling, ancestor-plant checks, and pinned-tree materialisation.

## Interface

No `export` declarations appear in this part; the visible functions are internal to `src/ship/trex/runner-host.ts`.

- `hostGit(args, cwd, hostOptions)` runs git and returns a `SpawnSyncReturns<​string>`; it supports in-memory or file input, buffered or streamed output, a caller-owned output fd, a pipe-buffer cap, and raw stdout. `hostGitRecords(cwd, args)` uses it for NUL-delimited listings.
- Driver guarding uses `listDriverNames` (partially visible), `driverSnapshotOf(names)`, `driverSnapshot(cwd)`, `driverOverrides(cwd)`, `configGuardStamp(cwd)`, and `infoAttrDriverBindingPresent(cwd)`.
- Object access uses `fetchObjectToFile(cwd, type, oid, scratchDir, maxBytes)`, `fetchBlobToFile(cwd, oid, scratchDir)`, `verifyObjectFd(fd, type, oid, size)`, and `readLimitedTextFd(obj, maxBytes)`.
- Tree and file handling uses `listTree(cwd, sha)`, `treeAttrs(cwd, entries)`, `unsupportedAttrReason(record)`, `conversionTarget(record, isBinary)`, `identApplies(record, isBinary)`, `streamConvertedBlob(blobObj, entry, record, sink)`, `hashFile(dir, relPath, oid, as)`, `gitBlobId(bytes, oid)`, `isSafeTreePath(path)`, and `assertSafeParents(workdir, relPath)`.
- Symlink checks are `symlinkTargetContained(relPath, target)` and `symlinkTargetResolvesContained(dir, relPath, target)`.
- Ancestor-plant handling uses `listPlantedAncestorPaths(startDir)`, `isTrackedAncestorPlant(plantPath)`, `sourcePlantsViolated(sourceRoot, trackedPaths)`, `pinPlantPaths(paths)`, `plantedAncestor(startDir, knownPlants, fast)`, and `cleanPlantedAncestors(startDir, stopDir, exclude)`.
- `materialiseWorktree(sourceRoot, sha, dir, token)` creates a linked-worktree registration and writes the pinned tree; this part ends inside its file-writing loop.

## Contracts

- Driver and configuration guards fail closed: unreadable, unstable, or malformed driver names and values make `driverSnapshot`, `driverOverrides`, or `configGuardStamp` return `null`, and `hostGit` returns a synthetic refused result with `status: null` and an `Error` instead of spawning.
- `driverOverrides` enumerates drivers twice per attempt, up to three attempts, and requires both snapshots to agree before building `-c` overrides for filter, diff, and merge drivers.
- `hostGit` compares driver and config stamps before enumeration, after enumeration, immediately before execution, and after execution; a mismatch discards the result. It also hides config and attribute inputs behind sentinels immediately before spawning, verifies sentinel inode and contents, restores the originals afterwards, and refuses if restoration or sentinel integrity cannot be established.
- `hostGitRecords` returns `null` on git failure, decode failure, overflow, or an index-stamp change; a missing initial index stamp also fails.
- `listTree` requires a 40- or 64-hex sha, rehashes fetched commit and tree objects through `fetchObjectToFile`, and enforces caps on entries, depth, per-tree bytes, and aggregate tree bytes. It rejects duplicate paths, empty or slash-containing names, `.` and `..`, and non-UTF-8 names.
- `fetchObjectToFile` checks declared type and size before streaming, writes through uniquely named scratch files, unlinks them while keeping fds open, and verifies the object hash before returning a `VerifiedObject`.
- Attribute handling returns `null` for unsupported syntax; `materialiseWorktree` throws for unsafe paths, duplicate paths, missing blobs, and unsupported attribute requirements, mapping only `filter-driver` to `FilterAttrError`.
- Symlink materialisation requires targets to remain inside the workdir both lexically and after following existing intermediate symlinks, with more than 40 hops failing.
- Ancestor-plant checks treat plants inside the host temp root as violations, require above-root tolerated plants to be pinned and tracked-and-intact, and never delete plants listed in the acquire-time exclusion set during cleanup.

## Connections

This part depends on Node filesystem, path, crypto-hash, child-process, and buffer facilities, plus identifiers defined elsewhere in `src/ship/trex/runner-host.ts` or imported by it: `commonDirFor`, `streamConfigNames`, `resolveTrustedGit`, `sanitisedEnv`, `emptyTreeForCwd`, `emptyTreeSha256`, `readBoundedText`, `readBoundedBuffer`, `sourceLeafIntact`, `FilterAttrError`, `tempRoot`, `tempRootReal`, `hostGitTimeoutMs`, `devNull`, `liveTrustedHomes`, `pinnedHeads`, `expectedHeadSha`, and `deniedPlants`.

## Review notes

- Check every new failure path still returns `null`, a refused `hostGit` result, or a thrown error rather than proceeding with partial guard data.
- Check snapshot timing around enumeration, sentinel hiding, spawning, restoration, and the post-execution guard, especially ctime-only stamp adoption for hidden files.
- Check size, depth, entry, include, and plant-walk bounds when changing parsing or traversal.
- Check attribute glob, macro, dir-only rule, EOL, and ident behaviour against both refusal and conversion paths.
- Check that symlink, parent-directory, realpath-containment, and `O_EXCL`/`O_NOFOLLOW` handling remain in place before any new file write or hash.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
