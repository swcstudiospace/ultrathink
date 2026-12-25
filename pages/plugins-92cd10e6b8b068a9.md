<!-- openwiki:v1 {"module":"plugins","sourcesHash":"3853371c2cdff3afb7731fcd8b263054d28372dbdcaaf4a61c4e8d2e1b5e87fb","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["plugins/ultrathink-connector/package.sh"]} -->
# plugins

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase packages the ultrathink-connector plugin into a versioned zip archive under `dist/`.

## Interface

`plugins/ultrathink-connector/package.sh` is a standalone POSIX `sh` script with no exported functions or variables. It takes no command-line arguments in the code shown and derives its working directory from `dirname -- "$0"`. On success it prints the archive path, `$here/dist/ultrathink-connector-$version.zip`, to stdout. Errors are written to stderr. No caller is shown in the source.

## Contracts

The script runs under `set -eu`. It exits `1` if `.claude-plugin/plugin.json` is absent relative to the script directory. It extracts the version with `grep -m1 '"version"'` and a `sed` substitution, and exits `1` if the result is empty or contains characters outside `[0-9A-Za-z.+-]`. It exits `1` if any of `.claude-plugin/plugin.json`, `.mcp.json`, or `README.md` is missing. It exits `1` with `package.sh: needs zip or python3` if neither `zip` nor `python3` is available. Before writing, it creates `dist/` and removes any pre-existing archive at the target path. The packed file list is built from the three required files plus, when present, `commands/*.md` at depth 1 excluding dotfiles and `*.test.*`, and all files under `skills/` excluding `*.test.*` and any path containing a dot-component, sorted with `sort`.

## Connections

The script depends on the filesystem layout relative to its own location: `.claude-plugin/plugin.json`, `.mcp.json`, `README.md`, and optionally `commands/` and `skills/`. It uses `cd`, `printf`, `grep`, `sed`, `find`, `sort`, `mkdir`, and `rm` from the environment. Archiving uses `zip -q -@​` when `zip` is present; otherwise it uses `python3` with the standard `zipfile` module, passing the file list through the `ULTRATHINK_PACK_FILES` environment variable and writing entries with `arcname` equal to the relative path with `os.sep` replaced by `/`.

## Review notes

Check that version extraction still matches the manifest format in `.claude-plugin/plugin.json`, since it depends on the first `"version"` match and a single `sed` pattern. Verify both archiving branches produce identical entry names and directory prefixes, especially for `.claude-plugin/`, `commands/`, and `skills/`. Confirm the exclusion predicates in the two `find` invocations still reflect intent: `commands/` is shallow and filters by name, `skills/` is recursive and filters by path. Check filename handling for spaces and special characters in both the `zip -@​` path and the newline-delimited environment-variable path.

<!-- openwiki:generated -->

## Files

- `plugins/ultrathink-connector/package.sh`
