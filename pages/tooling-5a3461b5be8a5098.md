<!-- openwiki:v1 {"module":"tooling","sourcesHash":"897ff8c8d247b3262b3edddc50043fdfdd46e6a5b6df3ce0b006828bdc8ac347","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["tooling/boundary/check-core-boundary.ts","tooling/canary/canary.ts","tooling/schema/validate.ts","tooling/secret-scan/patterns.ts","tooling/secret-scan/scan.ts"]} -->
# tooling

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides standalone Bun-run repository gates and operator tooling for boundary, schema, secret, and canary deployment checks.

## Interface

- `tooling/boundary/check-core-boundary.ts` exports `BoundaryViolation`, `BoundaryFailure`, `BoundaryReport`, `extractSpecifiers(text)`, `findUnverifiableDynamicImports(text)`, `checkCoreBoundary(coreDir?)`, and `main()`. `main()` calls `checkCoreBoundary()` and is run when `import.meta.main` is true.
- `tooling/canary/canary.ts` exports constants `CANARY_PORT`, `CANARY_STATE_DIR`, `CANARY_ENV_PATH`, `CANARY_UNIT_PATH`, `CANARY_SERVICE`, `CANARY_SYSLOG`, `CONSOLE_COMMANDS`; types `CanaryArgs`, `ConsoleCommand`, `ConsoleArgs`, `VerifyStage`, `PromoteResult`; and functions `buildCanaryEnv()`, `buildCanaryUnit(prodUnit, releaseDir)`, `smokeProbes()`, `teardownSteps()`, `assertCanaryPath(path)`, `parseArgs(argv)`, `defaultProdPaths(env?)`, `parseConsoleArgs(argv)`, `readPortFromEnvFile(text)`, `verifyRelease(options)`, `atomicSymlink(link, target)`, and `promoteCanary(options)`. Internal `main`/`mainConsole` dispatch `up`, `verify`, `promote`, `rollback`, and `teardown`, plus legacy bare flags.
- `tooling/schema/validate.ts` exports `checkSource(sourceText, schema)`, `checkGeneratedFile(fileName, text)`, `checkManifestConsistency(fileName, manifest)`, `checkManifestParity(entries)`, and `validateRepo()`. Its entry block calls `validateRepo()` when `import.meta.main` is true.
- `tooling/secret-scan/patterns.ts` exports `SecretPattern` and `SECRET_PATTERNS`. `tooling/secret-scan/scan.ts` exports `SecretFinding`, `ScanFailure`, `ScanReport`, `scanText(file, text, patterns?)`, `collectFiles(target)`, `scanPaths(targets)`, and `main(argv?)`; `main()` calls `scanPaths()` and is run when `import.meta.main` is true.

## Contracts

- In `tooling/boundary/check-core-boundary.ts`, relative or absolute specifiers resolving outside `core/` are violations; bare specifiers starting with `@​oh-my-pi`, `@​anthropic`, `hermes`, or `prime-agent`, or naming `src/host`, `src/claude`, `src/grok`, `src/muse`, or `src/cursor`, are violations. Non-literal `import()`/`require()` arguments produce failures. Missing, non-directory, or unreadable `core/`, unwalkable trees, and unreadable files produce failures. `main()` returns `1` if violations or failures are non-empty, otherwise `0`.
- In `tooling/canary/canary.ts`, `parseArgs` defaults to dry-run; `--apply` and `--teardown` clear it. `parseConsoleArgs` defaults `dryRun` to true except for `promote`, sets `confirm` only from `--confirm`, and throws on unknown arguments or missing values. `buildCanaryUnit` throws if the production unit has no `EnvironmentFile=` line, drops `[Install]` and following lines, drops `Documentation=` lines, and rewrites state, syslog, release, and state-directory strings. `assertCanaryPath` throws unless the path contains `canary`. `verifyRelease` appends stages in order and returns immediately on the first failed stage among `unit-file`, `release-dir`, `unit-active`, and `probes`. `promoteCanary` throws without `confirm`, throws if verification fails, throws if `previousLink` exists and is not a symlink, and on post-swap failure restores prior links or removes `current` and stops the unit before throwing.
- In `tooling/schema/validate.ts`, schema nodes containing keywords outside the supported set return an error. Only `$ref` values starting with `#/$defs/` resolve. Object validation checks `required`, recurses into known `properties`, and rejects extra keys only when `additionalProperties` is `false`. String validation checks type and `minLength`; `enum` is checked after type handling. `validateRepo()` requires at least one generated manifest, requires `name`, `version`, `description`, `license`, and `author` on each manifest object, and reports disagreement on `name` or `version` across manifests.
- In `tooling/secret-scan/scan.ts`, `scanText` applies each pattern per line, skips patterns whose `appliesTo` rejects the file, skips values accepted by `isPlaceholder`, and throws if the configured capture group is absent. `scanPaths` skips `.git` and `node_modules` path segments, records `.key`/`.pem` paths as `private-key-path` findings unless allowlisted, records files over 1 MiB as failures, silently skips files whose first 8 KiB contain a NUL byte, and counts only files whose text was read.

## Connections

- `tooling/boundary/check-core-boundary.ts` depends on `node:fs`, `node:fs/promises`, `node:path`, `Bun.Glob`, and `Bun.file`, and resolves paths from `import.meta.dir`.
- `tooling/canary/canary.ts` depends on `node:fs`, `node:fs/promises`, `node:path`, `node:url`, Bun's `$`, `Bun.spawn`, and `Bun.sleep`; it invokes `systemctl`, `curl`, `bash`, `deploy/ultrathink-release.sh`, and `deploy/ultrathink-web.service`, and references paths under `/etc/ultrathink`, `/var/lib/ultrathink-canary`, and `/opt/ultrathink`.
- `tooling/schema/validate.ts` depends on `node:fs/promises`, `node:path`, `node:url`, and the `yaml` package; it reads `plugin/source/plugin.source.yaml`, `plugin/schema/plugin-source.schema.json`, and `plugin/generated`.
- `tooling/secret-scan/scan.ts` imports `SECRET_PATTERNS` from `tooling/secret-scan/patterns.ts` and depends on `node:fs/promises`, `node:path`, `Bun.Glob`, and `Bun.file`.

## Review notes

- Check changes to forbidden prefixes, forbidden directories, specifier regexes, and resolution logic in `tooling/boundary/check-core-boundary.ts`, especially prefix matching, `..` handling, and duplicate or multi-line import forms.
- Check changes to default ports, paths, service names, unit rewriting, probe URLs, argument parsing, and restore ordering in `tooling/canary/canary.ts`, especially any path reaching `rm`, `writeFile`, `symlinkSync`, `renameSync`, `systemctl`, or `Bun.spawn`.
- Check changes to supported schema keywords, `$ref` resolution, manifest field lists, and extension handling in `tooling/schema/validate.ts`.
- Check changes to pattern regexes, `valueGroup`, placeholder logic, `appliesTo`, fixture allowlist entries, size and binary limits, and skipped directories in `tooling/secret-scan/patterns.ts` and `tooling/secret-scan/scan.ts`.

<!-- openwiki:generated -->

## Files

- `tooling/boundary/check-core-boundary.ts`
- `tooling/canary/canary.ts`
- `tooling/schema/validate.ts`
- `tooling/secret-scan/patterns.ts`
- `tooling/secret-scan/scan.ts`
