#!/usr/bin/env bash
# Runs the Prime Agent bridge suite the way the repository itself documents
# it (see the bridge_test.py header): system python3, stdlib unittest.
# The suite resolves the repository root from its own path, symlinks
# included, so the runfiles are copied as real files first: it then reads
# only what the target declares.
set -euo pipefail
SRC_ROOT="$TEST_SRCDIR/$TEST_WORKSPACE"
WORK="$TEST_TMPDIR/bridge"
python3 "$SRC_ROOT/bazel/copy_runfiles.py" "$SRC_ROOT" "$WORK"
exec python3 "$WORK/hosts/prime-agent/bridge_test.py"
