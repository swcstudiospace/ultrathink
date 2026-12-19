# Plugin-source write guard: threat model

Scope: Linear SPE-52309. One page. Decisions are binding for `src/guard/`.

## Assets

1. The plugin tree (`hooks/`, `src/`, `.muse-plugin/plugin.json`). Muse runs `hooks/*` and `bun src/host/muse-cli.ts` on every tool call and prompt, before the user is asked. omp loads `src/index.ts` in-process.
2. The `bun` and `rtk` files in the trusted bin dirs (`TRUSTED_BIN_DIRS`: `/usr/local/bin`, `/usr/bin`, `/bin`, `/opt/homebrew/bin`), and what they resolve to (a Homebrew Cellar file). The plugin spawns exactly these before approval. Other files in those dirs are not assets: protecting the whole dir would block ordinary installs on omp, which cannot ask.

An overwritten asset runs with the user's rights, outside any prompt. That is the one thing this guard prevents.

## Attackers

- A1: a model-written command (prompt injection or error).
- A2: malicious tool output (a README, web page, archive) that steers the model into A1.

Both act only through tools the host already executes, as the same user. Neither can stop the host from running the next tool call. Out of scope: a human at the keyboard, a root attacker, a compromised host.

## What each host can enforce

| Host | Can ask the user | A flagged call becomes |
| --- | --- | --- |
| Muse | yes (`ask` decision) | the user is asked on the original call |
| omp | no (`requiresApproval` is ignored) | a block with a reason; nothing runs |

A flag therefore costs a blocked command on omp. Over-flagging is a user-visible bug, not a safe default. Flags-off goldens must not change, and a benign shape must stay unflagged.

## What is enforced, and how sound it is

The guard is a tripwire in front of the host, not a sandbox. Static reading of a shell command cannot be complete (`eval`, an interpreter building a path, a program that writes files itself). It stops the routes a model uses in practice, and it fails closed where the answer cannot be known now.

| Route | Rule |
| --- | --- |
| Write-like tool (Write/Edit/...) with a path field | Flag when the path resolves under an asset. Symlinks and dangling links are followed. |
| Shell write verb (`cp`, `mv`, `tee`, `sed -i`, `ln`, `rm`, `dd of=`, `patch`, `curl -o`, `xargs -a`, redirections) | Flag when any destination resolves under an asset. |
| Destination not knowable at check time (command substitution, backticks, a variable not set in the same command line or in {HOME, PWD}) | Flag, **ask-only** (see Hosts). Nothing is read from disk to guess it, so a file rewritten by an earlier segment cannot change the answer (F-11). |
| `cd`/`pushd` earlier in the same command | Relative operands resolve against the narrowed directory. A dynamic `cd` target makes later relative destinations unknowable: flag. |
| Archive extraction (`tar`, `unzip`, `bsdtar`, `7z`, `cpio`) | Flag when the destination is under an asset. Otherwise, when the archive exists now, read its member table in-process (no extractor runs): flag a symlink or hardlink member whose target resolves under an asset (F-8, F-10). Flag, **ask-only**, an existing archive that an earlier segment of the same command overwrites: the table just read is stale (the seed-then-overwrite chain of F-11). An archive that cannot be read now (stdin, a path made by an earlier segment, a dynamic path, an unknown format) is not flagged: a download-then-extract or create-then-extract line is ordinary, and its content is not knowable here. That is residual risk. |
| Inline interpreter code or a written payload that names the tree | Flag (existing behaviour, kept). |

## Hosts: block or ask

Every rule above flags. What a flag costs depends on the host (table at the top): Muse asks, omp blocks. Two rules rest on what a command line cannot say now (a computed destination, an archive rewritten earlier in the line) and fire on ordinary commands. Measured on 34,155 unique bash commands from 103 real omp sessions: computed destination 146 (0.43%), rewritten archive 3 (all three a `curl -o x.tgz ... && tar xf x.tgz` re-download), a literal write to an asset 7 (all true: edits of this plugin). So those two are **ask-only**: a host that can ask prompts, omp lets them run (`needsAsk` in `src/guard/index.ts`, the `canAsk` argument of `targetsPluginSource`). Every other rule names a path under an asset, or a link into one, and blocks on every host.

Residual risk this accepts on omp: the F-11 chain (a destination read from a file an earlier command wrote, whether in the same line or in a previous call) is not stopped there. Same owner ruling as script runs (2026-12-19): a block that omp cannot turn into a prompt is a hard failure for every user, and the literal routes stay blocked.

## Decisions

- F-7, integrity pins: **no**. A hash file inside the tree is rewritten by the same overwrite that replaces the source, and it cannot attest to itself. `hooks/integrity.sha256` is deleted. The hooks keep their ownership/mode checks as defence in depth, and the OS permission model (a root-owned install) is the only sound anchor.
- Item 6, ssh/git config probing, PATH hijack: **not guarded here.** The plugin never spawns `git` or `ssh`. It spawns `rtk rewrite <command>` as an argv, from `/`, with a scrubbed environment, from a trusted bin dir only; the command string is not executed. What a command does when the host runs it is the host's permission flow. A planted `rtk` or `bun` is the asset case above, covered by the write rules. Regression tests pin the spawn shape.
- The bin assets are protected by the write rules, not by a path-mention rule: reading or running a binary there is normal. Roots are resolved once per process, so a binary that a package manager moves after start-up is covered at the next start.

## Residual risk

A same-user attacker who finds a route not listed above (an interpreter that writes the file, a process started earlier) can still overwrite an asset. Mitigations: default-off flags, Muse asks on every rtk rewrite, omp executes the original command unless blocked, and the hooks' ownership/mode check. Closing this fully needs a root-owned install, which is an operator decision.
