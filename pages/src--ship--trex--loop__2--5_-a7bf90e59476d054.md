<!-- openwiki:v1 {"module":"src/ship/trex/loop (2/5)","sourcesHash":"adc8129535be6c4ba0c420b0f80f5b3e720d88944ec2da4a97d5d742ad8b92a9","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/trex/loop/loop.ts` (part 1) defines the TREX loop's run artefact and input types, together with quarantine, persistent-state, secret-harvest, git-surface, tree-digest, and process/thread auditing helpers.

## Interface

Exported types are `TrexLoopArtefact` and `TrexLoopInput` in `src/ship/trex/loop/loop.ts`. `TrexLoopArtefact` records outcome, transitions, rounds, errors, findings, gate contribution, labels, optional comment and fixer data, budget consumption, and sandbox limits. `TrexLoopInput` supplies config, repository, working directory, and optional runner, fixer, code-block, artefact-checker, clock, abort-signal, secret-source, and network-file seams.

Exported quarantine functions are `writeTrexQuarantineMarker`, `clearTrexQuarantineMarker`, and `trexQuarantineMarkerExists`. Persistent-layer functions are `trexPersistentLayerIntactFor` and `trexEnsurePersistentLayerFor`. Exported audit helpers include `trexFinishDigestUnavailableFor`, `trexFinishTreeDigestFor`, `trexFixerWindowSeenFor`, `killSurvivingTrexFixerProcesses`, `trexNativeTaskCount`, `trexDriverThreadsClean`, and `trexRevalidateQuarantine`. Git and digest exports are `trexHostSecretValues`, `trexGitSurfaceDigest`, `trexGitConfigOverrideArgs`, `trexValidatedRemoteUrls`, `trexExpectedRemoteUrl`, `trexRemoteUrlMatchesRepo`, and `trexTreeDigest`. External callers are not shown in this part; visible internal callers include `trexRevalidateQuarantine`, which calls the quarantine, thread-cleanliness, digest, and clear functions.

## Contracts

Quarantine markers contain version, cwd hash, reason, timestamp, and an HMAC. Validation checks file type, symlink status, size, owner, mode, timestamp age, and MAC across state, temporary, cache, configuration, data, runtime, parent, `.git`, and kernel-keyring locations. Markers expire after seven days, with five minutes of future-clock tolerance. Marker writing is best-effort across its anchors, while unauthenticated shaped anchors can still produce quarantine when keyring or journal corroboration exists.

Persistent records use envelopes with payloads and HMACs, mirrored across state, cache, and data locations. `trexPersistentLayerIntactFor` requires all three persistent-secret copies to be present and equal and rejects present-but-invalid finish-digest, digest-unavailable, fixer-window, and unattributed records. `trexEnsurePersistentLayerFor` refuses to mint a new layer when earlier markers, records, journal entries, genesis anchors, or non-excluded working-tree changes remain.

`isTestHarnessFile` classifies paths using directory names, basenames, configuration-file patterns, extensions, and delimited words. Tree snapshot constants limit file size, aggregate capture, entry count, depth, total size, and snapshot duration. `trexGitConfigOverrideArgs` emits `-c` overrides for hooks, pager, credential helpers, SSH, proxy, editor, protocol, merge, and related configuration, plus counter-rewrites for resolved URL rewrites. `trexTreeDigest` combines sorted tree fingerprints with git-surface fingerprints, excluding only the exact listed driver-owned `.git` paths and reducing anchor-parent directories to their mode. Thread checks compare current foreign thread IDs, timer handles, POSIX timers, timer-fd count, and caught-signal mask against baselines captured once in the process.

## Connections

This part imports Node cryptographic, filesystem, operating-system, child-process, path, HTTP, HTTPS, network, DNS, module, worker, datagram, and timer APIs. Local imports are `src/redact.ts`, `src/ship/trex/loop/ffi-gate.ts`, `src/ship/git-safe-diff.ts`, and sibling `config.ts`, `errors.ts`, `sandbox.ts`, `comment.ts`, `fixer.ts`, and `scoring.ts` modules. It also invokes `git`, `keyctl`, `/proc`, credential files under the user's home, XDG directories, temporary directories, and files inside the audited checkout's `.git` directory.

## Review notes

Check whether additions to the quarantine anchor set are reflected consistently in writing, validation, and clearing, including mode, ownership, symlink, and timestamp checks. Review any change to secret corroboration, because several branches treat missing, divergent, or unauthenticated copies differently. Exercise harness classification with camel-case, separator-delimited, and ordinary production filenames. Verify git-config parsing for includes, quoted values, environment-supplied entries, linked worktrees, URL rewrites, hooks, and external programs. Check that digest exclusions remain exact-path-only, baselines remain process- and cwd-scoped where required, and new threads or timers are not silently absorbed into the initial baselines.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
