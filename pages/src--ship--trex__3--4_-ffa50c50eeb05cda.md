<!-- openwiki:v1 {"module":"src/ship/trex (3/4)","sourcesHash":"acd958bbadb6810eb96aabb01bbd3e80ddfe20f44ab296ac8207a3001cb53223","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` implements guarded host-side git execution, verified object/tree reading, attribute-aware worktree materialisation, and detection and cleanup of ancestor configuration plants.

## Interface

No `export` declarations are visible in this excerpt, which begins mid-function and ends inside `materialiseWorktree`; the functions below are internal to the enclosing scope.

- `listDriverNames(cwd)`, `driverSnapshot(cwd)`, and `driverOverrides(cwd)` enumerate git filter, diff, and merge driver names and values and build neutralising `-c` overrides. They are called by `hostGit`.
- `configGuardStamp(cwd)`, `infoAttrDriverBindingPresent(cwd)`, `indexStampFor(cwd)`, and the sentinel hide/restore closures inside `hostGit` support `hostGit(args, cwd, hostOptions)`, which returns `SpawnSyncReturns<​string>` and is called by `hostGitRecords`, `isTrackedAncestorPlant`, and `materialiseWorktree`.
- `listTree(cwd, sha)`, `fetchObjectToFile`, `fetchBlobToFile`, `verifyObjectFd`, and `readLimitedTextFd` return verified tree entries or fd-pinned objects. `hostGitRecords`, `treeAttrs`, `isTrackedAncestorPlant`, and `materialiseWorktree` call them.
- `treeAttrs`, `unsupportedAttrReason`, `conversionTarget`, `identApplies`, `streamConvertedBlob`, `hashFile`, and `gitBlobId` derive attributes from pinned tree blobs and convert or hash file contents.
- `symlinkTargetContained`, `symlinkTargetResolvesContained`, `isSafeTreePath`, and `assertSafeParents` validate paths before materialisation and hashing.
- `listPlantedAncestorPaths`, `isTrackedAncestorPlant`, `sourcePlantsViolated`, `isTrackedInPinnedSource`, `pinPlantPaths`, `plantedAncestor`, and `cleanPlantedAncestors` track `node_modules`, `bunfig.toml`, `.bunfig.toml`, `package.json`, and `tsconfig.json` ancestors.

## Contracts

- Driver enumeration, snapshots, configuration stamps, include collection, and object fetching return `null` on unreadable, oversized, malformed, or unstable input; `hostGit` converts a `null` guard, override list, trusted git path, or sentinel state into an error result with `status: null` instead of spawning.
- `driverOverrides` requires two consecutive listings to have equal JSON snapshots over three attempts, then emits `cat`/`false`/`true` overrides for filters, diff drivers, and merge drivers. Names or keys containing control characters, `=`, quotes, backslashes, replacement characters, colons, or brackets are rejected in the paths that check them.
- `hostGit` snapshots drivers and configuration stamps before enumeration, rechecks them before spawning, quarantines configuration and attribute files behind read-only sentinel files, verifies sentinel inode and contents immediately before spawning, restores the originals afterwards, and discards successful results when post-spawn snapshots differ. Its git arguments pin hooks, attributes, excludes, pager, editor, credential helper, ssh command, symlink, line-ending, file-mode, and related settings, and pass the caller's arguments after `-C cwd`.
- `listTree` accepts only 40- or 64-hex object IDs, rehashes the commit, tree, and subtree objects through `fetchObjectToFile`, rejects cycles through ancestor tracking, duplicate leaf paths, invalid UTF-8 names, empty or `.`/`..` segments, and bounds entries, depth, and aggregate tree bytes. `fetchObjectToFile` checks declared size through `cat-file --batch-check` before streaming, writes through exclusively created fds, unlinks the scratch names, and verifies the object hash before returning the fd.
- `hostGitRecords` requires a non-null, unchanged index stamp and fatal UTF-8 decoding of NUL-delimited records. `hashFile` rejects symlink or non-file leaves and requires stable pre/post stamps and worktree containment.
- `materialiseWorktree`, in the visible portion, rejects duplicate or unsafe tree paths and entries whose attributes require a filter driver, unsupported text value, working-tree encoding, or unsupported `eol`; filter-driver refusal throws `FilterAttrError`, other refusals throw `Error`.

## Connections

The code calls Node synchronous filesystem operations, `createHash`, `spawnSync`, `Buffer`, and `TextDecoder`. It invokes a git executable obtained from `resolveTrustedGit` with `--no-replace-objects`. It also references helpers and state not defined in this excerpt, including `streamConfigNames`, `commonDirFor`, `sanitisedEnv`, `emptyTreeForCwd`, `readBoundedText`, `readBoundedBuffer`, `sourceLeafIntact`, `tempRoot`, `tempRootReal`, `liveTrustedHomes`, `pinnedHeads`, `deniedPlants`, and `FilterAttrError`.

## Review notes

- Check every new git invocation for the same pre/post driver and stamp guards, sentinel handling, timeout, and buffer limits as `hostGit`.
- Check changes to name, key, glob, and attribute parsing against control-character, quoting, and invalid-UTF-8 cases; several parsers fail by returning `null` rather than throwing.
- Check sentinel restore and stamp-adoption logic for inode swaps, in-place sentinel edits, recreated files, and differences other than ctime on hidden files.
- Check tree and blob bounds, fd ownership and closing, scratch cleanup, and positional reads when changing object fetching or conversion.
- Check plant pinning, exemption, denial, and cleanup together: pins are set once, only tracked-and-intact pinned-source plants are pinned, and cleanup distinguishes excluded plants, host-owned directories, and plants above `tempRootReal`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
