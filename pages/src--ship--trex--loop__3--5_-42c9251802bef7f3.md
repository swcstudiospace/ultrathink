<!-- openwiki:v1 {"module":"src/ship/trex/loop (3/5)","sourcesHash":"b2a178f76c42b6d88cfd98775eb3a41b2a3ddf218c7933c9d1f3339b64e1a791","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (3/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` snapshots, audits, restores, and classifies changes to a checkout around sandboxed runtime checks and in-process fixer sessions.

## Interface

Exported names visible in this part are:

- `writeFileNoFollow(dest, content, mode = 0o600)`: opens with `O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW`, applies `fchmodSync`, then writes all bytes. `restorePaths` calls it for in-memory file contents.
- `readFileNoFollow(dest)`: opens with `O_RDONLY|O_NOFOLLOW`, rejects non-regular files, and returns bytes read up to the `fstat` size.
- `isForbiddenFixerFile(path)`: returns whether a normalized path matches the forbidden-file rules described below. It is called by `isAllowedRunWrite`, `isKeptArtifactPath`, and `restorePaths`.
- `runTrexLoop(input)`: async entry point returning `Promise<​TrexLoopArtefact>`. In this part it calls `snapshotTree` through its local `snap` wrapper, `classify`, `changedSince`, `restorePaths`, `killFixerSpawnedProcesses`, `buildTrexCommentBody`, `buildFixerSessionInput`, and numerous persistence, quarantine, and digest helpers whose definitions are not shown here.

Internal helpers shown include `enumeratePaths`, `fingerprintFile`, `snapshotTree`, `changedSince`, `restorePaths`, `classify`, `isAllowedRunWrite`, `isKeptArtifactPath`, spool pin/eviction helpers, and yielding copy/hash helpers. No external callers of the exports are shown in this part.

## Contracts

The process sweep at the start returns a boolean. It skips the current process, ancestors, unchanged `before` entries, recorded sanctioned-tree pids, and different-uid pids where a uid can be read; unreadable `/proc/<​pid>/status` also skips killing that pid. Victims receive `SIGSTOP` then `SIGKILL`, with passes capped at 6 and a 5 ms `Atomics.wait` between passes. New same-uid processes that are not proven descendants may be recorded in `fixerUnattributedSeen` and persisted as unattributed evidence, making the sweep return true without killing them on that evidence alone.

`snapshotTree` produces `TreeSnapshot` fingerprints: directories as `d:…`, hashed files as `h:<​mode>:<​ctimeMs>:<​sha256>`, oversized files as `m:<​mode>:<​size>:<​mtimeMs>:<​ctimeMs>:<​ino>`, symlinks as `link:<​target><​suffix>`, and other entries as `o:…`. It records contents in memory or spilled files with `spilledHashes`, `seenPaths`, `unreadableDirs`, `truncated`, and optionally `enumerationTruncated`. Abort signals, deadlines, entry/depth/byte limits, unreadable directories, and failed spill copies set truncation state rather than silently completing a partial snapshot.

`changedSince` treats unreadable dirs, differing fingerprints, and—under truncation or incomplete fingerprinting—seen-but-unfingerprinted paths as changed, except children under a `link:`-fingerprinted ancestor when neither snapshot fingerprints the child. `isTransientRestore` treats equal trailing 64-hex hash parts with different full fingerprints as changed transient restores.

`restorePaths` returns unrestored relative paths. It deletes proven creations, restores fingerprinted files, directories, and links from captured or spilled bytes, verifies spilled-copy hashes before rename into place, and refuses several symlink/outside-root writes by reporting the path unrestored. Missing captured bytes for a fingerprinted file also produce an unrestored entry. If `before.enumerationTruncated` is set, it adds `"."`.

`classify` returns `clean` only for exit code 0 with no signal, timeout, memory/output excess, truncation, unenforced gate memory, missing artifacts, or extracted errors. It returns `env-gap` only when `result.execFailed` is true, `exitCode` is 127, no budget kill applies, and there is no signal. Otherwise it builds deduplicated scored errors, including synthetic timeout, abort, memory, output, signal, missing-artifact, and no-error-lines cases.

`isForbiddenFixerFile` returns true for paths containing `node_modules` or `.git` segments, many lockfile/build/CI/deploy/credential shapes, listed basenames in `FORBIDDEN_FIXER_BASENAMES`, root tooling entrypoints, shell scripts in specified contexts, `.env`/key-material extensions, MSBuild project files, and whatever `isTestHarnessFile(path)` returns.

## Connections

This part reads `/proc/<​pid>/status`, `/proc/self/io`, `/proc/self/fd`, and `/proc/self/maps`; uses synchronous and yielding filesystem operations; hashes with SHA-256; and stores overflow snapshot contents under `tmpdir()` in `trex-spool-` directories tracked by `spoolReuse`, `spoolReuseDirs`, `spoolDirBytes`, and `spoolDirPins`.

It depends on names not defined in this part, including `snapshotLivePids`, `pidPpid`, `isOwnDescendant`, `isSanctionedTreePid`, `recordOwnDescendantPids`, `recordNewWindowPids`, `resolveRuntimeCheck`, `createSandboxRunner`, `extractErrors`, `outputOf`, `digestSnapshot`, and the `TrexLoopInput`, `TrexRepoCheck`, `SandboxedRunResult`, and related types.

## Review notes

Check fingerprint changes for stability across capture/no-capture snapshots, especially ctime adoption, cache compare-and-set behavior, `settledStat`, and symlink target suffixes. Check spool pin/unpin pairing and eviction against live snapshot references. Check restore changes for symlink-ancestor, baseline-link, alias-of-baseline, outside-root, and hash-mismatch paths, and confirm every failure still reaches the returned unrestored list. Check any widening of `isForbiddenFixerFile`, `isAllowedRunWrite`, artifact-kind inference, or unattributed-process detection, since those directly change which paths are kept, restored, killed, or cause `runTrexLoop` to return `UNRESOLVED`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
