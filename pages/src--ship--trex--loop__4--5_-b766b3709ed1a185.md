<!-- openwiki:v1 {"module":"src/ship/trex/loop (4/5)","sourcesHash":"60d93b0ace2f749bd938193a6e73bafa77853c0a574d624bb315694e7749188f","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (4/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` contains the in-process fixer session, its mediation and audit logic, and the post-fix recheck flow.

## Interface

No exported name is defined in the part shown; all names below are local closures and helpers inside the surrounding function, not seen in full here.

- `input.fixer(fixerInput, { signal, runSandboxed })` is awaited to obtain `fixerResult`; the wrapped `runSandboxed` increments `sandboxDepth`/`sanctionedSandboxDepth`, calls `runner(command, ...)`, and registers spawned pids via `onSpawn`.
- `patchMod(obj, key, fn)` replaces a function property, marks the replacement with `__trexMediation`, verifies `obj[key] === fn`, and pushes a restorer onto `mediationRestore`.
- Guard factories `guardFs`, `guardWrite`, `guardNet`, `guardFd`, `streamGuard`, and `wrapTimer` wrap filesystem, network, process, timer, and Bun entry points.
- Path helpers `resolveGuardPath`, `inFixerCwd`, `credPath`, `outsideCwdPath`, `homeOutsideCwd`, `writeOutsideCwd`, `fdOutsideGuard`, `handlePaths`, `handleLike`, `handleFd`, `handleOutsideRead`, and `handleOutsideWrite` classify string, URL, fd, and handle arguments.
- Audit helpers include `prototypePolluted`, `globalsPolluted`, `restoreGlobals`, `applyGlobalLockdown`, `ensurePrototypesIntact`, `restoreMediation`, `sweepUntrackedTimers`, `sweepUntrackedProcessListeners`, `auditFingerprint`, `collectOutsideAuditPaths`, `snapshotText`, `containsSecret`, `tilesAcrossFiles`, and `decodeAuditText`.

## Contracts

- `mediationViolated` is set and an `Error` is thrown on guarded credential reads, writes outside cwd, network/process egress, `Function` construction, worker creation, prototype or global-binding changes, process-listener registration, and deferred timer/microtask scheduling.
- `restoreMediation()` is guarded by `mediationRestored`, restores prototypes and globals before running `mediationRestore` callbacks, restores `globalThis.fetch` from `origFetch`, and restores `process.env` from `savedEnv`.
- `process.env` is replaced with `buildSandboxEnv(sessionEnv, config.sandbox.envAllowlist).env` for the session, and `globalThis.fetch` is replaced with a rejecting stub that sets `fixerFetchAttempted`.
- Any `mediationViolated`, `fixerFetchAttempted`, or detected host-spawned pid after the fixer call throws and routes to the `catch` path, which calls `auditFixerThrow()`, records errors, transitions to `UNRESOLVED`, and returns `finish("UNRESOLVED", ...)`.
- If `fixerResult.patched` is false, or `input.signal?.aborted` is set, the same audit path returns `UNRESOLVED`.
- Forbidden, symlink-mediated, transient, or secret-bearing edits detected by `isForbiddenFixerFile`, `touchesSymlinkPath`, `transientDirTamperPaths`, `secretEdit`, or snapshot truncation cause `restorePaths(...)` from `preFixerSnapshot` and an `UNRESOLVED` finish; a re-audit repeats restoration if changed paths reappear.
- Fixer-written allowed artifacts are restored before re-baselining; unrestorable artifact writes produce a synthetic error and `UNRESOLVED`.
- The recheck runs `runner(check.command, ...)`; recheck writes, truncation, or abort produce `UNRESOLVED`, a clean recheck produces `RESOLVED` only after a stability audit, `env-gap` produces `ENV_GAP`, fully recurring errors produce `RECURRED`, and exhausted `roundBudget` produces `UNRESOLVED`.

## Connections

- Referenced from elsewhere in the file or imports, not defined in the part shown: `nodeFs`, `nodeHttp`, `nodeHttps`, `nodeNet`, `nodeDns`, `nodeDgram`, `nodeCp`, `nodeWorker`, `nodeModule`, `nodeTimers`, `realpathSync`, `readlinkSync`, `homedir`, `tmpdir`, `dirname`, `join`, and `process`.
- Snapshot and tree helpers used: `snap`, `changedSince`, `restorePaths`, `restoreSet`, `releaseAndForget`, `transientDirTamperPaths`, and fingerprint maps on `TreeSnapshot`.
- Quarantine and secret helpers used: `trexQuarantineCwdHash` and the `trexQuarantine*Path` functions, `trexHostSecretValues`, `redactSecrets`, and `hasSecretShape`.
- Outcome helpers used: `transition`, `finish`, `classify`, `buildTrexCommentBody`, `buildTracesFor`, `syntheticError`, `isForbiddenFixerFile`, `isAllowedRunWrite`, and `isKeptArtifactPath`.

## Review notes

- Check that every newly added filesystem, network, timer, worker, or Bun surface is patched in all forms present here: direct module, `fs.promises`, freshly required modules via the wrapped `createRequire`, prototypes, fds, and handles.
- Check restore ordering in `restoreMediation` and the nested `finally` blocks, especially prototype/global restoration relative to `mediationRestore` callbacks and the `fetch`/env restoration.
- Check numeric thresholds and fail-closed branches: the `fragDeadline` of 10 seconds, the `rchar`/`read_bytes` slack of 16384, the `syscr` slack of 512, and the audit cap of 4000 paths in `collectOutsideAuditPaths`.
- Check that snapshot text is only trusted after hash verification in `snapshotText`, and that null text for a non-directory changed file is treated as a secret edit.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
