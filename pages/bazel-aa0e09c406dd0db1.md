<!-- openwiki:v1 {"module":"bazel","sourcesHash":"6fe42e7c0e3fbec37e213508b9cab307ef1d1801d2739bccd62e218300b60bcc","sourceSha":"0cda30a3c5d7f4effbddc44617d9dd1bf9fc0526","sources":["bazel/smoke_test.sh"]} -->
# bazel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides a single Bazel smoke-test script that reports whether its expected test environment is present.

## Interface

`bazel/smoke_test.sh` is an executable Bash script with no exported functions or variables shown. No caller is shown in the given source. Its external interface is the `TEST_SRCDIR` environment variable as input, exit status `0` or `1` as result, a success message on stdout, and an error message on stderr.

## Contracts

The script in `bazel/smoke_test.sh` runs under `set -euo pipefail`, so a failing command, an unset-variable expansion outside the guarded expansion, or a failing pipeline component causes it to exit non-zero. If `TEST_SRCDIR` is unset or empty, it writes `TEST_SRCDIR is unset: this script must run under bazel test` to stderr and exits with status `1`. Otherwise it prints `bazel smoke ok on <​os>/<​arch>` to stdout, where `<​os>` and `<​arch>` are the outputs of `uname -s` and `uname -m`. The code itself does not invoke `bazel`, build any target, or read any workspace file.

## Connections

`bazel/smoke_test.sh` depends on `/usr/bin/env` to locate `bash`, on Bash built-ins and conditional syntax, on the external `uname` command, and on the caller supplying `TEST_SRCDIR`. No other file, library, or service is referenced in the given source.

## Review notes

When changing `bazel/smoke_test.sh`, check that the `TEST_SRCDIR` guard still treats both unset and empty values as failure, that the failure message still goes to stderr with a non-zero exit, that `set -euo pipefail` is preserved, and that the stdout success format is unchanged unless any consumer of that string is updated.

<!-- openwiki:generated -->

## Files

- `bazel/smoke_test.sh`
