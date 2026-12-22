#!/usr/bin/env bash
# Wrapper-first Bun test target: runs the repository's own test entry point
# (scripts/run-tests.sh) for one scope directory, unchanged.
#
# Why a copy: Bazel runfiles are read-only, and the Bun suite needs
# node_modules installed beside the sources. The declared tree is copied into
# the test temp dir, dependencies are installed from the committed bun.lock,
# and the repo's runner executes there. This target is deliberately NOT
# hermetic: it needs a bun binary (PATH, $HOME/.bun/bin, /usr/local/bin or
# /data/dev/bun/bin) and network or a warm bun cache for bun install.
set -euo pipefail
SCOPE="${1:?scope directory required}"

if ! command -v bun >/dev/null 2>&1; then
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
SRC_ROOT="$TEST_SRCDIR/$TEST_WORKSPACE"
(cd "$SRC_ROOT" && tar --exclude=node_modules --exclude=./kb -cf - .) | (cd "$WORK" && tar -xf -)
cd "$WORK"
bun install --frozen-lockfile >/dev/null
exec sh scripts/run-tests.sh "$SCOPE"
