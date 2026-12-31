<!-- openwiki:v1 {"module":"scripts (3/4)","sourcesHash":"e34e96aabb53a907797c7b02f4ca3b934b68a9cdede815d71e14b878315db750","sourceSha":"71f6ed801b4125c467ac3dd40ecc0bcfe3747bea","sources":["scripts/release-check.ts","scripts/render-env-docs.ts","scripts/router-corpus.ts","scripts/run-calibration.ts","scripts/run-tests.sh","scripts/security-gate.ts","scripts/setup.ts","scripts/standalone-smoke.ts","scripts/trex-spool-watch.sh"]} -->
# scripts (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase contains repository maintenance, release, documentation-generation, calibration, security-gate, setup, smoke-test, and monitoring scripts under `scripts/`.

## Interface (exported names and what calls them)

- `scripts/release-check.ts` exports `VersionSource`, `ReleaseReport`, `CliIo`, `collectVersions`, `changelogSection`, `checkRelease`, and `main`; its `import.meta.main` guard calls `main` with `Bun.argv.slice(2)`.
- `scripts/render-env-docs.ts` exports `renderEnvDocs` and `readCommittedEnvDocs`; its CLI writes `docs/environment.md`, or only compares it when `--check` is present.
- `scripts/router-corpus.ts` exports nothing shown; top-level code validates corpus cases, runs them, and uses `process.argv[2]` for the report path and `process.argv[3]` for receipts.
- `scripts/run-calibration.ts` exports `main`, called by its `import.meta.main` guard through `process.exit(main(process.argv.slice(2)))`.
- `scripts/run-tests.sh` exports nothing; it invokes `bun test`, filtering or enumerating test paths and passing explicit arguments through.
- `scripts/security-gate.ts` exports policy, audit, SPDX/license, checks, ancestry, evidence, and manifest helpers including `parsePolicy`, `loadPolicy`, `parseAuditOutput`, `evaluateAudit`, `runBunAudit`, `parseSpdx`, `spdxAllowed`, `licenseExpression`, `collectLicenses`, `evaluateLicenses`, `latestChecks`, `evaluateChecks`, `isOnMain`, `readEvidence`, `buildManifest`, `parseArgs`, and `main`; `main` dispatches `audit`, `licenses`, `checks`, `report`, and `ancestry`.
- `scripts/setup.ts` exports setup-state, path, MCP, linking, Grok, Prime Agent, Hermes-hint, report, `apply`, `status`, and `rollback` helpers plus `SETUP_MCP_URLS` and `PLUGIN_UNINSTALL_COMMANDS`; its internal `main` dispatches `apply`, `rollback`, or status.
- `scripts/standalone-smoke.ts` exports smoke runners and evaluators including `runStdioSmoke`, `runStdioSignalSmoke`, `evaluateStdioSmoke`, `evaluateSignalSmoke`, `runServiceSmoke`, `runCheckConfig`, `secretsAbsent`, `stateDirForCleanEnv`, `listTree`, and `formatSmokeReport`; its CLI selects service mode only for exactly `--service`.
- `scripts/trex-spool-watch.sh` exports shell functions only to subshells; it runs `main`, or one `emit_record` invocation for `--followup`.

## Contracts (invariants and failure behaviour the code enforces)

- `scripts/release-check.ts`: `checkRelease` collects problems and returns `ok` from their emptiness; missing files or fields become `version: undefined`; `main` returns 0, 1, or 2 for consistency, problems/missing notes, or bad arguments.
- `scripts/render-env-docs.ts`: table cells flatten newlines and escape backslashes before pipes; output ends with one newline; missing committed docs return `undefined`; stale `--check` exits 1.
- `scripts/router-corpus.ts`: output paths must resolve inside the working tree, use allowed extensions, avoid symlink components, hard-linked or non-regular destinations, and writes fail closed without usable fd-relative `O_NOFOLLOW` handling; guardrail violations exit 1 before report or receipt writes.
- `scripts/run-calibration.ts`: invalid `--suite`, missing `--ledger` value, or unreadable ledger returns 2; otherwise exit follows case success or `certificate.certified`.
- `scripts/run-tests.sh`: runs under `set -eu`; version-dependent discovery keeps `kb/**` excluded by pattern or tracked-file enumeration.
- `scripts/security-gate.ts`: policy, audit, SPDX, and check-run parsers throw on malformed shapes; expired audit allows and license exceptions fail; missing `node_modules` throws; missing evidence counts as failure while wrong-gate or wrong-sha evidence throws; each gate clears its evidence first; `main` maps policy failure to 1 and usage/tool/shape errors to 2.
- `scripts/setup.ts`: a missing setup-state file yields false flags, while unreadable or malformed state throws; non-symlink paths are kept by `linkDir`; rollback removes MCP servers only for recorded additions still matching the recorded HTTP URL; failed removals remain recorded for retry.
- `scripts/standalone-smoke.ts`: clean-environment construction throws on an unexpected key set; `secretsAbsent` throws for secrets shorter than eight characters; failed preflight checks return before service startup.
- `scripts/trex-spool-watch.sh`: non-numeric cap settings reset to defaults; token counters revalidate stored values under `flock`; duplicate spool events within the window are suppressed; event records append under `flock`.

## Connections (what it depends on)

These files import Node filesystem, path, process, crypto, OS, and URL APIs; `src/decisions/client.ts` for `isPlainObject`; `src/env-registry.ts` and `src/stack/cli.ts` for documentation rendering; `src/router/` accounting, corpus, and receipt modules plus corpus JSON; `src/review/calibration.ts`, `src/ship/calibration/`, `src/claude/atomic.ts`, `src/shared.ts`, `src/host/detect.ts`, `src/host/paths.ts`, and `package.json`. They invoke external `bun`, `bun audit`, `git`, `claude`, `gh`-produced check-run input files, `inotifywait`, `ps`, `jq`, `flock`, `systemd-run`, and `setsid` where those code paths run.

## Review notes (what to check when it changes)

Check exit-code changes, argument-parser edge cases, and any new version source, evidence file, required flag, or exported helper against every dispatch site. For filesystem-writing changes, re-examine symlink, hardlink, FIFO, inode, permissions, atomic-write, and cleanup paths. For parsers, preserve throw-versus-record behaviour and expiry, latest-run, allow-list, and exact-match semantics. For setup and smoke changes, verify recorded-state retry behaviour, environment key sets, timeout handling, and that generated output or reports do not incorporate secret values.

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
