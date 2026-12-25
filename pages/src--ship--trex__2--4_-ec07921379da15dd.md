<!-- openwiki:v1 {"module":"src/ship/trex (2/4)","sourcesHash":"79c7425fc965efe2e7bb681c91e212e8786a486d3efc4fb421282bdb8267c982","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/trex/runner-host.ts"]} -->
# src/ship/trex (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/trex/runner-host.ts` defines the runner sandbox host factory and the trust, fingerprinting, and sanitised-git helpers used to prepare it.

## Interface

Exported names in the supplied part are `RunnerHostOptions`, `RunnerSandboxHost`, and `createRunnerSandboxHost(options)`. `RunnerHostOptions` carries `limits`, `tempRoot`, `runId`, `env`, `spawn`, and `expectedHeadSha`. `RunnerSandboxHost` extends `SandboxHost` from `src/ship/trex/host.ts` and adds `whenIdle(): Promise<​void>`. `createRunnerSandboxHost` returns that type; its `spawn` option defaults to calling `runChild` from `src/resilience/child.ts`. The supplied part contains no caller of `createRunnerSandboxHost`, and it ends inside internal helpers before the host object's method implementations, which are not described here.

## Contracts

`createRunnerSandboxHost` throws `SandboxError` with code `bad-limits` when slot count is not a positive integer, when the resolved lease is not finite and greater than zero, when a supplied `spawn` is not a function, when `expectedHeadSha` is present but is not a 40-to-64-character lower-case hexadecimal string, or when `tempRoot` is not a non-empty string. `resolveCheckedNow` throws `bad-clock` for a non-finite clock value. `checkedLease` applies the same lease rule as creation.

The factory resolves `tempRoot` to an absolute path once, creates it recursively, and applies mode `0o700` only when it did not already exist. It throws `transport` when the host interpreter is same-UID-writable by the checks in the code, when the interpreter cannot be fingerprinted, or when its stamp differs from an existing process-wide pin; stamps written by that failed attempt are removed before rethrowing. `resolveTrustedGit` returns `null` when no candidate passes its directory, file, symlink-target, writability, ownership, and pin checks. `fingerprintPaths` returns `null` on unstat-able paths except that paths listed as absent-OK may stamp as `absent` for `ENOENT` or `ENOTDIR`. `trustedConfigPairs` returns `null` for malformed or out-of-shape driver overrides. `dangerousConfigSnapshot` and `configSnapshot` return `null` when a config listing fails or a key is unparseable. `commonInputsSnapshot` returns `null` when `shallow` or object alternates exist, or when watched files are non-files or over 10 MiB. `truncateByBytes` floors its byte limit and truncates on a UTF-8 boundary.

## Connections

The part imports Node built-ins for child processes, hashing and random UUIDs, filesystem access, OS paths, and path manipulation. Project dependencies shown are `src/ship/trex/host.ts` for the sandbox contract and `SandboxError`, `src/resilience/child.ts` for `runChild`, and `src/pattern-text.ts` for `escapeRegExp`, `fillExportStars`, and `fillPathStar`. Factory state includes process-wide maps and sets for pinned heads, source leaves, command pins, bricked sources, and common inputs.

## Review notes

Check any change to the shared pin maps, because they persist across host instances created in the same process. Re-check same-UID, owner, group, and world-writability predicates together with symlink handling in `resolveTrustedGit`; changing one predicate changes which git binary can be pinned or spawned. Review bounded reads and caps for config, JSON, scripts, index data, and config listings, since several helpers fail closed by returning `null`, `absent`, or a `bad:` digest rather than truncating silently. Changes to dynamic-load scanning, import resolution, bunfig or tsconfig handling, or `resolveCommandFiles` affect when command resolution overflows to `null`. Also verify that allowlisted environment construction, trusted `PATH` recomputation, and per-run trusted-home creation and disposal stay aligned.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`

## Files

- `src/ship/trex/runner-host.ts`
