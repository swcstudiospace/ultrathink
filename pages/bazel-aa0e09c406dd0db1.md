<!-- openwiki:v1 {"module":"bazel","sourcesHash":"97643a89d609ca8ff34e5e4f925e3e6834447e678ebe2e6a35b6f4742fdef63e","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["bazel/run_bridge_test.sh","bazel/run_bun_suite.sh","bazel/smoke_test.sh"]} -->
# bazel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides Bash scripts that run test suites and a smoke check inside Bazel's test environment.

## Interface

- `bazel/run_bridge_test.sh` takes no arguments and replaces itself with `python3 "$WORK/hosts/prime-agent/bridge_test.py"`, where `WORK` is `$TEST_TMPDIR/bridge`.
- `bazel/run_bun_suite.sh` requires one argument, a scope directory, and replaces itself with `sh scripts/run-tests.sh "$SCOPE"` after setup in `$TEST_TMPDIR/bun-suite-$SCOPE`.
- `bazel/smoke_test.sh` takes no arguments and prints `bazel smoke ok on $(uname -s)/$(uname -m)` when its environment check passes.
- No functions or variables are exported for other code in the shown sources except `PATH` in `bazel/run_bun_suite.sh`; no callers are shown.

## Contracts

- All three scripts run with `set -euo pipefail`, so a failing command, unset variable, or failing pipeline stage terminates the script unless explicitly guarded.
- `bazel/smoke_test.sh` uses `${TEST_SRCDIR:-}` so an unset or empty `TEST_SRCDIR` reaches its explicit check, prints a message to stderr, and exits with status 1.
- `bazel/run_bun_suite.sh` fails during parameter expansion when its scope argument is missing or empty, and when `BUN_BIN` is unset or empty.
- `bazel/run_bridge_test.sh` and `bazel/run_bun_suite.sh` create their work directory with `mkdir -p`, copy the tree at `$TEST_SRCDIR/$TEST_WORKSPACE` using `tar -h`, and extract it into the work directory before running tests.
- `bazel/run_bun_suite.sh` prepends the absolute directory containing `BUN_BIN` to `PATH`, changes into the copied tree, and runs `bun install --frozen-lockfile` before the test runner.
- Both test runners finish with `exec`, so the invoked test process replaces the shell and its exit status becomes the script's status.

## Connections

- All scripts depend on environment variables supplied by their execution context: `TEST_TMPDIR`, `TEST_SRCDIR`, and `TEST_WORKSPACE` in the two runners, `TEST_SRCDIR` in the smoke test, and additionally `BUN_BIN` in `bazel/run_bun_suite.sh`.
- `bazel/run_bridge_test.sh` depends on `tar`, `mkdir`, `python3`, and the copied file `hosts/prime-agent/bridge_test.py`.
- `bazel/run_bun_suite.sh` depends on `tar`, `mkdir`, `bun`, `sh`, the copied `scripts/run-tests.sh`, and a lockfile accepted by `bun install --frozen-lockfile` in the copied tree.
- `bazel/smoke_test.sh` depends only on `uname` besides Bash builtins.

## Review notes

- Check that any change to work-directory names still keeps the bridge and Bun suites in separate paths under `TEST_TMPDIR`.
- Check that `tar -h` is retained if the copied tree must contain dereferenced file contents rather than the original link structure.
- Check that scope forwarding in `bazel/run_bun_suite.sh` remains quoted and that `bun install --frozen-lockfile` still runs inside the copied tree before `scripts/run-tests.sh`.
- Check that the `PATH` computation from `BUN_BIN` still yields an absolute directory, since the runner later invokes `bun` both directly and through the test suite.
- Check that `bazel/smoke_test.sh` keeps its `${TEST_SRCDIR:-}` guard, because plain `$TEST_SRCDIR` under `set -u` would fail before the explicit diagnostic runs.

<!-- openwiki:generated -->

## Files

- `bazel/run_bridge_test.sh`
- `bazel/run_bun_suite.sh`
- `bazel/smoke_test.sh`
