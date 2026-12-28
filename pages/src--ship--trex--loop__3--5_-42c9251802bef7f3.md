<!-- openwiki:v1 {"module":"src/ship/trex/loop (3/5)","sourcesHash":"94c1be0d9a02066c851354e11da410d0dc555360b9ef7bce46f28175e999394f","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (3/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` takes tree snapshots of a checkout, detects and restores changes, classifies sandboxed check results, and drives the fix-and-recheck loop.

## Interface

Exported from the shown portion of `src/ship/trex/loop/loop.ts`: `writeFileNoFollow(dest, content, mode)`, `readFileNoFollow(dest)`, `isForbiddenFixerFile(path)`, and `runTrexLoop(input)`, documented in code as returning a `TrexLoopArtefact` and never throwing for check outcomes. Internal helpers shown include `enumeratePaths`, `fingerprintFile`, `snapshotTree`, `changedSince`, `restorePaths`, `classify`, `isAllowedRunWrite`, `isKeptArtifactPath`, `makeSpoolRoom`, `evictOldestSpoolDir`, `pinSpoolDir`/`unpinSpoolDir`, and the `SnapshotAborted` error class. Within the excerpt, `runTrexLoop` calls `snapshotTree` via its local `snap`, calls `classify` on the initial run result, and calls `restorePaths`, `changedSince`, and `isAllowedRunWrite` on audit paths; `snapshotTree` calls `fingerprintFile`, `copyFileNoFollowYielding`, and `enumeratePaths`; no callers outside this file are shown.

## Contracts

`fingerprintFile` returns `h:<​mode>:<​ctimeMs>:<​sha256>` for hashed files and `m:<​mode>:<​size>:<​mtimeMs>:<​ctimeMs>:<​ino>` for oversized or unreadable-as-bytes files; a cache hit requires matching dev, size, mtimeMs, ctimeMs, ino, and mode. `snapshotTree` records directories as `d:...`, symlinks as `link:<​target><​suffix>`, and other entries as `o:...`, and sets `truncated` when entry, byte, depth, deadline, or abort limits are hit; unreadable directories are recorded and also mark truncation. `changedSince` treats seen-but-unfingerprinted paths present in both snapshots as changed, and under truncation treats any fingerprint difference or presence difference as changed. `restorePaths` returns the list of unrestored paths, adds the root to `unrestoredRestoreRoots` when that list is non-empty, deletes creations, recreates baseline files, directories, and symlinks from captured content or spool files, and reports paths as unrestored when no content was captured, when a symlink target resolves outside the root, or when enumeration was truncated. Spool use is bounded by `SNAPSHOT_MAX_SPOOL_TOTAL_BYTES` and a free-space reserve checked via `statfsSync`; `makeSpoolRoom` evicts only unpinned, unreferenced spool dirs. `classify` returns `env-gap` only when `execFailed` is set, exit code is 127, and no budget kill or signal is present; it returns `clean` only on exit 0 with no signal, timeout, budget excess, truncation, or missing artifacts, and with no extracted errors. `isForbiddenFixerFile` returns true for paths under `node_modules` or `.git`, lockfile-shaped basenames, `.cargo` segments, root `patches/`, and a large enumerated set of build, CI, credential, and harness filenames.

## Connections

The code uses synchronous filesystem calls (`readdirSync`, `lstatSync`, `statSync`, `openSync`, `readSync`, `writeSync`, `realpathSync`, `readlinkSync`, `symlinkSync`, `rmSync`, `mkdtempSync`), `createHash` from crypto, `process.kill` with `SIGSTOP` then `SIGKILL`, and `Atomics.wait` on a `SharedArrayBuffer`. It reads `/proc/<​pid>/status` for uid checks, `/proc/self/io`, `/proc/self/fd`, and `/proc/self/maps` in the fixer-session section, and spools large captured files under `tmpdir()` in `trex-spool-` directories. It calls identifiers whose definitions are not in this excerpt, including `snapshotLivePids`, `pidPpid`, `isOwnDescendant`, `isSanctionedTreePid`, `resolveRuntimeCheck`, `createSandboxRunner`, `buildTrexCommentBody`, `buildFixerSessionInput`, `extractErrors`, and the `persistTrex*`/`trex*` state helpers.

## Review notes

Check fingerprint string formats together: `fpHashPart`, `isTransientRestore`, `snapshotMode`, and the hash extraction in `restorePaths` and `classify` all parse the same colon-separated shapes. Check `fingerprintCache` key fields and the ctime-adoption branches, since a missed field can make a rewritten file compare equal. Check pin/unpin pairing for spool dirs across `snapshotTree`, `snap`, `releaseSnapshot`, and eviction, since eviction deletes directories recursively. Check every `restorePaths` branch that writes or deletes for its symlink-ancestor, containment, and baseline-link checks, and check `classify` artifact-kind logic against both baseline and after fingerprints. When widening or narrowing `isForbiddenFixerFile` or `FORBIDDEN_FIXER_BASENAMES`, check the root-only versus any-depth segment conditions, since several rules deliberately apply only at `segments[0]` or `segments.length === 1`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
