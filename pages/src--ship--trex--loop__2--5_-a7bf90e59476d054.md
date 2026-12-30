<!-- openwiki:v1 {"module":"src/ship/trex/loop (2/5)","sourcesHash":"8f6c99103282fffdac4c9f599d172ff33cf472e64458819a7428106f66d14a7e","sourceSha":"99ee50fd6899a86109cee3618d99a98d81961955","sources":["src/ship/trex/loop/loop.ts"]} -->
# src/ship/trex/loop (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/loop/loop.ts` defines the TREX loop's data types and the host-side quarantine, persistence, git-surface, secret-harvest, and process/thread tracking helpers used around fixer sessions.

## Interface

- `TrexLoopArtefact` and `TrexLoopInput` in `src/ship/trex/loop/loop.ts`: the per-run record and caller-supplied seams. Fields include `outcome`, `transitions`, `rounds`, `errors`, `findings`, `gateContribution`, `roundsConsumed`, `roundBudget`, and optional `comment`, `kbContext`, and `hasUnrestoredPaths`; inputs include `config`, `repo`, `cwd`, and optional `runner`, `fixer`, `kbAccess`, `codeblocks`, `artifactChecker`, `roundBudget`, `now`, `signal`, `hostSecretValues`, and `readHostNetFile`. No caller of the main loop is shown in this part.
- Quarantine exports: `writeTrexQuarantineMarker(cwd)`, `clearTrexQuarantineMarker(cwd)`, `trexQuarantineMarkerExists(cwd)`, and `trexRevalidateQuarantine(cwd)`. Within this part, `trexRevalidateQuarantine` calls `clearTrexQuarantineMarker`.
- Persistent-layer exports: `trexPersistentLayerIntactFor(cwd)`, `trexEnsurePersistentLayerFor(cwd)`, `trexFinishDigestUnavailableFor(cwd)`, `trexFinishTreeDigestFor(cwd)`, and `trexFixerWindowSeenFor(cwd)`.
- Process/thread exports: `trexNativeTaskCount()`, `trexDriverThreadsClean()`, and `killSurvivingTrexFixerProcesses()`. The last delegates to an internal kill routine when a before-set exists.
- Git/secret exports: `trexHostSecretValues(cwd)`, `trexGitSurfaceDigest(cwd)`, `trexGitConfigOverrideArgs(cwd)`, `trexValidatedRemoteUrls(cwd)`, `trexExpectedRemoteUrl(repo)`, `trexRemoteUrlMatchesRepo(url, repo)`, and `trexTreeDigest(cwd)`. In this part, `trexGitConfigOverrideArgs` is used for internal `git status` and `git show` calls, and `trexTreeDigest` is used by the internal current-artefact digest helper.

## Contracts

- `TREX_VACUITY_CAVEAT` is a constant string carried as `TrexLoopArtefact.vacuityCaveat`; `kind` is fixed to `trex-loop-run` and `version` to `1` in the type.
- Quarantine markers use JSON with `v: 1`, `cwdHash`, `reason`, `at`, and `mac`; validation checks file shape, size, ownership, mode `0o600` where required, non-symlink status, age within `TREX_QUARANTINE_TTL_MS` with `-300_000` ms lower tolerance, and HMAC equality using `timingSafeEqual`. `trexQuarantineMarkerExists` also treats some present-but-unvalidated anchors as quarantine when keyring or journal corroboration exists.
- `writeTrexQuarantineMarker` writes independently to multiple locations, with per-location `try/catch`, so one failed anchor does not stop the others. `clearTrexQuarantineMarker` deletes the enumerated marker and per-cwd secret paths, removes only that cwd's journal lines, and removes its `.git/config` section; it does not delete every persistent record kind.
- Persistent records are wrapped as `{v: 1, payload, mac}` and read only from non-symlink, same-uid, `0o600`, size-bounded files whose MAC matches. `persistentRecordInvalid` returns true when a record or mirror exists but no valid record reads, or when a keyring anchor survives without files. `trexPersistentLayerIntactFor` requires three equal secret copies; zero or partial copies return false. `trexEnsurePersistentLayerFor` returns false when any listed marker, record, journal hash trace, genesis anchor, or non-excluded dirty git path is present.
- Snapshot constants bound capture: `SNAPSHOT_MAX_FILE_BYTES` and `SNAPSHOT_MAX_CAPTURE_FILE_BYTES` are 16 MiB, `SNAPSHOT_MAX_CAPTURE_TOTAL_BYTES` is 64 MiB, `SNAPSHOT_MAX_ENTRIES` is 200,000, `SNAPSHOT_MAX_DEPTH` is 64, `SNAPSHOT_MAX_TOTAL_BYTES` and `SNAPSHOT_MAX_SPOOL_TOTAL_BYTES` are 1 GiB, and `SNAPSHOT_DEADLINE_MS` is 30,000.
- `isTestHarnessFile` is internal and classifies paths by directory segments, basenames, config-name patterns, extension patterns, and delimited words after backslash conversion and camelCase splitting.
- `trexGitConfigOverrideArgs` always emits fixed `-c` overrides, then adds per-key overrides derived from the resolved config surface and from `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` environment entries. `trexGitSurfaceDigest` returns `null` when `cwd` has no usable `.git`; `resolveGitConfigSurface` returns `undefined` in that case.
- `trexDriverThreadsClean` captures baselines once for native task IDs, JS timer handles, POSIX timer IDs, timerfd count, and caught-signal mask, then returns false when a later value is outside the baseline. `trexNativeTaskCount` returns `undefined` when the foreign set is empty.
- Many helpers fail by returning `null`, `false`, `undefined`, an empty map, or by skipping an unreadable entry rather than throwing.

## Connections

- Node builtins used here: `node:crypto`, `node:fs`, `node:os`, `node:child_process`, and `node:path`, plus namespace imports of `node:fs`, `node:http`, `node:https`, `node:net`, `node:dns`, `node:child_process`, `node:module`, `node:worker_threads`, `node:dgram`, and `node:timers`. Several namespace imports have no use shown in this part.
- Project imports: `redactSecrets` and `hasSecretShape` from `src/redact.ts`; `refuseFfi` from `src/ship/trex/loop/ffi-gate.ts`; `SAFE_DIFF_FLAGS` from `src/ship/git-safe-diff.ts`; config, error, sandbox, comment, fixer, scoring, and KB-access types/helpers from sibling files in `src/ship/trex/loop/`.
- External programs invoked with `spawnSync`: `keyctl` for keyring anchors and `git` for status/show operations.

## Review notes

- Check any change to secret corroboration, marker locations, TTL/skew, mode/uid checks, or mirror handling against both write and validation paths; they are deliberately redundant and asymmetric.
- Check changes to `trexDigestExcludedPath`, anchor-parent handling, and git-surface fingerprinting for paths that could enter or leave the digest unintentionally.
- Check `trexGitConfigOverrideArgs` against every dangerous-key branch: generic overrides, resolved entries, environment entries, and URL-rewrite counters must stay consistent.
- Check baseline capture in `trexEnsureNativeTaskBaseline`: baselines are process-global and set only when still `undefined`.
- Check pid ownership changes against `fixerOwnedPids`, `sanctionedPids`, start-time matching, ancestor exclusion, and the unattributed-evidence path; stale pid records are pruned by start-time mismatch in the kill routine shown.
- Check `isTestHarnessFile` changes with both harness names and ordinary source names, because matching is heuristic by segments, basenames, and words.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/loop.ts`
