<!-- openwiki:v1 {"module":"src/ship/trex (2/4)","sourcesHash":"f8cf2ad007bc0464498e398b09b8a6d705e7fdb3143b058ca53e5feb2bb7face","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` provides the creation-time validation, trusted-executable pinning, git-environment sanitisation, and code/config fingerprinting used by a runner-backed `SandboxHost` implementation.

## Interface

Exported names in this part are `RunnerHostOptions`, `RunnerSandboxHost`, and `createRunnerSandboxHost(options = {})`.

`RunnerHostOptions` carries optional `limits`, `tempRoot`, `runId`, `env`, `spawn`, and `expectedHeadSha`. `RunnerSandboxHost` extends `SandboxHost` from `src/ship/trex/host.ts` with `whenIdle(): Promise<​void>`, documented in the type as resolving after tracked worktree removals settle and rejecting with an aggregated `transport` `SandboxError`. `createRunnerSandboxHost` is the factory; it validates options, resolves `tempRoot` to an absolute path, creates that directory, derives `runId`, initialises handle/removal bookkeeping, pins the host interpreter, and, when `expectedHeadSha` is set, invokes `resolveTrustedGit(true)`.

No external caller of the factory is shown in this part. The default `spawn` seam wraps `runChild` from `src/resilience/child.ts`. The handle lifecycle methods themselves are not in this part, so their behaviour is not described here.

## Contracts

`createRunnerSandboxHost` throws `SandboxError` with code `bad-limits` for non-positive-integer `slots`, non-finite or non-positive `leaseMs`, a non-function `spawn`, a malformed `expectedHeadSha` (must match 40–64 lowercase hex), or an empty `tempRoot`. `resolveCheckedNow` throws `bad-clock` when a supplied clock resolves to a non-finite number.

Creation throws `transport` when the real host interpreter is same-UID-writable, cannot be fingerprinted, or differs from a previously pinned stamp; stamps written by a failed attempt are rolled back. Process-global maps (`sharedPinnedHeads`, `sharedPinnedSourceLeaves`, `sharedCommandPins`, `sharedBrickedSources`, `sharedPinnedCommonInputs`) hold first-use pins across host instances in the same process.

`resolveTrustedGit` scans fixed system directories, follows leaf/target fingerprints, skips group/world-writable or same-UID-owned first-pin candidates, and returns `null` when no candidate passes. `fingerprintPaths` and `resolveCommandFiles` likewise return `null` on missing/unreadable inputs, unresolvable executables, oversized queued scripts, detected unpinned dynamic loads, or collection overflow. `dangerousConfigSnapshot` and `commonInputsSnapshot` return `null` on listing failure, ambiguous config keys, or disallowed common-dir inputs. Reads via `readBoundedBuffer`/`readBoundedText` are size-capped; `truncateByBytes` floors fractional limits and avoids splitting UTF-8 sequences.

## Connections

This part imports Node built-ins `node:child_process` (`spawnSync`), `node:crypto`, `node:fs`, `node:os`, and `node:path`; helpers `escapeRegExp`, `fillExportStars`, and `fillPathStar` from `src/pattern-text.ts`; `runChild`/`ChildResult` from `src/resilience/child.ts`; and `SandboxError` plus sandbox types from `src/ship/trex/host.ts`. It invokes `git` via a resolved trusted path for config listing in `streamConfigNames`.

## Review notes

Check changes to the trusted-directory list, writability/ownership tests, and first-pin conditions in `resolveTrustedGit`, since loosening them changes which binary every later git call executes. Check the allowlists in `sanitisedEnv` and `trustedRunEnv`, the neutralised keys in `trustedConfigPairs`, and the dangerous-key predicate in `isDangerousConfigKey` together: a key missed in one place may survive in another. Check bounds and fail-closed returns in fingerprinting, index-digest, bounded-read, and script-scanning code (`resolveCommandFiles`, `hasUnpinnedDynamicLoad`, `loadTargets`, `childPrograms`), where a `continue` or silent skip instead of overflow/`null` would leave code unfingerprinted. Check that shared pin maps are never cleared or re-baselined outside the paths shown, and that per-run trusted homes are added to and removed from `liveTrustedHomes`.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
