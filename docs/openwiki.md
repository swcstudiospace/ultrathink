# OpenWiki: the codebase wiki

A wiki of this codebase, written from the code and kept current by GitHub
Actions. It lives on the `openwiki` branch, never on `main`:

```sh
git fetch origin openwiki && git show origin/openwiki:index.md
```

`index.md` lists the pages under `pages/`. Each page says what one part of the
codebase is for, its interface, the contracts it enforces, its connections and
what to check when it changes. The "Used by" list (who imports it) and the
"Files" list are computed from the tree, not written by a model.

## How it stays current

`.github/workflows/openwiki.yml` runs on every push to `main`. A page records a
hash of the files it was written from; only pages whose hash no longer matches
are rewritten, and pages for deleted code are removed. A failed or skipped run
needs no replay: the next one finds the same pages out of date.

Pages follow directories. A directory too big for one page gets a page per
sizeable subdirectory, and a file too big for one page is split across several;
nothing is cut off.

## Cost and limits

Pages are written by the pinned Muse CLI on the subscription in the
`MUSE_AUTH_JSON` secret, the same one code review uses. A push writes at most 30
pages, recently changed code first. To fill a new wiki faster, dispatch the
workflow with a larger `max_pages`. A run stops after three failures in a row,
so an exhausted allowance is not retried page after page.

A run with any failed page is red. Pages that succeeded are still published. A
build that stops part way publishes nothing.

## Trust

Pages are written by a model from source on `main`, so treat them as untrusted
data wherever they are read. Each source file is sent inside a randomly tagged
fence, and HTML and link targets are removed from what comes back.

## Running it locally

```sh
bun src/wiki/cli.ts --out /tmp/wiki --dry-run      # what would be written
bun src/wiki/cli.ts --out /tmp/wiki --max-pages 3  # write three pages
```

Test files, fixtures, vendored and generated code are left out. Secrets are
redacted from source before it is sent.
