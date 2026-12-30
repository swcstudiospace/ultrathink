<!-- openwiki:v1 {"module":"src/ship/trex/loop (3/5)","sourcesHash":"4f885400bbc3cd4178904bcc46e7889cfc8363f9294ac534707f81f85f25a2e7","sourceSha":"99ee50fd6899a86109cee3618d99a98d81961955","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (3/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This excerpt of `src/ship/trex/loop/loop.ts` implements tree snapshotting and restoration, fixer-process cleanup, classification of run results and fixer writes, and the opening orchestration of the TREX loop.

## Interface

Exported names visible in this excerpt:

- `writeFileNoFollow(dest, content, mode = 0o600)` — opens with `O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW`, attempts `fchmodSync` to `mode`, writes all bytes. Called by `restorePaths` for in-memory file restoration.
- `readFileNoFollow(dest)` — opens with `O_RDONLY|O_NOFOLLOW`, requires a regular file, returns its bytes. No caller is visible in this excerpt.
- `isForbiddenFixerFile(path)` — normalises separators and leading `./`, then applies segment, basename, lockfile, build/CI/tooling, credential-extension, and `isTestHarnessFile` checks. Called by `restorePaths`, `isAllowedRunWrite`, and `isKeptArtifactPath`.
- `runTrexLoop(input)` — returns `Promise<​TrexLoopArtefact>`; visible callers are not shown. Internally it uses `snapshotTree` via `snap()`, `changedSince`, `classify`, `restorePaths`, and its local `finish`.

Non-exported helpers include `enumeratePaths`, `fingerprintFile`, `snapshotTree`, `restorePaths`, `changedSince`, `isAllowedRunWrite`, `isKeptArtifactPath`, `classify`, `copyFileNoFollowYielding`, `hashFileNoFollowYielding`, spool helpers, and the process-sweep closure shown at the top.

## Contracts

- The process sweep runs at most six passes. Each pass snapshots live pids, selects victims, sends `SIGSTOP` to all victims before `SIGKILL`, then waits 5 ms. It returns true when any victim was killed, unattributed evidence exists or persists, or a victim survives the final pass.
- Victim selection excludes the registered sanctioned tree, pre-existing non-owned pids, new-in-window pids that are neither owned nor own descendants, and pids whose `/proc/<​pid>/status` uid differs from `euid`; a failed status read also excludes the pid. `hasUnattributedNewProcess` records `pid:start` in `fixerUnattributedSeen` and calls `persistTrexUnattributedEvidence()`, but does not itself signal that pid.
- Fingerprints use distinct formats: `h:<​mode>:<​ctimeMs>:<​sha256>` for hashed files, `m:<​mode>:<​size>:<​mtimeMs>:<​ctimeMs>:<​ino>` for oversized or unread files, `d:...` for directories, `link:<​target><​suffix>` for symlinks, and `o:...` otherwise. `fingerprintCache` hits require matching dev, size, mtime, ctime, ino, and mode; hashed entries are re-verified by reading the file.
- `enumeratePaths` and `snapshotTree` set `truncated` on depth, entry, byte, abort, or deadline limits, and record unreadable directories. A truncated snapshot whose fill-in enumeration does not complete cleanly gets `enumerationTruncated: true`.
- `TreeSnapshot` carries `fingerprints`, in-memory `contents`, disk-spilled `spilled` paths with `spilledHashes`, optional `spoolDir`, `seenPaths`, `unreadableDirs`, and truncation flags.
- Spool use is bounded by `SNAPSHOT_MAX_SPOOL_TOTAL_BYTES` and `SPOOL_FREE_RESERVE_BYTES` via `makeSpoolRoom`; eviction only removes spool dirs that are neither pinned nor referenced. `pinSpoolDir`/`unpinSpoolDir` maintain reference counts.
- `restorePaths` deletes paths absent from the baseline, recreates baseline directories, symlinks, and files, and returns every path it could not restore. It refuses to recreate symlinks resolving outside the root, verifies spilled bytes against the captured or fingerprint hash before rename into place, and adds the root to `unrestoredRestoreRoots` when the returned list is non-empty. Paths with no captured content or spill are reported unrestored rather than deleted, except the forbidden-file case in the seen-but-unfingerprinted branch.
- `changedSince` treats unreadable dirs and, under truncation, seen-but-unfingerprinted paths as changed, while skipping unfingerprinted children under a `link:` ancestor.
- `classify` returns `env-gap` only when `execFailed` is true, `exitCode` is 127, no budget kill occurred, and no signal is present. `clean` requires exit 0, no signal/timeout/memory/output failure, no missing required artifacts, and no extracted errors. Synthetic errors are added for timeout, abort, memory, output, and signal cases, then deduplicated by `id`.
- In the visible part of `runTrexLoop`, a runner throw is caught: `SandboxRefusal` finishes as `UNRESOLVED`, other failures as `NOT_RUNNABLE`, after a best-effort snapshot and restore.

## Connections

This excerpt uses filesystem and process facilities directly: `readFileSync`, `lstatSync`, `statSync`, `readdirSync`, `realpathSync`, `openSync`/`readSync`/`writeSync`/`closeSync`, `mkdirSync`, `rmSync`, `unlinkSync`, `chmodSync`, `symlinkSync`, `readlinkSync`, and `statfsSync`, plus `createHash` for SHA-256 and `tmpdir()` for `trex-spool-` directories. It reads `/proc/<​pid>/status`, `/proc/self/io`, `/proc/self/fd`, and `/proc/self/maps`.

Definitions and imports are not shown in this excerpt. It references external or earlier-defined symbols including `snapshotLivePids`, `pidPpid`, `isSanctionedTreePid`, `isOwnDescendant`, `isDescendantOfOwned`, `recordOwnDescendantPids`, `killFixerSpawnedProcesses`, `resolveRuntimeCheck`, `createSandboxRunner`, `buildTrexCommentBody`, `buildFixerSessionInput`, `extractErrors`, `outputOf`, `digestSnapshot`, the `TREX_*`/`SNAPSHOT_*`/`SPOOL_*` constants, and the `TrexLoopInput`, `TrexLoopArtefact`, `SandboxedRunResult`, and related types.

## Review notes

- Check any change to victim or unattributed criteria against both directions: widening `isVictim` changes which pids receive `SIGSTOP`/`SIGKILL`; widening `hasUnattributedNewProcess` changes when collection fails closed without a kill.
- Check fingerprint format or cache-key changes for cross-snapshot comparability: `changedSince`, `isTransientRestore`, and `transientDirTamperPaths` parse these strings positionally.
- Check ctime-adoption branches in `fingerprintFile` and `adoptOwnCtime`; they mutate cache entries or baseline fingerprints and are guarded by dev/ino/fp identity comparisons.
- Check symlink handling in `snapshotTree` and `restorePaths` together: canonical-path fingerprinting, `aliasOfBaseline`, `baselineLinksUnchanged`, `resolveContained`, and outside-root link refusal interact.
- Check spool pin/unpin pairing: `snapshotTree` pins referenced dirs, `snap`/`releaseSnapshot`/`releaseAndForget` in `runTrexLoop` release them, and eviction skips pinned or referenced dirs.
- Check that truncation, unreadable-dir, and abort paths still propagate into `changedSince` and `restorePaths` as changed or unrestored rather than as unchanged.
- Check `isForbiddenFixerFile` pattern changes for both over-breadth (ordinary source under names like `src/patches` or `src/deploy`) and under-breadth in root/tooling paths.
- Check `classify` ordering: budget-kill, signal, missing-artifact, and extracted-error conditions determine whether a result becomes `clean`, `env-gap`, or `errors`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
