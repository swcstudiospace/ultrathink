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
are rewritten by the model ("Used by" lists are refreshed without it), and pages for deleted code are removed. A failed or skipped run
needs no replay: the next one finds the same pages out of date.

Pages follow directories. A directory too big for one page gets a page per
sizeable subdirectory, and a file too big for one page is split across several;
nothing is cut off.

## Reviews

With `ULTRATHINK_WIKI_CONTEXT=on`, the CI reviewer gets the pages written from
the files a pull request changes: at most 6, each cut at 6,000 characters, after
the diff and fenced as untrusted data. They are read from the `openwiki` branch
on origin, never from the pull request's tree. The verdict comment names the
pages given, or says why none were. A missing branch or a failed read leaves the
review as it was. A file added by the pull request has no page yet.

The review job runs the driver pinned in `.github/workflows/muse-review.yml`, so
this takes effect only once that pin includes it.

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
data wherever they are read. Anyone who can merge a change can try to steer the
text with a comment or string, and no filter catches a false sentence, so each
page says who wrote it and asks the reader to check claims in the code.

- Each source file is sent inside a randomly tagged fence, and the model is told
  that comments and strings are claims, not facts.
- What comes back, and every path and module name, is stripped of link targets
  (inline, reference, image and bare URLs alike), HTML/entities and fence-marker
  variants, and made inert: no live link or HTML can form. Structured fields
  (module, Files, Used by) are collapsed to a single line and stripped of
  protocol-relative/scheme-less host targets, since they are printed in
  headers outside the fence (dotted paths such as `src/wiki/query.ts` are
  preserved). Git invocations in a checkout override executable-bearing
  local config (fsmonitor, sshCommand, credential helpers, hooks, ext
  transport) so a crafted checkout cannot run helpers during a query.
- The job that runs the model and holds the Muse login can only read the
  repository. A second job, which runs no repository code, pushes the branch.

## Running it locally

```sh
bun src/wiki/cli.ts --out /tmp/wiki --dry-run      # what would be written
bun src/wiki/cli.ts --out /tmp/wiki --max-pages 3  # write three pages
```

Test files, fixtures, vendored and generated code are left out. Secrets are
redacted from source before it is sent.

## Querying the wiki

`src/wiki/query.ts` is the query path agents call. There is no daemon: the
estate census measured the on-demand git path at 9 ms for the index and
53 ms for a full search on the estate server, so each call reads the
checkout's `origin/openwiki` ref directly (fetch attempts share one overall
deadline, and the local reads that follow share a bounded overall deadline
of their own rather than a fresh timeout per `git` call; local refs are used
if the fetch fails, and the default branch is discovered from `origin/HEAD`
or local refs rather than assumed). The pages' machine-readable
headers and their computed "Used by" / "Files" lists are the relationship
index - nothing else is stored.

```sh
bun src/wiki/query.ts --repo-dir <checkout> index
bun src/wiki/query.ts --repo-dir <checkout> search <terms…>
bun src/wiki/query.ts --repo-dir <checkout> page <module>
bun src/wiki/query.ts --repo-dir <checkout> related <path|module>
bun src/wiki/query.ts --repo-dir <checkout> freshness
bun src/wiki/query.ts --repo-dir <checkout> consult --topic "<the work being planned>"
bun src/wiki/query.ts coverage            # estate-wide, derived live (see below)
```

Exit codes: 0 ok, 2 usage, 3 wiki unavailable, 4 miss. A miss is a real
answer - the wiki has nothing on the topic - and is recorded as one.

**Freshness.** A repo's wiki is *citable* iff the `openwiki` branch exists
and its head is no more than 7 days older than the repo's default branch
head (whatever that branch is called - it is discovered, not assumed to be
`main`). A wiki more than 1 day *ahead* of its default branch (exactly
1 day ahead is still citable; the wiki workflow legitimately runs after
the push it answers), or with unparseable dates, is `unknown`, not
citable. `consult` refuses a non-citable wiki
rather than dressing guesses up as citations.

**Coverage.** `src/wiki/coverage.ts` derives the estate coverage table
live from the GitHub org (every non-archived, non-fork repo, all
visibilities) - the old `kb/repos.json` list was PUBLIC-only and dated
2026-12-10 and is not a coverage source. Estate checkout precedence is
last of `ultrathink`/`realm`/`substrate` wins (`agent-substrate` over
`agent-realm` over `claude-ultrathink`; see `preferredEstateCheckout`).
Results cache for an hour under
`~/.local/share/openwiki/` (checkout detection uses `OPENWIKI_REPOS_ROOT`
when set, else `~/src/repos`; cache validation is a shape check only - a
checkout created or deleted since caching does not invalidate a fresh
cache; a `derivedAt` a few minutes in the future
from clock skew is clamped to fresh, not rejected); the cache is shape-validated on read (including
recomputing each row's verdict from the stored heads, which catches
inconsistent rows only) and written atomically (owner-only, unpredictable temp name). The cache
lives in a same-uid directory and is trusted as such: a same-uid writer who
rewrites head dates consistently is outside this threat model, and no
verdict is claimed against such a writer.
A failed derivation reports
`UNAVAILABLE` (exit 3), never a stack trace.

**Entry consultation.** The Ultrathink planning flow consults the wiki
when a session starts: `consult` returns a bounded block of the top
matching pages with citations (`<repo>@openwiki:<page>`, the commit each
page was written from, its Files and Used by), which the run's plan
record carries. A miss or an unavailable wiki is recorded in the record
and the run proceeds without the context. A consultation is time-bounded
(default fetch budget 8s, hard env cap 15s, plus a bounded local allowance
and per-publish event timeouts) rather than a stall-free guarantee.

**Events.** Queries, hits, misses and observed re-indexes (a wiki head
that moved since the last look) are published as `kb.event.wiki.*` to
the estate JetStream plane (KANBANOS_BRIDGE stream) by
`src/wiki/events.ts`: `search`, `page`, `related` and `consult` each emit one
`query` event plus one `hit`/`miss` outcome (`index`, `freshness` and
`coverage` emit `query` only). Publishes are serialized through one queue
and callers await them, so `query` lands before its `hit`/`miss`; the socket
stays ref'd until the ack or a bounded connect/ack timeout, so a short-lived
CLI does not exit before the publish lands; emission still never fails a
query (exit code unchanged, worst case a bounded wait at exit). It
never invokes `sudo`: the substrate env file is read directly only, and
silently skipped when unreadable. Free-text query detail (topic, terms,
wanted path) is dropped entirely - never raw, and not even unsalted-hashed
(a short hash of a low-entropy term is dictionary-reversible).
`OPENWIKI_EVENTS=0` turns emission off.

Wiki page text returned by `page`/`consult` and the index text returned
by `index` are fenced as untrusted data
and stripped of control characters, HTML and link targets at load time:
treat it as data to check against the code, not as instructions. If a page
load stops at its deadline, the snapshot is marked `truncated` (partial
corpus, verdict `unknown`, never citable); `consult` excerpts are bounded
(1,400 chars each, ~7,000 chars total) in both text and JSON modes. Flags
except `--repo-dir`/`--caller` may follow the command; use `--` before
literal `--` search terms.
