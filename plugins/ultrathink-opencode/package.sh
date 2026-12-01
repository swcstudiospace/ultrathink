#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 SWC Studio
#
# Builds dist/<package>-<version>.zip for upload to an OpenCode plugin host, where
# <package> is the package.json name without its npm scope (for example ultrathink).
# The manifest sits at the archive root. Only an explicit allowlist is packed, so a stray file in the working tree
# (a key, an editor backup, a build output) can never reach the archive.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
manifest="$here/package.json"

if [ ! -f "$manifest" ]; then
	echo "package.sh: missing $manifest" >&2
	exit 1
fi

version=$(grep -m1 '"version"' "$manifest" | sed -e 's/^.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*$/\1/' || true)
case "$version" in
	"" | *[!0-9A-Za-z.+-]*)
		echo "package.sh: cannot read a usable version from $manifest" >&2
		exit 1
		;;
esac

name=$(grep -m1 '"name"' "$manifest" | sed -e 's/^.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*$/\1/' || true)
pkg=${name##*/}
case "$pkg" in
	"" | *[!0-9A-Za-z.+-]*)
		echo "package.sh: cannot read a usable package name from $manifest" >&2
		exit 1
		;;
esac

dist="$here/dist"
archive="$dist/$pkg-$version.zip"
mkdir -p "$dist"
rm -f "$archive"

cd "$here"
# The allowlist: the manifest, the example config, the README, every source file and every non-test, non-dot file of commands/ and skills/.
for required in package.json opencode.example.json README.md; do
	if [ ! -f "$required" ]; then
		echo "package.sh: missing $here/$required" >&2
		exit 1
	fi
done
files=$(
	{
		printf '%s\n' package.json opencode.example.json README.md
		if [ -d src ]; then
			find src -type f ! -name '*.test.*' ! -path '*/.*'
		fi
		if [ -d commands ]; then
			find commands -maxdepth 1 -type f -name '*.md' ! -name '.*' ! -name '*.test.*'
		fi
		if [ -d skills ]; then
			find skills -type f ! -name '*.test.*' ! -path '*/.*'
		fi
	} | sort
)
# Deterministic bytes: entries sorted, fixed mtime, fixed unix perms, no
# extra fields. python3 is preferred because only it can pin every field;
# the zip CLI fallback keeps working where python3 is missing but promises
# the same file list only, not identical bytes.
if command -v python3 >/dev/null 2>&1; then
# The list travels in the environment because stdin carries the program;
# it is one path per line, so names with spaces or brackets survive.
ULTRATHINK_PACK_FILES="$files" SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-}" python3 - "$archive" <<'PY'
import os
import sys
import time
import zipfile

archive = sys.argv[1]
paths = sorted(line for line in os.environ["ULTRATHINK_PACK_FILES"].split("\n") if line)
raw = os.environ.get("SOURCE_DATE_EPOCH", "")
try:
    stamp = int(raw) if raw else 315532800
except ValueError:
    stamp = 315532800
if stamp < 315532800:
    stamp = 315532800
date_time = time.gmtime(stamp)[0:6]
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    zf.comment = b""
    for path in paths:
        with open(path, "rb") as f:
            data = f.read()
        info = zipfile.ZipInfo(path.replace(os.sep, "/"), date_time=date_time)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3
        info.external_attr = 0o644 << 16
        info.extra = b""
        zf.writestr(info, data)
PY
elif command -v zip >/dev/null 2>&1; then
# zip -@ reads one path per line, so no -x pattern can catch package.json by accident.
# -X drops extra fields for closer-to-deterministic output.
printf '%s\n' "$files" | TZ=UTC zip -q -X "$archive" -@
else
echo "package.sh: needs python3 or zip" >&2
exit 1
fi

echo "$archive"
