"""@tracked_files//:files.bzl: TRACKED, the regular files git tracks here.

The wrapper tests declare only these, so local secrets, stray files and
symlinks of the source tree never reach their runfiles.
"""

def _git(rctx, root, args):
    result = rctx.execute(["git", "-C", root] + args)
    if result.return_code != 0:
        fail("Bazel needs a git checkout of this repository: " + result.stderr)
    return result.stdout

def _tracked_files_impl(rctx):
    root = str(rctx.path(rctx.attr.anchor).dirname)

    # A change to the index (git add, checkout) fetches the list again.
    rctx.watch(_git(rctx, root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).strip())
    files = []
    for entry in _git(rctx, root, ["ls-files", "--stage", "-z"]).split("\0"):
        # "<mode> <object> <stage>\t<path>"; 100xxx is a regular file.
        meta, _, path = entry.partition("\t")
        if meta.startswith("100"):
            files.append("    %s: True,\n" % repr(path))
    rctx.file("BUILD.bazel", "")
    rctx.file("files.bzl", "TRACKED = {\n%s}\n" % "".join(files))

tracked_files = repository_rule(
    implementation = _tracked_files_impl,
    attrs = {"anchor": attr.label(doc = "A file at the root of the checkout.")},
)
