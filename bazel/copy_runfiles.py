"""Copy a test's runfiles into a writable directory as real files.

Runfiles are symlinks into the workspace. Only a link that ends at the
workspace file of the same path is copied, so a symlink in the source tree
cannot pull a file from somewhere else into the test.

usage: copy_runfiles.py [--whole-tree] SRC DST
"""

import os
import shutil
import sys

# Directory names that never hold a package of the tree (plus every hidden
# directory and Bazel's bazel-* links).
PRUNED = {"node_modules", "kb", "dist"}


def copy_runfiles(src, dst):
    """Copy src into dst and return the relative paths that were skipped."""
    root = os.path.dirname(os.path.realpath(os.path.join(src, "MODULE.bazel")))
    skipped = []
    for base, dirs, files in os.walk(src):
        links = [name for name in dirs if os.path.islink(os.path.join(base, name))]
        for name in files + links:
            source = os.path.join(base, name)
            rel = os.path.relpath(source, src)
            if os.path.realpath(source) != os.path.join(root, rel) or not os.path.isfile(source):
                skipped.append(rel)
                continue
            target = os.path.join(dst, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(source, target)
    return sorted(skipped)


def unwired_packages(src):
    """Return the workspace BUILD files that are missing from the runfiles.

    A glob stops at package boundaries, so a new package drops out of
    //:bun_tree until its own tree is listed there.
    """
    root = os.path.dirname(os.path.realpath(os.path.join(src, "MODULE.bazel")))
    missing = []
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in PRUNED and not d.startswith((".", "bazel-"))]
        for name in {"BUILD", "BUILD.bazel"}.intersection(files):
            rel = os.path.relpath(os.path.join(base, name), root)
            if not os.path.exists(os.path.join(src, rel)):
                missing.append(rel)
    return sorted(missing)


def main(argv):
    whole_tree = argv[:1] == ["--whole-tree"]
    src, dst = argv[1:] if whole_tree else argv
    if whole_tree:
        missing = unwired_packages(src)
        if missing:
            print(f"packages missing from //:bun_tree, add their tree to it: {', '.join(missing)}", file=sys.stderr)
            return 1
    for rel in copy_runfiles(src, dst):
        print(f"copy_runfiles: skipped symlink {rel}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
