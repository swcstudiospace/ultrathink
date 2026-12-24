<!-- openwiki:v1 {"module":"src/ship/trex/loop (5/5)","sourcesHash":"5fa561006da802c2ad3db47177aefe6a372428ae75c866796a53f45ac4cd4e17","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/loop/sandbox.ts","src/ship/trex/loop/scoring.ts"]} -->
# src/ship/trex/loop (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase runs TREX loop commands inside a bubblewrap sandbox and converts TREX findings into scored findings for the review gate.

## Interface

- `src/ship/trex/loop/sandbox.ts` exports `SandboxedRunResult`, `SandboxRefusal`, `buildSandboxEnv`, `WritablePathSpec`, `normalizeWritablePath`, `buildTrexSandboxArgs`, `isSensitiveName`, `discoverShadowPaths`, `createSandboxRunner`, and the `TrexCommandRunner` type. Within the given source, `createSandboxRunner` returns the `TrexCommandRunner`; it calls `buildSandboxEnv`, `normalizeWritablePath`, `buildTrexSandboxArgs`, and the internal async shadow discovery. No external callers are shown.
- `src/ship/trex/loop/scoring.ts` exports `TrexScoredFinding`, `toScoredFindings`, and `trexGateContribution`. No callers are shown in the given source.

## Contracts

- `createSandboxRunner` throws `SandboxRefusal` when `command[0]` contains `/` or `\`, is empty or absent from `config.commandAllowlist`, or carries a flag rejected by `dangerousInterpreterFlag`. A missing resolved binary instead returns `exitCode: 127` with `spawnFailed` and `execFailed` set. Missing `bwrap` (`ENOENT` on spawn) rejects with `SandboxRefusal`; `E2BIG` resolves as a scored result with `spawnFailed: false`.
- `buildSandboxEnv` copies a variable only when its name is on the allowlist, is not a credential name per `isCredentialEnvName`, and its value passes `isCredentialEnvValue`; everything else increments `stripped`. `isCredentialEnvValue` returns `false` only for enumerated benign shapes (short boolean/level words, numerics under numeric names, strict path lists under path-shaped names, locale/`TERM`/`TZ`/`HOSTNAME`/`USER` shapes under their own names, and name-classed config such as `*_MODE`, `*_REGION`, `*_OPTIONS`); URL user-info, `key=[redacted] assignments, values changed by `redactSecrets`, symbol-bearing tokens, and remaining bare tokens of length ≥4 are treated as credentials.
- `buildTrexSandboxArgs` emits `--die-with-parent`, `--unshare-net/pid/ipc/uts/user`, `--disable-userns`, `--clearenv`, pinned `HOME=/tmp/home` and a synthetic `PATH`, 64 MiB `--tmpfs` mounts at `/tmp` and `/tmp/scratch`, `--ro-bind /usr`, the run cwd read-only at `/work`, and `--chdir /work`. Non-`/usr` interpreter files bind individually under `/trex-bin`; `PATH`/`HOME` from `opts.env` are skipped and `TMPDIR` is remapped to `/tmp/scratch`.
- Writable artifacts bind writable only when `containedWritableRealpath` confirms no `..`, no symlink component, and a realpath strictly inside the cwd realpath; forbidden, absolute, or uncontained specs are skipped in `buildTrexSandboxArgs`. The runner pre-creates missing artifacts (kind from explicit `kind`, trailing slash, or `guessedWritableKind`), tracks their inode/mtime/ctime, revalidates before and at spawn, and throws `SandboxRefusal` on symlink or inode drift; missing-but-not-symlinked artifacts simply get no bind.
- `.git`, `.env`, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, plus `opts.shadowPaths` and discovered paths are shadowed with `--tmpfs` for directories or `--ro-bind /dev/null` otherwise. `discoverShadowPaths` and its async variant throw `SandboxRefusal` on exceeding 50,000 entries, 512 emitted paths, a 10 s deadline, or an unreadable directory other than `ENOENT`; they skip `node_modules` and `.git` during descent.
- The runner enforces `config.timeoutMs`, `config.maxMemoryMb` (RSS summed over `/proc`-enumerated descendants every 50 ms), `config.maxOutputBytes` per stream in bytes with excess discarded, and a 64 MiB / 10,000-entry / 256 MiB-free-space check on writable binds; any breach sets the corresponding flag and kills enumerated descendants, the process group, and the child with `SIGKILL`, re-killing survivors for up to 2 s. Incomplete descendant enumeration sets `memoryEnumerationFailed` and leaves `memoryEnforced` false for that poll. An `AbortSignal` sets `aborted`, distinct from `timedOut`.
- A terminating signal is reported only when the Perl reporter's pipe value agrees with exit code `128 + signo` in `reportedSignal`; a host-seen signal or the runner's own kill takes precedence, and a reported signal nulls the exit code. On output overflow the trailing partial line/word is dropped before `redactSecrets` is applied to both streams.
- `toScoredFindings` maps each error to `category: "trex"`, `scored: true`, and `advisory` set from `mode === "advisory"`. `trexGateContribution` returns `0` in advisory mode and `findings.length` otherwise.

## Connections

- `src/ship/trex/loop/sandbox.ts` depends on `node:child_process` (`spawn`), `node:fs` and `node:fs/promises`, `node:os`, `node:path`, `node:stream`, and `node:string_decoder`; on `./config.ts` for `dangerousInterpreterFlag`, `isCredentialEnvName`, `isForbiddenRequiredArtifact`, and `TrexSandboxConfig`; and on `../../../redact.ts` for `redactSecrets`. At runtime it invokes the `bwrap` binary and, when `/usr/bin/perl` exists, the Perl signal reporter on fd 3.
- `src/ship/trex/loop/scoring.ts` depends only on types from `./config.ts` (`TrexLoopMode`) and `./errors.ts` (`TrexError`).

## Review notes

- Check any change to `isCredentialEnvValue` against both directions: new benign exemptions can leak credential-shaped values, and new fail-closed branches change `envStripped` counts and break legitimate allowlisted config.
- Check writable-path changes for symlink, `..`, and realpath-escape cases, and that pre-created placeholders are neither bound through a swapped link nor deleted before classification.
- Check shadow-discovery changes for budget, deadline, and emitted-count refusals remaining throws rather than partial lists, and for the source-extension exemption in `isSensitiveName` not widening to data files.
- Check kill and signal changes for descendant/group coverage, the `128 + signo` agreement requirement, and byte-based (not character-based) output accounting.
- Check scoring changes so advisory mode still contributes `0` and gate mode counts each finding once.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/sandbox.ts`
- `src/ship/trex/loop/scoring.ts`
