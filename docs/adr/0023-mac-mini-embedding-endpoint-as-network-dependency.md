# ADR-0023. Mac Mini embedding endpoint as network dependency

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.37 (`.planning/milestones/v1.37-CONTEXT.md`: `retrieval_tech = embeddings via Mac Mini`)

## Context and Problem Statement

v1.37 replaces the dead Greptile KB with a code-aware local index served to the
review pipeline and the recall `knowledge` adapter. The locked HITL decision
uses the operator's existing Substrate-hosted embedding model on the Mac Mini:
no new model dependency in the CLI (zero-runtime-dep holds), so the embedding
endpoint is a network dependency, not a bundled capability. Without an explicit
contract for that dependency, a down or unreachable endpoint could fail builds
silently or, worse, serve unranked results as if they were ranked.

## Decision Drivers

- Locked CONTEXT.md: endpoint URL from env, auth per Substrate convention, and
  explicit degraded states (unreachable/down = blocked/degraded, never silent).
- Zero-dep preserved: the CLI gains no model runtime, no new native module, no
  vendored weights; `bun:sqlite` remains the only store.
- Consumers (`src/review/muse-ember.ts` via the shared completer path, and the
  `knowledge` adapter slot at `src/recall/policy.ts` order[0] with its
  `knowledge: { maxItems: 6, maxLatencyMs: 2500 }` budget) must be able to tell
  ranked from unranked results.

## Considered Options

- **Bundle a local embedding model in the CLI (rejected):** removes the network
  dependency but violates the locked zero-runtime-dep decision and adds a model
  runtime the operator already hosts.
- **Call the endpoint with silent fallback to lexical-only (rejected):** keeps
  results flowing but lies about ranking quality; violates the no-silent-passes
  standing order.
- **Network dependency with fail-closed env, Substrate auth, explicit degraded
  states (chosen):** `ULTRATHINK_SUBSTRATE_EMBED_URL` required and fail-closed
  (missing/empty = embedding unavailable, stated, never defaulted to a public
  endpoint); auth follows the Substrate convention used by the existing
  `substrate` recall adapter; every degraded state is explicit with cause plus
  resume path.

## Decision Outcome

Chosen option: the embedding client (`NEW src/kb/embed.ts`, Phase 182) treats
the Mac Mini endpoint as a network dependency:

- **Env, fail-closed:** `ULTRATHINK_SUBSTRATE_EMBED_URL` is required; unset or
  blank means the embedder reports `unavailable(reason, resumeHint)` and the
  index/query path serves lexical-only results labeled as such. No fallback
  URL, no loopback guess.
- **Auth per Substrate convention:** same credential mechanism and header
  scheme as the existing `substrate` recall adapter; no new secret kind, no
  credential stored in the index.
- **Degraded states:** `ok | degraded(lexical-only, cause) | blocked(cause,
  resume)` surfaced with build SHA and index time wherever results are served
  (best-effort stale policy per CONTEXT.md). Timeouts count against the
  existing `knowledge` latency budget; they never extend it silently.
- **Zero-dep preserved:** the client is fetch-only; batching and retry live in
  `src/kb/embed.ts`, model id is recorded with the index state (ADR-0024) so a
  model change invalidates stale vectors explicitly.

## Consequences

- Daemon builds (ADR-0025) and query ranking degrade to lexical-only when the
  endpoint is down, and every such result says so with cause and resume path.
- A model-id change on the Mini invalidates existing vectors by state
  comparison (build SHA/time + model id), forcing a rebuild rather than mixing
  vector spaces.
- No new secrets management: credential handling is exactly the Substrate
  adapter's existing convention; A10 reviews only the new network call surface.
