<!-- openwiki:v1 {"module":"src/ship/trex/loop (4/5)","sourcesHash":"fee45fd305004318a51e1565b1fbe0c7a03609b1d38f368399f445f39b13abc7","sourceSha":"99ee50fd6899a86109cee3618d99a98d81961955","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (4/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` runs an in-process fixer under patched host APIs, audits its edits and deferred side effects, and decides whether those edits may proceed to a sandboxed recheck.

## Interface

No exported name is declared in this excerpt; the visible surface is internal closures and injected callbacks inside the surrounding loop.

- `input.fixer(fixerInput, { signal, runSandboxed })` is awaited once as the fixer entry point. Its `runSandboxed` callback wraps `runner(command, { ...options, onSpawn })`, tracking sandbox depth and registering spawned pids through `onSpawn`.
- `patchMod(obj, key, fn)` replaces a single function-valued property, marks the replacement with `__trexMediation`, verifies the assignment landed, and queues the original value on `mediationRestore`. It is used to install `guardFs`, `guardWrite`, `guardNet`, `guardFd`, `wrapTimer`, stream/FileHandle guards, and the `Function` and `process.dlopen` refusals.
- `ensurePrototypesIntact()` is invoked at the start of the filesystem, fd, stream, and handle guards.
- `restoreMediation()` is called from the inner `finally`, after the recheck, and in the outer `finally`; its `mediationRestored` flag makes the restore body run once.
- The recheck is invoked as `runner(check.command, { cwd: input.cwd, writablePaths: writableSpecsFor(afterFixerSnapshot), signal: input.signal })` and classified by `classify(...)`.

## Contracts

- Before the fixer runs, `process.env` is replaced with `buildSandboxEnv(sessionEnv, config.sandbox.envAllowlist).env`, and `globalThis.fetch` is replaced with a stub that records the attempt and rejects. `restoreMediation` restores the saved environment, the original `fetch`, prototype snapshots, global bindings, and every queued mediation restore.
- Guarded reads throw and set `mediationViolated` when `handleOutsideRead`, `credPath`, or `outsideCwdPath` matches either of the first two arguments. Guarded writes throw when `handleOutsideWrite`, `credPath`, `homeOutsideCwd`, or `writeOutsideCwd` matches either argument. Handles with no extractable path and no numeric fd are treated as outside.
- `guardNet(name)` always sets `mediationViolated` and throws; it is installed on HTTP/HTTPS request methods, `net` connect methods, DNS lookups, `dgram` creation and socket methods, child-process spawners, `worker_threads.Worker`, `fs.watch`/`watchFile`, `Bun` spawn/connect/serve/file entry points, and `bun:ffi` via `refuseFfi`.
- `prototypePolluted()` and `globalsPolluted()` compare current own-property descriptors against snapshots using the captured original descriptor/reflect helpers; any mismatch triggers restore plus lockdown, and pollution detected at settle sets `mediationViolated`, which is then thrown as a refusal to trust the fixer's edits.
- Timers, immediates, and microtasks scheduled outside the sandboxed runner set `deferredScheduled`; untracked handles, workers, watchers, sockets, and process listeners found by the sweeps are recorded, terminated or removed, and void trust in the `finally`.
- Post-fixer, any forbidden, symlink-crossing, transient, secret-shaped, or uncapturable changed file, or a truncated snapshot, routes to `restorePaths(...)` and `finish("UNRESOLVED", ...)`. A clean recheck finishes `RESOLVED` only after allowed writes are handled and a final stability snapshot shows no non-allowed changes; identical recurring errors finish `RECURRED`, an exhausted round budget finishes `UNRESOLVED`, and an environment gap finishes `ENV_GAP`.

## Connections

This excerpt depends on the injected `input.fixer`, `input.signal`, `check`, and `runner`, and on surrounding-loop helpers it does not define here: `snap`, `changedSince`, `restorePaths`, `restoreSet`, `releaseAndForget`, `classify`, `transition`, `finish`, `buildTrexCommentBody`, `buildTracesFor`, `redactSecrets`, `trexHostSecretValues`, and the `trexQuarantine*` path helpers. It patches or reads `nodeFs` and its promises API, `nodeHttp`, `nodeHttps`, `nodeNet`, `nodeDns`, `nodeDgram`, `nodeCp`, `nodeWorker`, `nodeModule`, `nodeTimers`, `process`, `globalThis`, and `Bun` when present. Its ledgers read `/proc/self/fd`, `/proc/self/io`, `/proc/self/maps`, `/proc/net/tcp*`, `/proc/net/udp*`, and `/proc/net/snmp` through captured original filesystem functions.

## Review notes

- Any new filesystem, network, timer, worker, or `Bun` surface reachable in-process must be added to the corresponding `patchMod` list, including the fresh-`createRequire` re-guarding branch and the `/promises` spellings, or it bypasses mediation entirely.
- Check restore ordering when touching snapshots: prototypes and module exports are snapshotted after the patches are installed, and `restorePrototypes()`/`restoreGlobals()` run before the `mediationRestore` callbacks re-point properties at their originals.
- Path decisions hinge on `resolveGuardPath` realpath-resolving the nearest existing ancestor; test in-cwd symlinks pointing outside, `~/` expansion, and the `/dev/null`, `/dev/std*`, `/usr/`, and executable-directory allowances.
- Several audit helpers catch exceptions and continue or return `false`/`null`, while other paths fail closed (uncaptured file contents, exceeded fragment deadline, truncated snapshots). Verify any new audit follows the intended side of that split.
- Detection thresholds are literal: `rchar`/`read_bytes` deltas above `driverReadBytes + 16384`, `syscr` above `driverSyscr + 512`, unattributed child usage above `0.0005` time or `3` context switches, and a 10-second fragment-audit deadline.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
