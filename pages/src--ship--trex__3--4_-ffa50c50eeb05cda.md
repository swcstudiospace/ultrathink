<!-- openwiki:v1 {"module":"src/ship/trex (3/4)","sourcesHash":"4cfa8e84c5ee605b78f14514cfdcf13ea440970d91b3315ce1e9f76f7dbf2ee5","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` implements the host-side git execution guard and the plumbing-only materialisation of a pinned tree, including driver neutralisation, config/attribute hiding, object rehashing, and ancestor-plant detection.

## Interface

No `export` statement is visible in this part; the names below are internal to the enclosing scope shown.

- Driver/config guard: `listDriverNames`, `listDriverNamesAttempt`, `driverSnapshotOf`, `driverSnapshot`, `driverOverrides`, `configGuardStamp`, `infoAttrDriverBindingPresent`. Called mainly by `hostGit`; `driverSnapshotOf` is also used to compare two listings inside `driverOverrides`.
- Git execution: `hostGit(args, cwd, hostOptions)` returning `SpawnSyncReturns<​string>`, and `hostGitRecords(cwd, args)` returning `string[] | null`. `hostGit` accepts `input`/`inputFile`, `outputFile`/`outputFd`, `attrSource`, `maxBufferBytes`, and `rawStdout`.
- Object/tree access: `listTree`, `fetchObjectToFile`, `fetchBlobToFile`, `verifyObjectFd`, `readLimitedTextFd`, `indexStampFor`. `listTree` and `treeAttrs` call `fetchObjectToFile`/`fetchBlobToFile`; `materialiseWorktree` calls `listTree` then `treeAttrs`.
- Attributes/conversion: `treeAttrs`, `parseAttrTokens`, `globToRegExp`, `unsupportedAttrReason`, `conversionTarget`, `identApplies`, `streamConvertedBlob`, `gitBlobId`, `hashFile`.
- Path/plant checks: `symlinkTargetContained`, `symlinkTargetResolvesContained`, `listPlantedAncestorPaths`, `isTrackedAncestorPlant`, `sourcePlantsViolated`, `collectConfigIncludes`, `plantStamp`/`plantStampFast`, `pinPlantPaths`, `plantedAncestor`, `cleanPlantedAncestors`, `isSafeTreePath`, `assertSafeParents`.
- Worktree creation: `materialiseWorktree(sourceRoot, sha, dir, token)`, shown only up to its parent-directory creation loop; its visible callers are not in this part.

## Contracts

- Driver enumeration fails closed: `listDriverNamesAttempt` returns `null` if `streamConfigNames` returns `null`, or if any name matches control characters, `=`, `"`, `\`, U+FFFD, `:`, `[`, or `]`. It collects only `filter.*.(process|smudge|clean|required)`, `diff.*.(textconv|command|binary)`, and `merge.*.driver` keys, sorted.
- `driverSnapshot` additionally snapshots driver values, sorted by key then value, and returns `null` on a null listing or malformed key. `driverOverrides` requires two consecutive agreeing `driverSnapshotOf` results within 3 attempts, re-checks names for `=`/control characters, and otherwise returns `null`; on success it emits `-c` overrides mapping filter clean/smudge/process to `cat` with `required=false`, diff textconv to `cat`, diff command/binary to `false`, and merge driver to `true`.
- `hostGit` refuses before spawning, via a synthetic result with `pid: 0`, `status: null`, and `error`, when `driverSnapshot` or `configGuardStamp` is `null`, when `driverOverrides` is `null`, when the pre-exec `guardUnchanged()` comparison differs, when hiding inputs fails, or when no trusted git is resolved. After spawning, `guardResult` replaces the result with `status: null` and an error if either snapshot or stamp changed, unless the spawn itself already errored.
- Before exec, `hostGit` quarantines `info/attributes`, the common config, `config.worktree` files under `worktrees/`, and recursively collected include targets behind `O_EXCL` sentinels with mode `0o444`; the sha256 common-config sentinel contains only `repositoryformatversion = 1` and `objectformat = sha256`. `hiddenIntact` requires each sentinel to be a non-symlink file with the recorded inode and exact contents. On restore, an inode or content mismatch, a leftover planted file, or a failed rename leaves `guardStampsBefore` unchanged so the post-exec guard fails; only a stamp difference confined to ctime on hidden paths is adopted as the new baseline.
- `hostGit` passes a fixed `-c` set including `core.hooksPath` and `core.attributesFile`/`core.excludesFile` set to `devNull`, `core.fsmonitor=false`, `credential.helper=` (empty), `diff.external=false`, `gpg.program=false`, and pinned symlink/autocrlf/eol/fileMode/ignorecase/protect flags, plus the driver overrides. Non-streamed calls cap `maxBuffer` at `hostOptions.maxBufferBytes ?? 10 MiB`; streamed calls open `outputFile` with `O_EXCL`/`0o600` and route the unused side to `devNull`.
- `hostGitRecords` requires a non-null, unchanged `indexStampFor` across the call, uses `maxBufferBytes: 256 MiB` with `rawStdout`, and decodes NUL-delimited records with a fatal UTF-8 `TextDecoder`, returning `null` on any error, non-zero status, stamp change, or decode failure.
- `listTree` accepts only 40–64 hex SHAs, rehashes the commit and every tree object through `fetchObjectToFile`, extracts the tree OID only from the first line, and returns `null` on cycles in the ancestor chain, depth over 1024, more than 1,000,000 expansions/entries, any tree object or aggregate over 256 MiB, duplicate leaf paths, empty/`.`/`..`/slash-bearing names, or names that are not valid UTF-8. Mode `100664` is normalised to `100644`; mode `160000` becomes type `commit`.
- `fetchObjectToFile` runs `cat-file --batch-check` first and rejects mismatched OID/type or a declared size outside `maxBytes` (default 256 MiB), then streams via `cat-file --batch` into `O_EXCL` scratch files, unlinks them immediately, validates batch framing and size, and verifies the copied bytes through the still-open fd with `verifyObjectFd` before returning `{fd, size}`.
- `treeAttrs` reads `.gitattributes` only from pinned blobs (limit 10 MiB, strict UTF-8), returns `null` on unsupported syntax, and propagates only `filter`/`working-tree-encoding` from dir-only rules to descendant leaves. `unsupportedAttrReason` returns a reason for a set filter, a non-`set`/`auto`/`unset` text value, a set working-tree encoding, or an eol value outside `lf|crlf|native|set|unset`; `materialiseWorktree` throws `FilterAttrError` only for `filter-driver` and a plain `Error` otherwise.
- `symlinkTargetResolvesContained` rejects absolute or drive-letter targets lexically, then follows on-disk intermediate symlinks with a 40-hop bound. `plantedAncestor` refuses plants at/inside `tempRootReal`, refuses known-at-acquire plants whose pin changed or that are not tracked-in-pinned-source, and refuses any plant when no baseline is supplied. `cleanPlantedAncestors` deletes non-excluded plants only inside host-owned `tempRootReal`; above it, it records them in `deniedPlants` instead.

## Connections

- Node built-ins visible in this part: `fs` operations (`lstatSync`, `statSync`, `fstatSync`, `openSync`, `readSync`, `writeSync`, `closeSync`, `readdirSync`, `readlinkSync`, `realpathSync`, `renameSync`, `rmSync`, `mkdirSync`, `chmodSync`, `fchmodSync`, `openSync` with `fsConstants`), `spawnSync`, `createHash`, `randomUUID`, `Buffer`, and `TextDecoder`.
- Helpers and state defined outside this part and used here: `streamConfigNames`, `commonDirFor`, `sanitisedEnv`, `emptyTreeForCwd`, `emptyTreeSha256`, `resolveTrustedGit`, `devNull`, `hostGitTimeoutMs`, `tempRoot`, `tempRootReal`, `pinnedHeads`, `expectedHeadSha`, `liveTrustedHomes`, `deniedPlants`, `FilterAttrError`, `readBoundedText`, `readBoundedBuffer`, `sourceLeafIntact`, and `isTrackedInPinnedSource`'s callers of `sourceLeafIntact`/`gitBlobId`.
- External process: the resolved trusted `git` binary, invoked as `cat-file`, `rev-parse`, and the caller-supplied `hostGit` arguments.

## Review notes

- Check the two-listing agreement in `driverOverrides` together with the before/after snapshots in `hostGit`: any new config source git reads must be both enumerated for override and covered by `configGuardStamp` or hidden by `hideHostGitInputs`, otherwise the guard can pass while the child reads it.
- Check `collectConfigIncludes` parsing (quotes, escapes, line continuation, `~/`/`~user` expansion, relative resolution, 128-file/256-step/1 MiB/10 MiB bounds, strict vs tolerant mode) whenever include handling changes, since `configGuardStamp`, `hideHostGitInputs`, and stamp adoption all depend on the same file set.
- Check sentinel restore ordering: entries are recorded before the sentinel is written, restore runs on every spawn path, and `stampDiffOnlyCtimeOnHidden` keys lines by the path before the first `:`. A change that adopts a restamp on inode/mode/size/mtime differences would mask a swap.
- Check bounds added in one place but not its twin: tree bytes are bounded per-object and in aggregate in `listTree`, blob size is bounded pre-stream in `fetchObjectToFile`, and `streamConvertedBlob` holds back a trailing `\r` and an unterminated `$Id` across chunks; conversions must not split either.
- Check `plantedAncestor`/`cleanPlantedAncestors` symmetry: detection walks to the filesystem root plus trusted homes, cleanup deletes only under `tempRootReal` and denies elsewhere, and `pinPlantPaths` pins only tracked-in-pinned-source plants once. A plant category added to `ANCESTOR_PLANTS` must appear in both walks.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
