#!/usr/bin/env bash
# Wrapper-first Bun test target: runs the repository's own test entry point
# (scripts/run-tests.sh) for one scope directory, unchanged.
#
# Why a copy: Bazel runfiles are read-only, and the Bun suite needs
# node_modules installed beside the sources. The declared tree is copied into
# the test temp dir, dependencies are installed from the committed bun.lock,
# and the repo's runner executes there. This target is deliberately NOT
# hermetic: bun install needs network or a warm bun cache. The bun binary is
# the pinned one Bazel passes in BUN_BIN (linux x86_64); other hosts need one
# on PATH, in $HOME/.bun/bin, /usr/local/bin or /data/dev/bun/bin.
set -euo pipefail
SCOPE="${1:?scope directory required}"

if [[ -n "${BUN_BIN:-}" ]]; then
  # BUN_BIN is relative to the runfiles workdir; tests also spawn `bun` by name.
  export PATH="$(cd "$(dirname "$BUN_BIN")" && pwd):$PATH"
elif ! command -v bun >/dev/null 2>&1; then
  for d in "$HOME/.bun/bin" /usr/local/bin /data/dev/bun/bin; do
    if [[ -x "$d/bun" ]]; then
      export PATH="$d:$PATH"
      break
    fi
  done
fi
command -v bun >/dev/null 2>&1 || { echo "bun not found" >&2; exit 1; }

WORK="$TEST_TMPDIR/bun-suite-$SCOPE"
mkdir -p "$WORK"
# Copy the runfiles tree (workspace-relative paths) into the writable workdir.
# Runfiles are symlinks into the source tree: -h copies the files, so tests run
# in the workdir beside its node_modules instead of through the links.
SRC_ROOT="$TEST_SRCDIR/$TEST_WORKSPACE"
(cd "$SRC_ROOT" && tar -h --exclude=node_modules --exclude=./kb -cf - .) | (cd "$WORK" && tar -xf -)
cd "$WORK"
bun install --frozen-lockfile >/dev/null
exec sh scripts/run-tests.sh "$SCOPE"
