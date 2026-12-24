#!/usr/bin/env bash
# Wrapper-first Bun test target: runs the repository's own test entry point
# (scripts/run-tests.sh) for one scope directory, unchanged.
#
# Why a copy: Bazel runfiles are read-only, and the Bun suite needs
# node_modules installed beside the sources. The declared tree is copied into
# the test temp dir, dependencies are installed from
# the committed bun.lock, and the repo's runner executes there. This target is
# deliberately NOT hermetic: bun install needs network or a warm bun cache.
# The bun binary is the pinned one Bazel passes in BUN_BIN.
set -euo pipefail
SCOPE="${1:?scope directory required}"

# BUN_BIN is relative to the runfiles workdir; tests also spawn `bun` by name.
export PATH="$(cd "$(dirname "${BUN_BIN:?run this through bazel test}")" && pwd):$PATH"

WORK="$TEST_TMPDIR/bun-suite-$SCOPE"
mkdir -p "$WORK"
# Runfiles are symlinks to the declared files (git-tracked regular files, see
# //:bun_tree): -h copies the files, so tests run beside their node_modules.
(cd "$TEST_SRCDIR/$TEST_WORKSPACE" && tar -h -cf - .) | (cd "$WORK" && tar -xf -)
cd "$WORK"
bun install --frozen-lockfile >/dev/null
exec sh scripts/run-tests.sh "$SCOPE"
