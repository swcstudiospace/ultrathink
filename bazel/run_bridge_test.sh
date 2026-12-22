#!/usr/bin/env bash
# Runs the Prime Agent bridge suite the way the repository itself documents
# it (see the bridge_test.py header): system python3, stdlib unittest.
# The suite resolves the repository root from its own path, so it executes
# against the real tree through the runfiles symlink.
set -euo pipefail
exec python3 "$TEST_SRCDIR/$TEST_WORKSPACE/hosts/prime-agent/bridge_test.py"
