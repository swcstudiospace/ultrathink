<!-- openwiki:v1 {"module":"src/ship/trex/loop (2/5)","sourcesHash":"4f9b1f0c4b6c075d7ad664b4717662b302dbe54b8039c0cb1d05d3c167e4cd27","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` defines the loop's artefact and input types plus quarantine, persistent-state, git-surface, credential-harvest, and process/thread audit helpers.

## Interface

Exported types in `src/ship/trex/loop/loop.ts` are `TrexLoopArtefact` and `TrexLoopInput`; internal types include `TrexLoopState`, `TrexLoopOutcome`, `TrexTransition`, `TrexRoundRecord`, and `CheckClassification`. Exported functions visible here are `writeTrexQuarantineMarker`, `clearTrexQuarantineMarker`, `trexQuarantineMarkerExists`, `trexPersistentLayerIntactFor`, `trexEnsurePersistentLayerFor`, `trexNativeTaskCount`, `trexDriverThreadsClean`, `trexRevalidateQuarantine`, `trexFinishTreeDigestFor`, `trexFinishDigestUnavailableFor`, `killSurvivingTrexFixerProcesses`, `trexHostSecretValues`, `trexGitSurfaceDigest`, `trexGitConfigOverrideArgs`, `trexValidatedRemoteUrls`, `trexExpectedRemoteUrl`, `trexRemoteUrlMatchesRepo`, `trexTreeDigest`, and `trexFixerWindowSeenFor`. No external call sites are shown in this part; internal callers include `trexRevalidateQuarantine` calling `trexQuarantineMarkerExists`, `trexDriverThreadsClean`, `trexFinishTreeDigestFor`, `trexFinishDigestUnavailableFor`, and `clearTrexQuarantineMarker`. No main loop entry-point function is shown in this part.

## Contracts

`TrexLoopArtefact` is fixed to `kind: "trex-loop-run"` and `version: 1`, with outcome, transitions, rounds, errors, findings, `gateContribution`, labels, `roundsConsumed`, `roundBudget`, and sandbox allowlists/timeout/memory fields. `isTestHarnessFile` classifies by directory segments, basenames, delimited words, camelCase splitting, and regexes for test/spec/fixture/snapshot/mock/setup and config-like names. Quarantine markers use HMAC-SHA256 over cwd hash, timestamp, and `TREX_QUARANTINE_REASON`, with a 7-day TTL and -300,000 ms lower age bound in validation paths; marker validation checks file type, size, uid, mode `0600`, no symlink, JSON shape, and `timingSafeEqual` MAC comparison. `trexPersistentLayerIntactFor` returns false unless all three persistent secret copies are present, strictly readable, and equal, and no checked persistent record is present-but-invalid. `trexEnsurePersistentLayerFor` returns false when any secret copy, raw marker/record/journal trace, quarantine anchor, invalid record, genesis anchor, or non-excluded git-dirty path is present. `trexDriverThreadsClean` compares current thread IDs, timer handles, POSIX timer IDs, timerfd count, and caught-signal mask against first-entry baselines. `trexGitConfigOverrideArgs` returns `-c` overrides for listed git keys and per-key values derived from the resolved config surface. `trexRemoteUrlMatchesRepo` accepts only slugs matching `owner/repo` after URL parsing/normalisation shown in the code.

## Connections

`src/ship/trex/loop/loop.ts` imports from `src/redact.ts`, `src/ship/trex/loop/ffi-gate.ts`, `src/ship/git-safe-diff.ts`, `src/ship/trex/loop/config.ts`, `src/ship/trex/loop/errors.ts`, `src/ship/trex/loop/sandbox.ts`, `src/ship/trex/loop/comment.ts`, `src/ship/trex/loop/fixer.ts`, and `src/ship/trex/loop/scoring.ts`. It also uses Node builtins `node:crypto`, `node:fs`, `node:os`, `node:child_process`, `node:path`, and namespace imports of `node:fs`, `node:http`, `node:https`, `node:net`, `node:dns`, `node:child_process`, `node:module`, `node:worker_threads`, `node:dgram`, and `node:timers`. It reads `/proc`, `/etc/passwd`, git config files, XDG state/cache/data/config locations, `tmpdir()`, `homedir()`, and invokes `keyctl` and `git` via `spawnSync`.

## Review notes

Check changes to secret corroboration, symlink/uid/mode checks, TTL/skew bounds, and anchor lists in the quarantine and persistent-record code, because several paths return true/false on absence, invalid presence, or mirror disagreement. Check `trexDigestExcludedPath` and `digestSnapshot` together so driver-owned `.git` anchors remain excluded without excluding checkout files. Check `isTestHarnessFile` for both missed harness names and production files matched by directory, basename, or word rules. Check `/proc`-absent behaviour in `snapshotLivePids`, `trexNativeTaskIds`, `trexPosixTimerIds`, `trexTimerFdCount`, and `trexCaughtSignalMask`, and check that `keyctl` failure leaves file/journal anchors as the only evidence.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
