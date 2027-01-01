<!-- openwiki:v1 {"module":"src/ship/trex (2/4)","sourcesHash":"a433aa660c704ae982c00e5edb520403568ccaa3e614a3667ebaa0722665b7bd","sourceSha":"ebfca923a414f9911faf6ab109e50e43282eb2a2","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` defines host creation, trust pinning, environment construction, and filesystem and configuration fingerprinting for a child-process sandbox host.

## Interface

- `RunnerHostOptions` in `src/ship/trex/runner-host.ts`: optional `limits`, `tempRoot`, `runId`, `env`, `spawn`, and `expectedHeadSha` inputs.
- `RunnerSandboxHost`: extends `SandboxHost` from `src/ship/trex/host.ts` and adds `whenIdle(): Promise<​void>`.
- `createRunnerSandboxHost(options = {})`: validates the options, resolves `tempRoot`, establishes interpreter and git pins, and returns a `RunnerSandboxHost`.
- No call site for these exports is shown in this part.

## Contracts

- Creation throws `SandboxError` with `bad-limits` for a non-positive-integer `slots`, non-finite or non-positive `leaseMs`, a non-function `spawn`, a malformed `expectedHeadSha` (not 40–64 lowercase hex characters), or an empty `tempRoot`.
- Creation throws `SandboxError` with `transport` when the host interpreter is same-UID-writable, cannot be fingerprinted, or differs from a previously pinned fingerprint; fingerprints written during a failed attempt are removed.
- `resolveCheckedNow` throws `bad-clock` for a non-finite clock value; `checkedLease` throws `bad-limits` for a non-finite or non-positive lease.
- Module-level maps and sets (`sharedPinnedHeads`, `sharedPinnedSourceLeaves`, `sharedCommandPins`, `sharedBrickedSources`, `sharedPinnedCommonInputs`) are shared across host instances in the same process.
- `sanitiseRunId` replaces characters outside `[A-Za-z0-9._-]` with `-`, strips leading dots, and falls back to `"local"`. `truncateByBytes` floors `maxBytes` and truncates without splitting a UTF-8 character.
- `trustedConfigPairs` returns `null` for a malformed driver override rather than constructing config pairs. `pinnedGitEnv`, `fingerprintPaths`, `resolveCommandFiles`, `streamConfigNames`, `dangerousConfigSnapshot`, `configSnapshot`, and `commonInputsSnapshot` likewise return `null` on unresolved, oversized, unreadable, or overflowing inputs; `indexDigest` returns `"absent"` or a `bad:` digest for missing or malformed indexes.
- Fingerprint stamps combine device, inode, mode, size, `mtimeNs`, and `ctimeNs`, plus symlink target data where applicable.

## Connections

- Node built-ins: `spawnSync` from `node:child_process`; `createHash` and `randomUUID` from `node:crypto`; filesystem functions from `node:fs`; `devNull` and `tmpdir` from `node:os`; path functions from `node:path`.
- `escapeRegExp`, `fillExportStars`, and `fillPathStar` from `src/pattern-text.ts`.
- `ChildResult` and `runChild` from `src/resilience/child.ts`; `SandboxError` and the sandbox types from `src/ship/trex/host.ts`.

## Review notes

- Check changes to the process-global pin maps for cross-instance effects, including rollback on failed host creation and the anchored-mode path that calls `resolveTrustedGit(true)`.
- Check every new environment variable against the allowlists in `sanitisedEnv` and `trustedRunEnv`, and every new trusted-path or git candidate against the per-use writability and ownership checks in `currentTrustedPath` and `resolveTrustedGit`.
- Check new file reads for bounded, file-descriptor-based access (`readBoundedBuffer`, `readBoundedText`) and for preservation of the size caps used for config, index, and script scanning.
- Check changes to `resolveCommandFiles`, `hasUnpinnedDynamicLoad`, `loadTargets`, and `childPrograms` for paths that set `overflow` and therefore return `null` instead of a partial file list.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
