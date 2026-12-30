# Bazel

This repository builds and tests with [Bazel](https://bazel.build) 9.4.0. Bazel is additive. The existing
tooling (Bun, Biome, tsc, and the C# and Python toolchains) keeps working unchanged, and Bazel targets are added one package at a time, next
to the code they build.

## Layout

| Path | Purpose |
| --- | --- |
| `.bazelversion` | The Bazel version. Bazelisk reads it, and CI does too. |
| `MODULE.bazel` | Module and dependency declarations (bzlmod). Versions are exact. |
| `MODULE.bazel.lock` | The resolved dependency graph. It is committed and CI checks it. |
| `.bazelrc` | Shared flags, plus the `ci` config. |
| `.bazelignore` | Directories Bazel never loads (`node_modules`, build output, and `kb/`). |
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

The Bun wrapper targets (`//:bun_test_*`) need network access or a warm Bun cache for `bun install`. They run the Bun release pinned in `MODULE.bazel`, which is linux x86_64 only; Bazel skips
them on other hosts, where `bun run test` runs the same suites.

`//:bun_tree` holds only the files committed at `HEAD` (`tracked_files.bzl`), so local secrets, scratch files and
source symlinks never reach a test; commit a new file before you run it through Bazel (staged files are left out). Bazel therefore
needs a git checkout. A new package must add its own `:tree` and be listed in `SUBPACKAGES` in the root
`BUILD.bazel`; loading fails and names the package until it is.

## Add a target

1. Add a `BUILD.bazel` next to the sources and load rules from their own module, for example
   `load("@rules_python//python:defs.bzl", "py_test")`.
2. If the rules need a new module, add `bazel_dep(name = ..., version = ...)` with an exact version to
   `MODULE.bazel`.
3. Run `bazel mod deps --lockfile_mode=update` and commit `MODULE.bazel.lock` with the change.
4. Run `bazel test //path/to/package/...` before you push.

## Lockfile policy

`.bazelrc` sets `--lockfile_mode=error`, so no command rewrites the lockfile unless you pass
`--lockfile_mode=update`, which overrides it. A stale lockfile fails the CI build and test steps, and CI checks
that `MODULE.bazel.lock` is committed. CI never runs a resolution that rewrites the lockfile.

## Why the TypeScript suites are wrapped, not native

There is no first-class Bazel ruleset for Bun, and `rules_js` consumes pnpm-lock or package-lock, not
`bun.lock`. Rather than convert the lockfile, the Bun suites are declared as `sh_test` wrappers
(`bazel/run_bun_suite.sh`) that copy the tree into a writable directory, run `bun install
--frozen-lockfile`, and execute the repository's own test entry point (`scripts/run-tests.sh`) for one
scope, unchanged. They are deliberately not hermetic. Suites migrate to native `js_test` targets
incrementally only where it pays.

## Status

Seeded targets:

- `//:bazel_smoke` and `//:python_smoke` (hermetic Python 3.13 toolchain).
- `//hosts/prime-agent:prime_agent`: the Prime Agent host package (stdlib-only Python) as a native
  `rules_python` library. Its suite runs two ways: `//hosts/prime-agent:bridge_test` (the default)
  executes the 20-test stdlib suite the way its own header documents, system `python3`, on a copy
  of the target's declared inputs; `//hosts/prime-agent:bridge_test_native` is the same suite as a hermetic `py_test`, tagged
  `manual` because under Bazel the sandbox interpreter path is ~270 characters and one test writes a
  fake-engine script whose shebang is that path verbatim, past the kernel's 256-byte shebang limit,
  the fake engine cannot exec (`engine did not publish its pid`). The suite is 20/20 green under the
  documented invocation; run the native target explicitly where the Bazel output root is short.
- `//:bun_test_services`: the `services/` Bun suite via the wrapper. Baseline at introduction
  (Texas, bun 1.5.0): 2993 pass, 0 fail, 2 skip.
- `//:bun_test_src`: the `src/` Bun suite via the wrapper, declared with `tags = ["manual"]` at
  introduction. On hosts without Landlock the trex sandbox suites refuse to run (their runner host
  requires it), and the suite is baseline-red there: Texas, bun 1.5.0, 10247 pass / 170 fail / 2 errors
  across 446 files, identical from a plain checkout, i.e. pre-existing and unrelated to Bazel. The
  legacy CI keeps covering it; drop the tag when the baseline is green on the reference host.

Not migrated yet (these keep their existing tooling):

- `kb/`: a vendored .NET tree (OpenDeepWiki) with its own toolchain, excluded via `.bazelignore`. A
  `rules_dotnet` decision is deferred: it is a separate toolchain adoption, recorded here as a follow-up
  candidate rather than part of the Bazel introduction.
- `plugins/`: nested packages with their own installs (one carries its own `bun.lock` and installs
  separately in CI); not covered by the wrapper scopes in this introduction.
- Codegen (`gen:*` scripts and their `check:*` drift gates): left outside Bazel; model as `genrule`s
  only where a drift gate exists to prove equivalence.

## CI

`.github/workflows/bazel.yml` runs on pull requests from this repository, pushes to `main` and manual
dispatch (fork pull requests get no Bazel CI until their changes reach `main`). It checks out with
`persist-credentials: false`, sets up Bazel with a pinned `bazel-contrib/setup-bazel`, checks that the
lockfile is committed, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`. Actions
are pinned to full commit SHAs, as the organisation's pin policy requires. The existing workflows are
untouched.
