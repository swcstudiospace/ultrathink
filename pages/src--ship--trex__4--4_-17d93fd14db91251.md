<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"ab87fb51c783de56881c31c8a1ced0c8722283d26519ee327c14ecb9cdcd706b","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` materialises a pinned-commit git worktree, verifies it before and during execution, runs commands inside it, and removes it afterwards.

## Interface

No `export` statement is visible in this part; the visible surface is the host object returned at the end, plus the internal helper `stageRecord(entry)`.

- `limits` — the limits object captured by the closure.
- `acquire(workdir, acquireOptions?)` — validates `workdir`, sweeps expired handles, picks a slot that is neither live nor in `pendingSlots`, resolves the repo root and `HEAD^{commit}` via `hostGit`, calls `materialiseWorktree`, requires `verifyPristine` to pass, then stores a `LiveHandle` and returns only its public fields (internal fields such as `source`, `pinnedSha`, `configFingerprint`, `inFlight` are stripped).
- `heartbeat(handle, heartbeatOptions?)` — revalidates via `liveValid`, recomputes `expiresAt`, re-arms every callback in `record.expiryRearm`, returns the public handle.
- `yield(handle)` — calls `release(handle, false)`.
- `run(handle, cmd, runOptions)` — async; validates `cmd`, `timeoutMs`, `maxBytes`, then spawns through the injected `spawn` with `cwd` set to the stored record's `workdir`.
- `kill(handle)`, `killAll()`, `liveHandles(now?)`, `whenIdle()` — abort/release live records, report live count after `sweep`, and drain `pendingRemovals` respectively.
- Internal: `verifyPristine`, `materialiseWorktree` tail, `cleanPlantedConfig`, `removeWorktree`, `scheduleRemoval`, `releaseRecord`, `release`, `liveValid`, `sweep`, and mode/source helpers `exactMode`, `expectedLeafMode`, `sourceLeafIntact`, `sourceLinkIntact`, `sourceLeafDescriptor`, `sourceFileIntact`, `sourceLinkMatchesPin`.

## Contracts

- Materialisation writes regular files with `O_WRONLY|O_CREAT|O_EXCL` at `0o600`, then `fchmodSync` to `0o755` for mode `100755` else `0o644`; directories and gitlinks (mode `160000`) are pinned to `0o755`. A missing blob throws `missing blob <​oid> for <​path>`; a symlink whose target fails `symlinkTargetResolvesContained` throws. The index is built from a scratch `index-info-<​uuid>` file via `hostGit update-index -z --index-info`; on error the admin dir and scratch dir are removed and the error is rethrown.
- `verifyPristine(dir, sha, sourceRoot, knownPlants?)` returns `false` rather than throwing for every mismatch it checks: `.git` file shape and its `gitdir`/`commondir`/`HEAD` targets, `HEAD` equal to `sha`, config and common-inputs baselines unchanged, `plantedAncestor` absent, tree entries passing `isSafeTreePath` and `unsupportedAttrReason`, `ls-files --stage` matching mode/OID/stage `0` for every entry, `ls-files -v` entries all flagged `H`, directory set equal to the expected ancestor set, leaves equal in count, type, exact mode and owner (`exactMode` requires `(mode & 0o7777)` equal and `uid === process.getuid()` when `getuid` exists), and blob content hashes equal across three passes including a final `lstat` stamp (`dev:ino:mode:size:mtimeNs:ctimeNs`) comparison. Any exception inside it also yields `false`.
- `acquire` throws `SandboxError` with codes `bad-limits`, `no-slots` (with a retry-after derived from expiries), `transport`, and `filter`. It refuses a source in `sharedBrickedSources`, a `HEAD` not matching `expectedHeadSha` when set, or a `HEAD` differing from the `pinnedHeads` entry for that source. In anchored mode every source leaf must already match its blob or `link:<​target>` descriptor before pinning.
- `liveValid` throws `unknown-handle` for slot/token mismatch or a killed record, and `expired` (after releasing with abort) when `now >= expiresAt`.
- `run` throws `bad-command` for an empty/non-string command, non-positive `timeoutMs`, or non-positive-integer `maxBytes`. If fingerprints, `pinnedGitEnv`, config snapshot, index stamp/digest, `verifyPristine`, or ancestor/source-plant checks fail before or after the spawn, it deletes the live record, calls `releaseRecord(record, true)`, and throws `transport`. On success it returns `exitCode: null` when the controller was aborted, otherwise `result.code`, with `stdout`/`stderr` truncated to `maxBytes` when supplied.
- `cleanPlantedConfig` computes excess dangerous config entries as a multiset of `(key, value)` pairs over the acquire baseline, strips only excess lines from the common config, `config.worktree`, per-worktree configs and their includes, restores or deletes `info/attributes` according to `infoAttrsBaseline`, and throws `SandboxError("transport", ...)` when the common dir is unresolvable, excess remains, a file was unscanned, or entries sat behind a symlinked include.
- `removeWorktree` throws if the directory still exists after `worktree remove`/`rmSync` fallback, or if any recorded failure occurred, including `HEAD` no longer resolving to `record.pinnedSha`. `scheduleRemoval` is a no-op when `removalScheduled` is already set; with runs in flight it defers removal until `pendingRuns` settle and holds the slot in `pendingSlots`. `whenIdle` throws one aggregated `transport` error from `removalFailures` and clears them.

