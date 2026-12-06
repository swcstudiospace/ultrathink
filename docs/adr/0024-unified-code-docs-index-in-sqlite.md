# ADR-0024. Unified code+docs index in sqlite

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.37 (`.planning/milestones/v1.37-CONTEXT.md`: `index_content = code_docs`)

## Context and Problem Statement

The new KB must index repo source code plus docs plus ADRs in one store that
both the review pipeline and the recall `knowledge` adapter read. The settled
repo evidence prescribes `bun:sqlite` WAL as the pattern, embeddings as blobs
with brute-force cosine at repo scale unless the architect proves a better
zero-dep approach, lexical fallback retained, and the existing KB dir
convention (`.ultrathink/kb`, `ULTRATHINK_KB_DIR > hitl.knowledgeDir >
default`) with atomic last-known-good swap plus `.lock` discipline carried
over. Without a single decided layout, the code index and the docs index drift
into two pipelines with two freshness stories.

## Decision Drivers

- Locked CONTEXT.md: one unified index (code + docs + ADRs); the wiki mirror
  (`bin/ultrathink-kb sync` from OpenDeepWiki) stays a source, not a
  competitor; insertion extends `src/kb`, never duplicates the wiki-mirror
  pipeline.
- Settled evidence: `bun:sqlite` WAL mirroring `services/review-app/store.ts`
  (`quick_check` before migrations, fail fast on corruption); embeddings as
  blobs; lexical sidecar for the daemon-down/degraded path; serve whatever is
  indexed with build SHA and index time disclosed; no head-pinning gate.
- Existing seams are untouched: `KnowledgeLookup`/stage schema preserved and
  `ExplicitFetchers.knowledge` probe schema unchanged.

## Considered Options

- **Two stores: vector sidecar plus docs KB (rejected):** splits freshness,
  doubles swap/lock discipline, and duplicates the wiki-mirror pipeline the
  insertion rule forbids.
- **sqlite with FTS/virtual-table requirement (rejected):**heavier native
  surface for no proven need at repo scale; CONTEXT.md explicitly sets no
  FTS/virtual-table requirement.
- **One sqlite DB: embedding blobs plus lexical sidecar, carried-over swap and
  lock, extended state (chosen):** single artifact, single freshness story,
  brute-force cosine over blobs, plain lexical table as fallback, atomic swap
  plus `.lock` exactly as today, state row extended with build SHA/time and
  model id.

## Decision Outcome

Chosen option: unified index (`NEW src/kb/code-index.ts`, state/swap in
`src/kb/lifecycle.ts`, disclosure in `src/kb/knowledge-probe.ts`):

- **Layout:** one sqlite file in the resolved KB dir: `chunks` (id, path,
  span, kind `code|docs|adr`, text, embedding blob, model id), `lexical`
  sidecar (token/text index for the degraded path), `state` (build SHA, index
  time, model id, chunk counts). WAL mode, `quick_check` before migrations,
  fail fast on corruption: the `services/review-app/store.ts` discipline.
- **Atomicity carried over:** builds write to a temp DB and swap atomically;
  last-known-good is kept; `.lock` serializes builders. Crash mid-build keeps
  serving the previous good index, disclosed as stale with its SHA/time.
- **State extended:** build SHA + index time + model id are part of the state
  row and ride every lookup result, satisfying the best-effort stale policy
  (serve whatever is indexed, always disclose SHA/time).
- **Ranking:** brute-force cosine over blobs at repo scale; lexical sidecar
  serves the embedder-down path and labels results unranked. A better zero-dep
  approach may supersede this ADR with measurement; until then blobs stand.

## Consequences

- One freshness story for code, docs, and ADRs; the wiki mirror feeds chunks
  as a source chunk-kind, never as a parallel index.
- Model-id mismatch between state and endpoint fails open to lexical-only with
  an explicit cause (per ADR-0023), never mixed vector spaces.
- No schema changes downstream: `KnowledgeLookup`, recall merge/dedup, and
  policy budgets are untouched; Phase 186 only repoints the reader.
