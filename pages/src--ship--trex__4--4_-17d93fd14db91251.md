<!-- openwiki:v1 {"module":"src/ship/trex (4/4)","sourcesHash":"9ee22719442e65014a1cde05057f91e36eb019395a0c2f58587fca9fb2d7a8ac","sourceSha":"55af30c72bfabeeb66a6c4b3f66ec0622bdb6970","sources":["src/ship/trex/runner-host.ts","src/ship/trex/runner-provenance.ts"]} -->
# src/ship/trex (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements a pinned git-worktree runner host and a GitHub-API-backed provenance verifier for deciding whether reviewed code may execute.

## Interface

`src/ship/trex/runner-host.ts` is shown only in part 3 of 3, so only that part is described. The object returned by the visible factory exposes `limits`, `acquire(workdir, acquireOptions)`, `heartbeat(handle, heartbeatOptions)`, `yield(handle)`, `run(handle, cmd, runOptions)`, `kill(handle)`, `killAll()`, `liveHandles(now)`, and `whenIdle()`. `acquire`, `heartbeat`, and `run` return public copies with internal fields removed. Non-exported helpers in this part include `verifyPristine`, `cleanPlantedConfig`, `removeWorktree`, `scheduleRemoval`, `release`, `liveValid`, `sweep`, `sourceLeafDescriptor`, `sourceFileIntact`, and `sourceLinkMatchesPin`. The file-level `stageRecord(entry)` formats an entry as `` `${mode} ${oid} 0\t${path}` ``. No external caller of the returned object is shown.

`src/ship/trex/runner-provenance.ts` exports `parseGitHubRemoteUrl(url)`, `createRunnerProvenanceVerifier(seams)`, `defaultVerifyRunnerProvenance`, and the types `RunnerProvenanceOk`, `RunnerProvenanceVerdict`, `VerifyRunnerProvenance`, and `RunnerProvenanceSeams`. The verifier is `async (env) => RunnerProvenanceVerdict`; a successful verdict carries `recheckTree()`, which re-runs only the driver-tree check and returns a detail string or `undefined`.

## Contracts

In `src/ship/trex/runner-host.ts`, `acquire` rejects an empty `workdir` with `SandboxError("bad-limits")`, resolves the source via `git rev-parse --show-toplevel`, and requires HEAD to match `/^[0-9a-f]{40,64}$/`. It enforces `expectedHeadSha` when set, otherwise a per-source pin in `pinnedHeads`; a moved HEAD is a `transport` error. `verifyPristine(dir, sha, sourceRoot, knownPlants?, trackedOnly=false)` returns `false`, never throws outwardly, when the `.git` file, admin directory, `commondir`, HEAD, index stage records, `ls-files -v` flags, tree entries, file digests, modes, symlink targets, gitlink emptiness, config snapshot, common-inputs snapshot, or ancestors mismatch; its scratch directory is removed in `finally`. With `trackedOnly=true`, untracked paths that are neither pinned entries nor implied directories are skipped without counting, recording, or descending. `acquire` uses strict mode; `run` uses `trackedOnly` only when `record.completedJudgedRun` is already true; the post-run judgement always uses `trackedOnly=true` and sets `completedJudgedRun` only after passing.

`run` rejects a non-array, empty, or non-string-part command and a non-finite or non-positive `timeoutMs` with `bad-command`, and a non-positive-integer `maxBytes` likewise. `liveValid` throws `unknown-handle` for slot/token mismatch or a killed record, and `expired` after deleting and releasing an expired record. Any tamper condition in `run` — changed command or tamper fingerprints, changed config, planted ancestors, bad index stamp or digest, failed pristine check — deletes the live record, calls `releaseRecord(record, true)`, and throws `transport` instead of returning the child result. A killed run that passes all checks returns `exitCode: null`. `kill` is a silent no-op on token mismatch; `release` returns `false` in that case. `whenIdle` drains `pendingRemovals` and rethrows recorded removal failures as one `transport` error.

In `src/ship/trex/runner-provenance.ts`, every missing coordinate, malformed `REPO` or `PR_NUMBER`, missing `GH_TOKEN`, unreadable or non-GitHub `remote.origin.url`, owner mismatch, API failure, or tree failure returns `{ ok: false, reason }`. `treeProblem` requires an inside-work-tree tree whose HEAD and `HEAD^{tree}` equal the API-resolved values, empty `status --porcelain`, every `ls-files -v` line starting with `H `, no replace refs, no dangerous local config keys, and empty `info/attributes` and `info/grafts` when present. Success additionally requires the API PR object's `head.repo.full_name` and `base.repo.full_name` to equal `REPO`.

## Connections

`src/ship/trex/runner-host.ts` (part 3) uses Node `fs` synchronous APIs, `createHash`, `mkdtempSync`, and a `spawn` function, plus helpers not defined in this part: `hostGit`, `hostGitRecords`, `listTree`, `treeAttrs`, `hashFile`, `fetchBlobToFile`, `streamConvertedBlob`, `configSnapshot`, `commonInputsSnapshot`, `plantedAncestor`, `driverSnapshot`, `materialiseWorktree`, `pinnedGitEnv`, `trustedRunEnv`, `makeTrustedHome`, and others. Shared mutable state in this part includes `pinnedHeads`, `pinnedSourceLeaves`, `sharedPinnedCommonInputs`, `sharedBrickedSources`, `commandPins`, `live`, `pendingSlots`, `pendingRemovals`, and `removalFailures`.

`src/ship/trex/runner-provenance.ts` imports `spawnSync` from `node:child_process`, `existsSync`/`readFileSync` from `node:fs`, path and URL helpers, and `isRecord` from `../../shared.ts`. Its default git seam runs `git` with a 30-second timeout and 10 MiB buffer; its default fetch seam calls `[link removed]` with a bearer token and a 15-second `AbortSignal.timeout`.

## Review notes

When `src/ship/trex/runner-host.ts` changes, check that pin maps are keyed by canonicalised source root, that new command pins are committed only after the pre-spawn gate, that every tamper path burns the handle, and that removal is deferred until `pendingRuns` settle while `removalScheduled` prevents double scheduling. Check the `100664` to `100644` stage normalisation and the multiset comparisons for both passes and the final pass. Check that expiry timers are re-armed on `heartbeat` and cleared on settle.

When `src/ship/trex/runner-provenance.ts` changes, check `sanitisedGitEnv` still strips `GIT_DIR`, `GIT_WORK_TREE`, config, and askpass variables and pins config to the null device, that `parseGitHubRemoteUrl` rejects `.`/`..` components and non-GitHub hosts, and that the driver repository is derived from the tree's own `origin` while `REPO` is used only for owner comparison and the PR lookup.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
- `src/ship/trex/runner-provenance.ts`
