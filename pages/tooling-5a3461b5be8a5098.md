<!-- openwiki:v1 {"module":"tooling","sourcesHash":"89ff7bab9071ae1a4b4659c64cd301dfcefcbb82c97b524499385417bbb538f7","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["tooling/boundary/check-core-boundary.ts","tooling/canary/canary.ts","tooling/schema/validate.ts","tooling/secret-scan/patterns.ts","tooling/secret-scan/scan.ts"]} -->
# tooling

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides standalone Bun-run gates and operator tooling for enforcing `core/` isolation, staging a canary deployment, validating plugin manifests, and scanning for credentials.

## Interface

- `tooling/boundary/check-core-boundary.ts` exports `BoundaryViolation`, `BoundaryFailure`, `BoundaryReport`, `extractSpecifiers(text)`, `findUnverifiableDynamicImports(text)`, `checkCoreBoundary(coreDir?)`, and `main()`. When run as the main module it exits with `main()`'s return value.
- `tooling/canary/canary.ts` exports constants `CANARY_PORT` (8796), `CANARY_STATE_DIR`, `CANARY_ENV_PATH`, `CANARY_UNIT_PATH`, `CANARY_SERVICE`, `CANARY_SYSLOG`, builders `buildCanaryEnv()`, `buildCanaryUnit(prodUnit, releaseDir)`, `smokeProbes()`, `teardownSteps()`, guard `assertCanaryPath(path)`, legacy `parseArgs(argv)` returning `CanaryArgs`, console types `ConsoleCommand`, `CONSOLE_COMMANDS`, `ConsoleArgs`, `defaultProdPaths(env?)`, `parseConsoleArgs(argv)`, `VerifyStage`, `readPortFromEnvFile(text)`, `verifyRelease(options)`, `atomicSymlink(link, target)`, `PromoteResult`, and `promoteCanary(options)`. Its main entry dispatches a leading console command (`up`, `verify`, `promote`, `rollback`, `teardown`) to an internal handler, otherwise falls back to legacy bare-flag parsing.
- `tooling/schema/validate.ts` exports `checkSource(sourceText, schema)`, `checkGeneratedFile(fileName, text)`, `checkManifestConsistency(fileName, manifest)`, `checkManifestParity(entries)`, and `validateRepo()`. When run as main it prints each error and exits 1, or prints a success line.
- `tooling/secret-scan/patterns.ts` exports `SecretPattern` (with `name`, `pattern`, `valueGroup`, optional `isPlaceholder`, optional `appliesTo`) and `SECRET_PATTERNS`.
- `tooling/secret-scan/scan.ts` exports `SecretFinding`, `ScanFailure`, `ScanReport`, `scanText(file, text, patterns?)`, `collectFiles(target)`, `scanPaths(targets)`, and `main(argv?)`. When run as main it exits with `main()`'s return value.

## Contracts

- In `tooling/boundary/check-core-boundary.ts`, a relative or absolute specifier resolving outside `core/` is a violation, with a distinct reason when it resolves into a listed host directory (`src/host`, `src/claude`, `src/grok`, `src/muse`, `src/cursor`); a bare specifier starting with `@​oh-my-pi`, `@​anthropic`, `hermes`, or `prime-agent`, or naming a forbidden repo directory, is also a violation. A dynamic `import()`/`require()` whose argument is not a single quoted literal produces a failure entry rather than a violation. A missing, non-directory, or unwalkable `core/` and unreadable files produce failures with `filesScanned: 0` or skipped files; `main()` returns 1 when violations or failures are non-empty. `extractSpecifiers` de-duplicates matches and throws if a pattern matches without its capture groups.
- In `tooling/canary/canary.ts`, `buildCanaryUnit` drops the `[Install]` section and everything after it, drops `Documentation=` lines, rewrites `StateDirectory=ultrathink`, `SyslogIdentifier=`, `/opt/ultrathink/current`, and `/var/lib/ultrathink`, appends the canary `EnvironmentFile=` after a production one, and throws when no `EnvironmentFile=` line exists. `assertCanaryPath` throws unless the path contains `canary`. `parseConsoleArgs` throws on an unknown argument or a missing flag value, defaults `dryRun` to true except for `promote`, and only sets `confirm` from `--confirm`. `verifyRelease` is fail-fast in stage order `unit-file`, `release-dir`, `unit-active`, `probes`, requiring `EnvironmentFile=` and `ExecStart=`, a `REVISION` file, `is-active` answering `active`, and HTTP 200 from both `/healthz` and `/readyz` within the attempt budget. `promoteCanary` throws without `confirm` and when verification fails; after swapping it appends an audit line, and on restart or probe failure it restores the previous target when one existed and throws, otherwise returns `{swapped: true, restored: false}`.
- In `tooling/schema/validate.ts`, `validateNode` returns an error for any schema keyword outside its supported set, resolves only `#/$defs/` `$ref`s (throwing on other or unresolved refs), enforces `type`, `required`, `additionalProperties: false`, `minLength`, and `enum`. `checkSource` returns a single error for unparseable YAML. `checkGeneratedFile` accepts only `.json`, `.yaml`, or `.yml`. `checkManifestConsistency` requires non-empty `name`, `version`, `description`, `license`, and `author`; `checkManifestParity` errors when parsed manifests disagree on `name` or `version`. `validateRepo` also errors when no generated manifests are found and when a parsed manifest is not an object.
- In `tooling/secret-scan/scan.ts`, `scanText` applies a pattern only when its `appliesTo` accepts the file, throws when `valueGroup` has no capture, and skips values accepted by `isPlaceholder`. `scanPaths` records a `private-key-path` finding for `.key`/`.pem` files not on the fixture allowlist before reading content, reports files over 1 MiB and unreadable paths as failures, silently skips files whose first 8 KiB contain a NUL byte, and filters only `private-key-header` findings for allowlisted fixture files. Findings carry only file, line, and pattern name. `main` returns 1 with no arguments and whenever findings or failures are non-empty.

## Connections

- `tooling/boundary/check-core-boundary.ts` uses `node:fs`, `node:fs/promises`, `node:path`, `Bun.Glob`, and `Bun.file`, rooted two directories above the file.
- `tooling/canary/canary.ts` uses `node:fs/promises`, `node:fs`, `node:path`, `node:url`, Bun's `$`, `Bun.spawn`, and `Bun.sleep`; it invokes `systemctl`, `curl`, and `bash`, reads `deploy/ultrathink-web.service`, and references `deploy/ultrathink-release.sh` for `rollback`.
- `tooling/schema/validate.ts` uses `node:fs/promises`, `node:path`, `node:url`, and the `yaml` package's `parse`; it reads `plugin/source/plugin.source.yaml`, `plugin/schema/plugin-source.schema.json`, and files under `plugin/generated`.
- `tooling/secret-scan/scan.ts` imports `SECRET_PATTERNS` from `tooling/secret-scan/patterns.ts` and uses `node:fs/promises`, `node:path`, `Bun.Glob`, and `Bun.file`; directory walks skip `.git` and `node_modules` segments.

## Review notes

- For `tooling/boundary/check-core-boundary.ts`, check changes to the three specifier regexes, the forbidden prefix and directory lists, and `classify`'s resolution for `..`, absolute, and bare specifiers, plus the failure-versus-violation split for non-literal dynamic calls.
- For `tooling/canary/canary.ts`, check default paths and ports in `defaultProdPaths` and the exported constants, the `dryRun`/`confirm` defaults in both parsers, stage order and probe retries in `verifyRelease`, and swap/audit/restore ordering in `promoteCanary`.
- For `tooling/schema/validate.ts`, check any new schema keyword against the supported set and `$ref` handling, and confirm `validateRepo` still runs source, per-file parse, consistency, and parity checks.
- For `tooling/secret-scan/patterns.ts` and `tooling/secret-scan/scan.ts`, check `valueGroup` indices, placeholder and `appliesTo` behaviour per pattern, the fixture allowlist, and the size, binary-probe, and skipped-directory limits.

<!-- openwiki:generated -->

## Files

- `tooling/boundary/check-core-boundary.ts`
- `tooling/canary/canary.ts`
- `tooling/schema/validate.ts`
- `tooling/secret-scan/patterns.ts`
- `tooling/secret-scan/scan.ts`
