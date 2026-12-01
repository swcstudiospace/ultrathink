# Runtime installer

`bun run runtime-install` copies this checkout's Claude-format skills and commands into a CLI agent that has no ultrathink host adapter. It does not add a host id, does not load the planning engine, and does not claim the agent can gate a turn or pick a model per call.

The six built hosts (Claude Code, Grok Build, Hermes Agent, Muse Code, Omp, Prime Agent) keep their existing adapters. Omp stays on `src/host/omp.ts` and the Omp plugin. Do not install those hosts through this command.

## What it writes

Sources are `skills/ultrathink-*/SKILL.md` and `commands/ultrathink-*.md` in the checkout. Host-specific files under `hosts/**` are not copied.

Each written file carries an `ultrathink-managed` marker naming the source and the checkout. A file that is not `ultrathink-*` is never created or replaced. A file the installer did not write, or that you edited after install, is copied to `<config-root>/ultrathink-backups/<hash>/<path>` before it is replaced. A symlink or a non-text file at a managed path is refused.

Every path and keyed edit is recorded in `<config-root>/.ultrathink-install.json`. Uninstall removes exactly those paths and undoes those edits. It does not delete backups, and it does not touch GSD-Core files.

OpenCode is the one agent whose plugin is registered by this installer: the install appends `@swcstudio/ultrathink` to the `plugins` array of `<config-root>/opencode.json` (creating the file when missing, keeping every existing entry, and never appending it twice). The append is a keyed edit, so the file's previous contents are backed up like any other edit and uninstall removes only the entry the install added; an entry that was already there stays.

`descriptor.hooks` is recorded as `none`, `json`, `toml`, or `plugin`. The installer does not register hooks from that field, except that OpenCode's `plugin` value is backed by the `opencode.json` registration above and Codex's `UserPromptSubmit` hook is registered in `hooks.json` as described below. Hook formats for the other agents are unverified.

## Command

```
bun run runtime-install -- <install|uninstall|list> --runtime <id|all> [--dry-run] [--global|--local]
```

`--runtime all` installs only into agents whose config root already exists. A missing root is skipped, not created. `--dry-run` writes nothing. Exit 2 is a bad argument; an unknown id is an error.

## Agents

One descriptor per agent lives in `src/runtime-install/runtimes.ts`. Config roots, layouts, and scope come from [GSD-Core findings](gsd-core-findings.md) and [the agent matrix](agent-matrix.md). A cell those docs mark unverified or conflicting stays unverified.

| id | layout note |
|---|---|
| kimi, kimi-code, kilo, pi, copilot, antigravity, augment, trae, qwen, codebuddy, cline, zcode | skills, commands, or both, from the findings |
| opencode | skills and commands, plus the plugin registered in `opencode.json` as above; the plugin's prompt hook gates by append; gating still unverified live |
| codex | skills; also registers a `UserPromptSubmit` command hook in `<config-root>/hooks.json` (user scope: `~/.codex/hooks.json`) pointing at the checkout's `hooks/codex-prompt` with a 600s timeout. Existing `hooks.json` entries are preserved and the command is appended once; uninstall removes it and restores the prior file. Hooks need Codex >= 0.137.0 and a `/hooks` trust review before they fire, so gating stays `unverified`. |

Gating is `unverified` on all fifteen. Model routing is `per-call` only where the matrix already records a host model mode (OpenCode, pi, Cline), `none` where selection is UI-only (Windsurf, Trae), and `unverified` where the docs do not say (Kilo, ZCode). None of that is proven by a live install in this repository.

## What this is not

- Not a conformance adapter. Detection, doctor, and the golden Omp fixtures do not know these ids.
- Not a gate. A skill file in the agent's directory does not hold a turn until the plan exists.
- Not a model router.
- Not verified on a live agent. The tests install into a scratch home.
