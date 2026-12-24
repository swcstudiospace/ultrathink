<!-- openwiki:v1 {"module":"src/ship/trex/loop (4/5)","sourcesHash":"0695efc21056ceb7bbd171dddbab827db80dab5bc638751f797db6d1e3d44609","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (4/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` contains the in-process fixer session mediation, post-session audits, and recheck decision logic that determines whether fixer edits can be trusted.

## Interface

No exported names are visible in this slice; all names are local closures and state inside the enclosing function. `patchMod(obj, key, fn)` installs a wrapper, marks it with `__trexMediation`, verifies assignment, and appends a restore callback to `mediationRestore`. Path helpers `resolveGuardPath`, `credPath`, `outsideCwdPath`, `homeOutsideCwd`, `writeOutsideCwd`, `fdOutsideGuard`, `handlePaths`, `handleLike`, `handleFd`, `handleOutsideRead` and `handleOutsideWrite` classify string paths, URLs, file descriptors, streams, and handle-like objects. Guards `guardFs`, `guardWrite`, `guardNet`, `guardFd` and `streamGuard` wrap filesystem, network, process, socket and stream operations. The slice invokes `input.fixer(fixerInput, { signal, runSandboxed })` and later invokes `runner(check.command, ...)` for the recheck.

## Contracts

Before the fixer runs, the code scrubs `process.env` with `buildSandboxEnv`, replaces `globalThis.fetch` with a rejecting stub, snapshots prototype/global/module descriptors, applies lockdowns where `canLock` permits, and records baselines for `/proc` network, I/O, timer, thread, maps and child-usage counters. Guarded reads and writes call `ensurePrototypesIntact()` first; detected prototype or global-binding changes set `mediationViolated` and trigger restore plus relock. Any set `mediationViolated`, attempted fetch, unattributed host pid, or deferred timer/process-listener registration after the session causes an error refusing trust in the fixer edits. `restoreMediation` runs at most once and restores mediated properties, prototypes, globals, `fetch`, and `process.env` in that order. After the fixer, forbidden files, symlink writes, transient directory tampering, secret-bearing edits, fragmented or aggregate secret matches, uncaptured non-directory files, deadline-exceeded fragmentation audits, or truncated snapshots lead to `restorePaths` and `UNRESOLVED`. A clean recheck reaches `RESOLVED` only after a further stability snapshot shows no disallowed writes.

## Connections

This slice depends on injected `input`, `runner`, `config.sandbox.envAllowlist`, snapshot/restore helpers (`snap`, `changedSince`, `restorePaths`, `releaseAndForget`), classification helpers (`classify`, `isForbiddenFixerFile`, `isAllowedRunWrite`, `isKeptArtifactPath`, `touchesSymlinkPath`, `transientDirTamperPaths`), secret helpers (`redactSecrets`, `trexHostSecretValues`, `hasSecretShape`), quarantine path helpers, and Node/Bun surfaces including `nodeFs`, `nodeHttp`, `nodeHttps`, `nodeNet`, `nodeDns`, `nodeDgram`, `nodeCp`, `nodeWorker`, `nodeModule`, `nodeTimers`, `node:async_hooks`, `process`, and `globalThis.Bun`.

## Review notes

Check that any new filesystem export is guarded on the main module, `fs.promises`, freshly required modules, prototypes, handles, and fd-based calls, for both source and destination arguments. Check that path classification still resolves symlinks through the nearest existing ancestor and preserves the shown exemptions for cwd, `/dev/null`, `/dev/std*`, `/usr/`, the executable directory, and write-side tmpdir use. Check that timer and `childprocess` exemptions still require both sandbox depth and a `sandbox.ts` stack frame. Check that new secret encodings are added to both whole-text and fragmented/decode-then-tile audits, with before-text suppression and deadline fail-closed behaviour intact.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
