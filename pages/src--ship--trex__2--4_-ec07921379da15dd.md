<!-- openwiki:v1 {"module":"src/ship/trex (2/4)","sourcesHash":"849955fbe82bbe07af0bf7c3d281b71d6ca23cc6621bf18b4699c4e9285e5d3d","sourceSha":"55af30c72bfabeeb66a6c4b3f66ec0622bdb6970","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` defines factory-time validation, trusted-executable pinning, and filesystem and git-configuration fingerprint helpers for a runner-backed sandbox host.

## Interface

Exported names in this part are `RunnerHostOptions`, `RunnerSandboxHost`, and `createRunnerSandboxHost(options = {})` in `src/ship/trex/runner-host.ts`. `RunnerSandboxHost` extends `SandboxHost` from `src/ship/trex/host.ts` and adds `whenIdle(): Promise<​void>`. `RunnerHostOptions` carries `limits`, `tempRoot`, `runId`, `env`, `spawn`, and `expectedHeadSha`. No caller of these exports is shown in this part; internal helpers such as `resolveTrustedGit`, `sanitisedEnv`, `trustedRunEnv`, `resolveCommandFiles`, and `fingerprintPaths` are not exported.

## Contracts

`createRunnerSandboxHost` throws `SandboxError` with code `bad-limits` when `limits.slots` is not a positive integer, when the resolved lease is not finite and greater than zero, when a supplied `spawn` is not a function, when `expectedHeadSha` does not match `/^[0-9a-f]{40,64}$/`, or when `tempRoot` is empty. It throws `transport` when the host interpreter is same-uid-writable, cannot be fingerprinted, or differs from a previously pinned stamp, and rolls back stamps written by the failed attempt. `resolveCheckedNow` throws `bad-clock` for a non-finite clock value. Several helpers return `null` rather than throwing, including `streamConfigNames` on spawn failure or output over 10 MiB, `dangerousConfigSnapshot` and `configSnapshot` on a failed listing, `commonInputsSnapshot` on oversized or non-file inputs, and `resolveCommandFiles` when the executable cannot be resolved or scanning sets its overflow flag. `truncateByBytes` floors a fractional byte limit and backs off UTF-8 continuation bytes. Process-global maps `sharedPinnedHeads`, `sharedPinnedSourceLeaves`, `sharedCommandPins`, `sharedBrickedSources`, and `sharedPinnedCommonInputs` are shared across host instances in this part.

## Connections

This part imports `spawnSync` from `node:child_process`, hashing and UUID functions from `node:crypto`, filesystem functions from `node:fs`, `devNull` and `tmpdir` from `node:os`, and path helpers from `node:path`. It imports `escapeRegExp`, `fillExportStars`, and `fillPathStar` from `../../pattern-text.ts`, `runChild` and `ChildResult` from `../../resilience/child.ts`, and `SandboxError` plus sandbox types from `src/ship/trex/host.ts`. `RunnerSpawn` defaults to calling `runChild`.

## Review notes

Check changes to the shared pin maps for cross-instance effects, since pins are not scoped to one host closure. Check the writable and owner checks in `sameUidWritableDir`, `writableByNonOwner`, `nonOwnerWritableDir`, `sameUidWritableFile`, and `ownerIsSameUid` together with `resolveTrustedGit`, because resolution, symlink handling, and first-pin eligibility interact. Check allowlists in `sanitisedEnv` and `trustedRunEnv` against any new environment key a spawn needs. Check bounded reads in `readBoundedBuffer`, `readBoundedText`, and `emptyTreeForCwd` for size limits and error handling. In `resolveCommandFiles`, check the overflow paths for dynamic loads, inline `-e` code, directory arguments, package and tsconfig resolution, and bare specifiers, and check `fingerprintStampOf` and `indexDigest` for fields included or excluded from a stamp.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
