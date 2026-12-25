# Bazel

This repository builds and tests with [Bazel](https://bazel.build) 9.4.0. Bazel is additive. The existing
tooling for TypeScript (Bun), C# and Python keeps working unchanged, and Bazel targets are added one package at a time, next to the
code they build.

## Layout

| Path | Purpose |
| --- | --- |
| `.bazelversion` | The Bazel version. Bazelisk reads it, and CI does too. |
| `MODULE.bazel` | Module and dependency declarations (bzlmod). Versions are exact. |
| `MODULE.bazel.lock` | The resolved dependency graph. It is committed and CI checks it. |
| `.bazelrc` | Shared flags, plus the `ci` config. |
| `.bazelignore` | Directories Bazel never loads (`node_modules` and build output). |
| `BUILD.bazel` | Targets, one per package that adopts Bazel. |

## Run locally

Install Bazelisk (`brew install bazelisk`, or the `@bazel/bazelisk` npm package). It fetches the version in
`.bazelversion`, then:

```sh
bazel build //...
bazel test //...
```

Bazel reads the system file `/etc/bazel.bazelrc`, your personal `~/.bazelrc`, and the workspace's committed
`.bazelrc` and `tools/bazel.rc`. Put personal flags, such as a remote cache, in `~/.bazelrc`.
The repository reads no personal file, so do not add a `user.bazelrc` at the root. The committed `.bazelrc`,
`tools/bazel.rc`, `MODULE.bazel` and `BUILD.bazel` are code: a change to any of them changes local and CI builds, so
it gets the same review as any other change.

## Add a target

1. Add a `BUILD.bazel` next to the sources and load rules from their own module, for example
   `load("@rules_python//python:defs.bzl", "py_test")`.
2. If the rules need a new module, add `bazel_dep(name = ..., version = ...)` with an exact version to
   `MODULE.bazel`.
3. Run `bazel mod deps --lockfile_mode=update` and commit `MODULE.bazel.lock` with the change.
4. Run `bazel test //path/to/package/...` before you push.

## Lockfile policy

`.bazelrc` sets `--lockfile_mode=error`, so a build never rewrites the lockfile. A stale lockfile fails the
build and test steps, and CI checks that `MODULE.bazel.lock` is committed. CI never runs a resolution that
rewrites the lockfile.

## CI

`.github/workflows/bazel.yml` checks out with `persist-credentials: false`, sets up Bazel with a pinned
`bazel-contrib/setup-bazel`, checks the lockfile, then runs `bazel build //... --config=ci` and
`bazel test //... --config=ci`. Actions are pinned to full commit SHAs, as the organisation's pin policy
requires.

## Status

Seeded targets:
- `//:bazel_smoke`, which proves the Bazel and bzlmod setup.

Not migrated yet (these keep their existing tooling):
- The Bun packages (`src`, `plugin`, `services`), which keep `bun` as their build tool.
- The C# projects (`*.csproj`) and the Python host (`hosts/prime-agent`).
