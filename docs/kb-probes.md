# KB review-context probes (Greptile-Parity Phase 3, SPE-46290)

What the Substrate knowledge base actually serves when the review host
asks it about a part of a codebase, measured with the host's own
question shapes. This is the quality baseline for the KB context packs
(`docs/kb-context.md`): Phase 7's decision on whether pack content may
be fed to the reviewer compares against these numbers, and the
record-only posture of Phase 3 rests on them.

## Method

- Questions are the assembler's exact shapes from
  `services/review-app/kb-packs.ts`: `docs_search` with
  "In {repo}, the {part} part of the codebase (files: {basenames}):
  what does it do, and what are its key documents, contracts and
  design decisions?" and `repo_id` set to the repo; `memory_search`
  with query "{part} {basenames}", the repo, and limit 5.
- Calls went to the production Substrate MCP surface through the
  connector helper, from this machine's unattributed surface. The
  review host calls the same surface from its enrolled surface; the
  unattributed surface has no recall bank, so `memory_search` reports
  `degraded: true` here - the host's surface may do better, and packs
  record the degradation either way.
- A term hit means the expected term appears (case-insensitive) in the
  text the surface actually served: the docs chunks' snippets (capped
  near 1,200 chars as served) or the memory entries'/derived hits'
  text. One run at corpus manifest 997 (earlier the same day) and one
  at manifest 1005; both are recorded.

## Corpus frame at the second run

`corpus_status`: manifest 1005, 498 active documents, 5 quarantined,
last ingest 2026-12-08T06:39:55Z. By repo key:
`swcstudiospace/ultrathink` 179, `swcstudiospace/agent-substrate`
177, `swcstudiospace/programming-desk` 97, `swcstudiospace/substrate`
29 (the reference corpus), `swcstudiospace/spectrumwebco-marketing` 7,
`swcstudiospace/realm` 5, `swcstudiospace/swarm` 4. OmpOS has no
corpus key at all. The bulk ingestion is still draining (KB programme,
P-SPE-14), so coverage is partial by construction.

## Results

Docs: every probe answered with exactly one synthesis chunk.
Memory: zero governed entries on this surface for every probe, one
derived hit each, `degraded: true` throughout.

| Repo / part | Docs terms (run 997 / run 1005) | Memory terms (997 / 1005) |
| --- | --- | --- |
| ultrathink `src/ship` | review, score: 0/2 / 0/2 | review: 0/1 / 0/1 |
| substrate `packages/mcp-server` | corpus, manifest: 0/2 / 0/2 | recall: 0/1 / 0/1 |
| substrate `docs/adr` | TimescaleDB, GreptimeDB: 0/2 / 0/2 | store: 1/1 / 1/1 |
| realm `crates` | graph: 0/1 / 0/1 | graph: 1/1 / 0/1 |
| swarm `swarm` | swarm: 1/1 / 1/1 | swarm: 1/1 / 1/1 |
| OmpOS `apps/Autonogrammer.Web` | session: 0/1 / 0/1 | CA1031, catch: 0/2 / 0/2 |

## Reading

- The docs plane answers everything, but with a single LightRAG
  synthesis chunk whose served window is a reference-list preamble
  plus the first references' fragments; the part-relevant content
  seldom falls inside the window (docs term relevance 1 of 6 parts in
  both runs). "The source answered" is therefore not coverage
  evidence on its own - which is why pack coverage is stated per part
  and per source, and why a part can be marked covered by a source
  whose excerpt is nonetheless weak. The pack shows the excerpts
  themselves, so a reader can judge.
- Spot check, substrate `docs/adr`: ADR 0004 (store roles) is in the
  corpus, but the served window did not reach its content in either
  run, so TimescaleDB and GreptimeDB scored 0/2 while the memory
  plane's derived hit carried "store".
- Memory results move between runs (realm `crates` graph: hit at 997,
  miss at 1005) - single-probe outcomes are indicative, not stable
  measurements.
- OmpOS is the honest zero: no corpus key, no relevant memory hits.
  Its packs record no coverage, which is the correct output for a
  project the KB does not hold yet.

## Consequence for the phases after this one

Retrieval quality, not plumbing, is the constraint. The interop
records provenance faithfully today; feeding this content into the
reviewer's prompt is a Phase 7 ablation decision, to be taken with
these baselines on the table and re-measured after the KB programme's
bulk drain and recall after-measurement land. The probe set is filed
as a KB-programme input: re-run it after the drain and compare.

## Live specimen: the first end-to-end run (PR #467, 2026-12-08)

This document's own pull request was the interop's first live
specimen, with both halves deployed (driver from PR #465, host from
PR #466, review app released to aecd09ea). What production did:

- The driver's verdict check carried the request marker for one part
  (`docs`, file `docs/kb-probes.md`), and the verdict comment recorded
  "pack requested for 1 part(s) (docs); no pack on record yet".
- The host picked the check up, assembled a pack from Substrate, and
  the merge of the PR emitted the index-refresh event to Substrate
  (SPE-46287's landing form, verified in the host's emissions store).
- The pack comment itself was refused by GitHub (403): the `kbPack`
  token role minted `pull_requests: read`, and for an App
  installation token a comment on a pull request rides on the
  pull-requests permission. Fixed in PR #468 (role now mints
  `pull_requests: write`; the Bot app's manifest already grants it)
  and re-released the same day. The pack for PR #467 retries on the
  host's backoff under the fixed role.
- Findings write-back on the same PR first raced the verdict comment
  ("not posted yet; retrying on backoff"), then completed - a 0-finding
  verdict emits nothing, by design.

The follow-up specimen (this section's own PR) exercises the fixed
role from a cold start: request, pack, and a later verdict citing the
pack on record.

## Cold-start specimen: the fixed role (PR #469, 2026-12-08)

The PR carrying the section above was the cold-start specimen for
the fixed `kbPack` role. Its first verdict check requested a pack
for the `docs` part; the host posted a real pack comment on the PR
at 2026-12-08T09:48:39Z: corpus manifest 1005, 179 documents under
this repo's key, coverage for `docs` recorded as partial (docs and
memory answered; the graph plane degraded - it returned no readable
connection text, and the pack says so). The excerpts the pack served
were the KB's current quality in miniature: real, cited, and only
loosely on-part - the baseline behaviour the probes above measure.
This follow-up commit's review is the first verdict expected to cite
a pack on record in its KB context line.
