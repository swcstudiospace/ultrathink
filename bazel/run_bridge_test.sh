#!/usr/bin/env bash
# Runs the Prime Agent bridge suite the way the repository itself documents
# it (see the bridge_test.py header): system python3, stdlib unittest.
# The suite resolves the repository root from its own path, symlinks
# included, so the runfiles are copied as real files first: it then reads
# only what the target declares.
set -euo pipefail
WORK="$TEST_TMPDIR/bridge"
mkdir -p "$WORK"
(cd "$TEST_SRCDIR/$TEST_WORKSPACE" && tar -h -cf - .) | (cd "$WORK" && tar -xf -)
exec python3 "$WORK/hosts/prime-agent/bridge_test.py"
