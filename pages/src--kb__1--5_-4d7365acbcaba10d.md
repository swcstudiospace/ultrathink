<!-- openwiki:v1 {"module":"src/kb (1/5)","sourcesHash":"7de879a804e27a8d995866a2a837c920db2d04253a72254309277ff6949a67a7","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/kb/cli.ts"]} -->
# src/kb (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/kb/cli.ts` is the command-line entry point and argument, output, and error-handling layer for the `ultrathink-kb` status, sync, reconcile, daemon, and incremental-generation commands.

## Interface

Exported from `src/kb/cli.ts` are `KbCliDeps`, `parseGitRemote(url)`, and `runKbCli(argv, deps)`.

`KbCliDeps` injects `run`, optional `fetch`, `stdout`, optional `stderr`, `cwd`, `env`, `now`, `knowledgeDir`, and `embedClient`. When the module is the main program, its internal `main()` calls `runKbCli` with `defaultRun`, global `fetch`, process stdio, the current working directory, `process.env`, and `knowledgeDir` loaded through configuration paths.

`parseGitRemote` extracts an `org/name` repository identifier from SCP-style SSH, `ssh:​//`, `https:​//`, and `git:​//` remote URLs, returning `null` when two usable trailing path segments are unavailable. Internally, `resolveRepo` uses it when `--repo` is absent.

`runKbCli` dispatches `status`, `sync`, `reconcile`, `daemon start|stop|status`, and `gen bootstrap|apply|status|verify|status-view`. Both bare `--flag value` and `--flag=value` forms are parsed.

## Contracts

Argument validation rejects unknown commands, actions, and flags; inapplicable flags; missing values; malformed repositories, branches, URLs, intervals, and commit SHAs; and conflicting combinations such as `--all` with `--repo`. Usage failures print usage and return `2`.

`status` returns `0` after reporting the computed state. `reconcile` returns `0` without syncing unless the current branch matches `--branch`, defaults to `main`, and the KB state is not fresh. A registry-backed multi-repo directory blocks single-repo `sync` and directs `reconcile` to skip; both protect the registry path in the code shown.

`gen apply` requires full 40- or 64-hex `--base` and `--head`, normalized to lowercase. `gen verify` requires `--against`, requires the current generation to be live, rejects non-regular or oversized database files, rejects a database identical to the current bundle by path, real path, or device/inode, and returns `0` only for an `EQUIVALENT` verdict.

`gen status-view --out` refuses missing parents, existing files, and symlinks. It canonicalizes the parent, attempts an anchored parent-directory traversal where available, and opens with exclusive creation and no-follow flags where supported; partial writes are removed.

Errors passed through `errorLine` are collapsed by `oneLine`, scrubbed for configured tokens, credential-shaped environment values, harvested client/config/token-file values, URL userinfo, authorization and API-key forms, and known secret shapes through `redactSecretShapes`, then truncated to 500 characters. Operational failures generally return `1`.

## Connections

`src/kb/cli.ts` depends on Node `fs`, `crypto`, and `path`; configuration and redaction from `../config.ts` and `../redact.ts`; execution from `../ship/run.ts`; daemon operations from `src/kb/daemon.ts`; embedding from `src/kb/embed.ts`; generations from `src/kb/generations.ts`; equivalence checking from `src/kb/harness.ts`; lifecycle operations from `src/kb/lifecycle.ts`; and status rendering from `src/kb/status-view.ts`.

## Review notes

Check both `gen` parsing passes whenever flags change: pre-action scanning and the main parser must accept and reject the same forms, including `--`, `=` values, action-named values, and inapplicable flags.

Review exit-code changes separately for usage, skipped, successful, locked, failed, and non-equivalent outcomes. Preserve cheap validation before embed-client construction in `gen` commands.

For `--out`, verify symlink, race, existing-file, fallback-platform, and partial-write behaviour. For `errorLine`, verify short, numeric, mode-like, metadata, author-named, getter-backed, blocked-source, and rotated credentials are neither leaked nor indiscriminately scrubbed, and that bounded caches cannot retain stale identities indefinitely.

<!-- openwiki:generated -->

## Used by

- `scripts/kb-ping.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/omp-lanes.ts`
- `src/recall/adapters.ts`
- `src/recall/engine.ts`
- `src/recall/explicit.ts`
- `src/recall/panel-model.ts`
- `src/recall/panel-render.ts`
- `src/recall/turn-panels.ts`
- `src/review/kb-context.ts`
- `src/uplift/commands.ts`

## Files

- `src/kb/cli.ts`
