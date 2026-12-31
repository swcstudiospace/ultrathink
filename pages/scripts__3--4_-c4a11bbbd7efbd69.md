<!-- openwiki:v1 {"module":"scripts (3/4)","sourcesHash":"c4c2a80c92aa3069d585b2b25fc9787d0cbb6cda2999099736ad76e9a1eaf474","sourceSha":"f4d96acc553e50a3024b79cefb2c0187ebc25cfc","sources":["scripts/release-check.ts","scripts/render-env-docs.ts","scripts/router-corpus.ts","scripts/run-calibration.ts","scripts/run-tests.sh","scripts/security-gate.ts","scripts/setup.ts","scripts/standalone-smoke.ts","scripts/trex-spool-watch.sh"]} -->
# scripts (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part contains repository scripts for release and security gating, generated documentation, offline calibration and smoke checks, test discovery, host installation, and spool watching.

## Interface

- `scripts/release-check.ts` exports `VersionSource`, `ReleaseReport`, `CliIo`, `collectVersions`, `changelogSection`, `checkRelease`, and `main`; its `import.meta.main` block calls `main` with `Bun.argv`.
- `scripts/render-env-docs.ts` exports `renderEnvDocs` and `readCommittedEnvDocs`; its CLI writes or `--check`s `docs/environment.md`.
- `scripts/router-corpus.ts` exports nothing; top-level code validates corpus cases, runs them, builds reports, and writes argv-supplied outputs.
- `scripts/run-calibration.ts` exports `main`, called from `import.meta.main` with `process.argv.slice(2)`.
- `scripts/run-tests.sh` takes no exported interface; it execs `bun test` with filtered discovery or explicit arguments.
- `scripts/security-gate.ts` exports policy, audit, license, check, ancestry, evidence, manifest, argument-parsing, and `main` functions including `parsePolicy`, `evaluateAudit`, `evaluateLicenses`, `evaluateChecks`, `isOnMain`, `readEvidence`, `buildManifest`, and `parseArgs`.
- `scripts/setup.ts` exports path, state, linking, MCP, apply, status, rollback, reporting, and Hermes helpers including `readSetupState`, `linkDir`, `installPrimeAgent`, `apply`, `status`, and `rollback`.
- `scripts/standalone-smoke.ts` exports stdio, signal, service, and `--check-config` runners plus evaluators such as `runStdioSmoke`, `evaluateStdioSmoke`, `runServiceSmoke`, and `runCheckConfig`.
- `scripts/trex-spool-watch.sh` exports shell functions to its `--followup` mode via `export -f`; otherwise it runs `main`.

## Contracts

- `scripts/release-check.ts`: `checkRelease` gathers `package.json` first, compares later sources only when an authority version exists, checks semver syntax, changelog sections, and optional `v<​version>` tag, and returns problems rather than throwing. `main` returns 0, 1, or 2 for success, failure, or bad arguments.
- `scripts/render-env-docs.ts`: output is `HEAD` plus one table per listed scope in registry order filtered by scope, terminated by exactly one newline; `--check` writes nothing and exits 1 on mismatch.
- `scripts/router-corpus.ts`: output paths must resolve inside the working tree with allowed extensions and must not traverse symlinks or use multi-link or non-regular destinations; writes use fd-relative checks and fail without a pathname fallback. Guardrail violations exit 1 before report or receipts are written.
- `scripts/run-calibration.ts`: invalid `--suite` or missing `--ledger` path returns 2; certificate mode returns 0 only when `certificate.certified` is true; normal mode returns 0 only when every result is `ok`.
- `scripts/run-tests.sh`: when Bun lacks `--path-ignore-patterns` and no arguments are given, it enumerates tracked `*.test.*` files outside `kb/**` via `git ls-files`.
- `scripts/security-gate.ts`: parsers throw on malformed policy, audit, license, or check input; each gate clears its own prior evidence first, `report` treats missing evidence as failure, and `main` maps usage or tool errors to 2 and policy failures to 1.
- `scripts/setup.ts`: unreadable or malformed setup state throws before apply or rollback changes records; `linkDir` retargets symlinks but keeps non-symlink occupants; rollback removes MCP servers only when recorded as added and still matching the recorded type and URL.
- `scripts/standalone-smoke.ts`: child environments are constructed as fixed key sets; `secretsAbsent` throws for secrets shorter than eight characters; service smoke requires preflight checks before spawning.
- `scripts/trex-spool-watch.sh`: invalid numeric caps fall back to defaults; duplicate spool events within two seconds are suppressed; snapshot and follow-up consumption is bounded by daily and per-minute counters.

## Connections

These scripts depend on `node:fs`, `node:path`, `node:crypto`, and Bun APIs, plus `src/decisions/client.ts` in `scripts/release-check.ts` and `scripts/security-gate.ts`, `src/env-registry.ts` and `src/stack/cli.ts` in `scripts/render-env-docs.ts`, `src/router/*` in `scripts/router-corpus.ts`, calibration modules in `scripts/run-calibration.ts`, `src/claude/atomic.ts` and `src/shared.ts` in `scripts/setup.ts`, and host detection, package metadata, and the hosted service entry in `scripts/standalone-smoke.ts`. External programs invoked include `bun`, `git`, `claude`, `inotifywait`, `systemd-run`, `ps`, `jq`, and `flock`.

## Review notes

Check changes to source ordering and heading regexes in `scripts/release-check.ts`, SPDX and evidence handling in `scripts/security-gate.ts`, symlink, hardlink, and fd handling in `scripts/router-corpus.ts`, state and unlink ownership checks in `scripts/setup.ts`, environment construction and secret sweeping in `scripts/standalone-smoke.ts`, and shell quoting, counter files, and follow-up spawning in `scripts/trex-spool-watch.sh`.

<!-- openwiki:generated -->

## Used by

- `src/uplift/commands.ts`

## Files

- `scripts/release-check.ts`
- `scripts/render-env-docs.ts`
- `scripts/router-corpus.ts`
- `scripts/run-calibration.ts`
- `scripts/run-tests.sh`
- `scripts/security-gate.ts`
- `scripts/setup.ts`
- `scripts/standalone-smoke.ts`
- `scripts/trex-spool-watch.sh`
