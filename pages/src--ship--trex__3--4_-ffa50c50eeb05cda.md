<!-- openwiki:v1 {"module":"src/ship/trex (3/4)","sourcesHash":"b58fb7d9bb116efa14028632125802c72214025ba2214d17abfc517d1f15d9cd","sourceSha":"55af30c72bfabeeb66a6c4b3f66ec0622bdb6970","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` runs git and materialises pinned trees on the host while detecting configuration, driver, index, and filesystem changes around each operation.

## Interface

No `export` declarations appear in this part; the functions are internal to the enclosing scope.

- `hostGit(args, cwd, hostOptions)` executes git and returns a `SpawnSyncReturns<​string>`; it is called by `hostGitRecords`, `isTrackedAncestorPlant`, and `materialiseWorktree`.
- `hostGitRecords(cwd, args)` returns NUL-delimited records from `hostGit` or `null`.
- `listTree(cwd, sha)`, `fetchObjectToFile`, and `fetchBlobToFile` return verified tree entries or fd-pinned objects; callers include `pinnedTreeEntry`, `treeAttrs`, `isTrackedAncestorPlant`, and `materialiseWorktree`.
- `treeAttrs(cwd, entries)`, `unsupportedAttrReason(record)`, `conversionTarget`, and `identApplies` derive and classify `.gitattributes` behaviour.
- `materialiseWorktree(sourceRoot, sha, dir, token)` writes the worktree registration and files and throws on failure.
- Ancestor-plant helpers include `listPlantedAncestorPaths`, `isTrackedAncestorPlant`, `sourcePlantsViolated`, `plantedAncestor`, `pinPlantPaths`, and `cleanPlantedAncestors`.

## Contracts

- `driverOverrides` lists drivers twice per attempt, allows three attempts, and returns `null` on unreadable, unstable, or malformed driver names. `hostGit` converts `null` snapshots, stamps, or overrides into a refused result with `pid: 0`, `status: null`, and an `Error`.
- `hostGit` snapshots drivers and config stamps before enumeration, rechecks them before execution, and rechecks them after execution through `guardResult`; a post-execution mismatch replaces the result with an error.
- Before execution, `hostGit` quarantines `info/attributes`, common and per-worktree configs, and recursively included configs, replacing them with read-only sentinels. A sha256 common config sentinel retains only repository-format and object-format lines. Sentinels are validated by inode and content immediately before spawn, and restoration removes swapped sentinel replacements instead of restoring over them.
- Git arguments pin hooks, fsmonitor, pager, attribute and exclude files, SSH, askpass, editor, credential helper, diff, GPG, signature, symlink, line-ending, file-mode, and worktree-config settings, then append enumerated filter, diff, and merge driver overrides.
- `listTree` accepts only 40- or 64-hex SHAs, fetches and rehashes commit and tree objects, rejects ancestor cycles, duplicate leaf paths, invalid UTF-8 names, `.`/`..`/slash-containing names, and enforces caps of 1,000,000 entries, depth 1024, and 256 MiB total tree bytes.
- `fetchObjectToFile` checks declared type and size before streaming, writes through uniquely named `O_EXCL` files, unlinks the scratch paths while retaining open fds, and verifies the copied bytes against the pinned OID before returning the fd.
- `treeAttrs` builds attributes only from pinned `.gitattributes` blobs. `materialiseWorktree` throws for unsafe paths, duplicate paths, plumbing failures, unsupported attributes, and missing blobs; a `filter-driver` reason throws `FilterAttrError`. Symlink blobs must resolve inside the workdir after following on-disk intermediate symlinks.
- `plantedAncestor` refuses plants inside the host temp root and refuses above-temp-root plants unless they were known at acquire, retain their pin, and are tracked-and-intact pinned content. `cleanPlantedAncestors` deletes non-excluded plants inside host-owned directories and records undeleted or above-temp-root plants in `deniedPlants`.

## Connections

- This part uses Node filesystem, process, path, crypto-hash, UUID, temporary-directory, and synchronous child-process APIs visible in the code.
- It depends on enclosing-scope helpers and state not defined in this part, including `driverSnapshot`, `listDriverNames`, `commonDirFor`, `sanitisedEnv`, `emptyTreeForCwd`, `resolveTrustedGit`, `readBoundedText`, `readBoundedBuffer`, `gitBlobId` callers' context, `pinnedHeads`, `expectedHeadSha`, `liveTrustedHomes`, `deniedPlants`, `tempRoot`, `hostGitTimeoutMs`, and `FilterAttrError`.
- It invokes the resolved git executable for `cat-file`, `rev-parse`, `update-index`, and caller-supplied `hostGit` operations.

## Review notes

- Check that every new git invocation goes through `hostGit` or the verified `cat-file` path, and that new config-readable files are added to both the stamp set and the sentinel-hide set.
- Check sentinel creation, inode/content validation, quarantine restoration, and ctime-only stamp adoption together; changing one without the others can change refusal behaviour.
- Check caps and fd ownership in `listTree`, `fetchObjectToFile`, `hostGitRecords`, and `streamConvertedBlob`, especially early returns that must close fds or remove scratch directories.
- Check attribute changes against `unsupportedAttrReason`, `conversionTarget`, `identApplies`, and directory-only rule propagation, and mode changes against materialisation pinning of `0644`/`0755`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
