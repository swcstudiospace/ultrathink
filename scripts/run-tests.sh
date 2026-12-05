#!/bin/sh
# Root test entrypoint: runs the bun suite while keeping the vendored kb/
# tree out of discovery (kb/web has its own vitest toolchain; its tests
# cannot load under bun for lack of react/fast-check).
#
# Bun >= 1.3 supports --path-ignore-patterns, so discovery is filtered.
# Older Bun (the CI 1.2.x leg) has no ignore support: a bare `bun test`
# would sweep kb/ in, so the tracked test files outside kb/ are enumerated
# instead. Explicit path arguments bypass discovery on every version and are
# passed through unchanged.
set -eu

if bun test --help 2>/dev/null | grep -q -- 'path-ignore-patterns'; then
  exec bun test --path-ignore-patterns 'kb/**' "$@"
fi

if [ "$#" -gt 0 ]; then
  exec bun test "$@"
fi

# shellcheck disable=SC2046
exec bun test $(git ls-files -- '*.test.*' ':!:kb/**')