## Connections

This part calls filesystem primitives (`mkdirSync`, `chmodSync`, `openSync`, `writeSync`, `fstatSync`, `lstatSync`, `realpathSync`, `readlinkSync`, `symlinkSync`, `readdirSync`, `rmSync`, `mkdtempSync`) and closure-provided helpers whose definitions are outside this part: `hostGit`, `hostGitRecords`, `fetchBlobToFile`, `streamConvertedBlob`, `readLimitedTextFd`, `listTree`, `treeAttrs`, `hashFile`, `configSnapshot`, `dangerousConfigSnapshot`, `collectConfigIncludes`, `commonInputsSnapshot`, `anchoredCommonInputsInert`, `commonDirFor`, `plantedAncestor`, `cleanPlantedAncestors`, `driverSnapshot`, `driverOverrides`, `pinnedGitEnv`, `trustedConfigPairs`, `trustedRunEnv`, `makeTrustedHome`, `disposeTrustedHome`, `fingerprintPaths`, `fingerprintsUnchanged`, `indexDigest`, `indexStampFor`, `resolveCommandFiles`, and `spawn`. Shared closure state includes `live`, `pendingSlots`, `pendingRemovals`, `removalFailures`, `pinnedHeads`, `pinnedSourceLeaves`, `sharedPinnedCommonInputs`, `sharedBrickedSources`, `commandPins`, `tempRoot`, `runId`, and `expectedHeadSha`.

## Review notes

- Check any change to mode constants against all three consumers: materialisation, `expectedLeafMode`/`exactMode` in `verifyPristine`, and the walk's rejection of modes other than `0o644`/`0o755`/`0o777`.
- `verifyPristine` repeats its checks deliberately; removing a later pass, the `dirModesUnchanged` comparison, or the final stamp recheck weakens detection of changes made during earlier passes.
- Pinning order matters: source leaves and command files are captured before `hostGit` calls in `run`, and new command pins are only committed after the pre-spawn gate passes. Moving a capture later re-baselines whatever is present then.
- In `cleanPlantedConfig`, excess is a `(key, value)` multiset, not a key set; a change to key-only matching would strip legitimate baseline lines sharing a key.
- Removal is asynchronous once runs are in flight; changes to `scheduleRemoval`, `pendingSlots`, or `whenIdle` must keep the slot occupied until removal and failure recording have both settled.
- The expiry timer uses a generation counter and re-arms from `heartbeat`; changes there affect whether a shortened lease aborts an in-flight run.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
