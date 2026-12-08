# KB context packs — Muse Code Review × Substrate (Greptile-Parity Phase 3)

The review gate works with codebase knowledge served from the estate's own
knowledge base (Substrate), in the shape Greptile's KB gave its reviewer:
per-part documentation, a connection map, and a running bug/risk list. This
page is the contract: what a pack is, how it gets to a PR, and what the
review records about it.

## The three artefacts

The CI driver runs on a GitHub runner and cannot reach the VPS, so — like
the Session Lane work orders — the interop is carried by markers on
artefacts the review host already receives.

1. **Request.** The driver derives the parts a PR touches from its file
   list (`src/ship/kb-context.ts`: `deriveKbParts` — a part is the file's
   directory capped at two segments; caps: 12 parts, 25 files per part,
   omissions counted on the request) and marks the verdict check run's
   output text:

   ```
   <!-- muse:kb-request:v1 {"repo": "...", "ref": {"kind": "pull_request", "number": N}, "head_sha": "...", "parts": [{"part": "src/ship", "files": ["..."]}]} -->
   ```

2. **Pack.** The review host (`services/review-app/kb-packs.ts`) receives
   the check as a `check_run` webhook, assembles the pack against the
   Substrate MCP surface at webhook time — the KB's state *at review
   time*, never a snapshot — and posts it as **one living PR comment**
   (marker `<!-- muse:kb-pack:v1 -->`), updated in place per head.

3. **Record.** The driver reads the pack's header block back at the start
   of its next run and cites it in the verdict comment's *KB context
   (shadow)* line: as-of instant, head, corpus manifest version, docs
   under the repo's own manifest key, and per-part coverage. Findings
   raised while a pack was on record carry `kbPackPresent` in the
   findings ledger.

## Pack schema (v1)

Derived from the hand-assembly experiment (SPE-46289): three real PRs
whose escapes were reconstructed by hand from the KB before this schema
was fixed — substrate #307 (escape: #309, a lint-class defect in a
newly-landed test file), ultrathink #463 (the `src/ship` gate), OmpOS #79
(the CA1031 escape class). The schema is what the hand assembly needed:

```
pack
├── header            repo, pr, head_sha, as_of (assembly instant),
│                     corpus manifest version, repo_docs (documents under
│                     the repo's own manifest key; null = repo absent)
├── coverage[]        per part: covered | partial | none, and the sources
│                     that answered (docs | graph | memory) — stated per
│                     part, never summarised away
├── parts[]
│   ├── docs[]        documentation chunks for the part: heading path,
│   │                 source, commit, bounded snippet
│   ├── connections[] connection-map entries touching the part (graph
│   │                 plane), bounded text + citation
│   └── bugs_risks[]  lessons/teachable moments for the part (memory
│                     plane), each with its as-of
└── conventions[]     repo-level lint/style/runbook knowledge — the
                      section the #307→#309 escape belongs to
```

Every entry is bounded and cited; raw plane output is never pasted
wholesale. A source that errors or times out is recorded as degraded for
that part, and the part's coverage reflects what actually answered.

## Coverage honesty

Coverage is reported **per source**, because the planes disagree: a repo
can be absent from the corpus manifest while the graph plane still holds
derived content for it (observed: OmpOS). "No coverage" is recorded only
when every source returns nothing for the part. The corpus manifest is
keyed by exact repo slug; sibling keys (e.g. the substrate family spans
`substrate`, `agent-substrate`, `programming-desk`) are named in the
pack, never silently aliased into the PR repo's count.

## Posture: recorded, not fed (Phase 3)

The pack is **not** fed to the reviewer child's prompt in this phase.
Three reasons, in order of weight:

1. The pack arrives asynchronously — the host assembles it after the
   verdict check posts — so feeding could only affect later runs of the
   same PR, never round 1: round-1-without vs round-2-with would
   confound the Phase 7 calibration that decides feeding on evidence.
2. Shadow discipline: Phase 2's driver score is recorded-not-enforced for
   the same reason. One variable at a time.
3. Pack quality is unmeasured until this phase's review-shaped probes
   run, and the KB is mid-drain with partial coverage — feeding
   unmeasured context risks polluting the estate's only gate.

`kbPackPresent` therefore marks **co-presence, not causation**. Feeding
becomes a Phase 7 ablation decision, taken with the probe numbers and
pack specimens this phase's dossier records in the programme RUNLOG.

## Freshness and write-back

- **Freshness** is query-at-review-time by construction. Merge-triggered
  index refresh is requested through the Substrate event ledger
  (`note` events with `payload.action = "index_refresh"` — the closed
  `EVENT_KINDS` law routes new concepts through `payload.action`); the
  work-order queue's trigger kinds are a closed enum that does not admit
  an index-refresh kind, and admitting one is a substrate-side change
  owned by the KB programme (filed there as an input, SPE-46287).
- **Write-back** (SPE-46291): review findings are written back to the KB
  as tiered, expirable annotations — `note` events with
  `payload.action = "review_finding"`, the finding's tier (its rubric
  severity) and an expiry carried in the payload, so stale review
  knowledge ages out instead of accumulating as fact.
