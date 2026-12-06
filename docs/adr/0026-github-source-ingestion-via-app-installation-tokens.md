# ADR-0026. GitHub source ingestion via App installation tokens

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.38 (review + KB delta, Phase 187)

## Context and Problem Statement

The unified index (`src/kb/code-index.ts`, ADR-0024) builds from local source
plus docs/ADRs. Detached checkouts and private repos cannot be indexed without
either vendoring credentials into the builder or widening the builder's trust.
The settled evidence prescribes the existing TokenBroker
(`services/review-app/app-auth.ts:1-60`) as the only reader of the App private
key: short-lived downscoped installation tokens, in-memory only, refreshed
five minutes before expiry, never persisted, logged, or carried in an error
message. Without a decided ingestion seam, Phase 187 either re-mints trust or
stalls.

## Decision Drivers

- TokenBroker discipline carried over verbatim: per-role permission table,
  per-repo downscoping, memory-only cache, refresh-before-expiry, no token
  value in any log/store/error.
- Least privilege: ingestion is read-only (`contents:read`); no `checks`,
  no `pull_requests:write`, no `contents:write` at any level.
- Explicit refusal: a repo outside the allowlist is refused before any mint,
  with a named cause (no silent skip, no silent pass).
- Builder atomicity unchanged: GitHub source is one more chunk source;
  budgets, embed-failure propagation, temp-DB swap, and `.lock` discipline
  are untouched.

## Considered Options

- **Long-lived PAT / deploy key in the builder (rejected):** breaks the
  broker-only-key discipline, widens blast radius to the key's full scope,
  and persists a secret where the broker guarantees none.
- **Reuse of a worker/publisher token with broader scopes (rejected):**
  grants the builder `checks`/`pull_requests` reach it never needs and couples
  ingestion freshness to the review/publish path.
- **Per-repo allowlisted App installation tokens via the broker, `contents:read`
  only, refreshed by the broker, never logged (chosen):** narrowest scope
  that indexes private source; no new secret holder; refusal is explicit.

## Decision Outcome

Chosen option: GitHub source ingestion (`NEW src/kb/github-source.ts`,
consumed by `src/kb/code-index.ts`, Phase 187):

- **Allowlist:** explicit per-repo allowlist (`owner/repo` entries); a repo
  not on the list is refused with `refused(repo, not-allowlisted)` before any
  mint call: refusal happens before trust, not after.
- **Scope:** minted tokens carry `contents:read` only (the `ingestion`-class
  read seam; deliberately no `checks` at any level, mirroring the
  `reviewWorker` precedent). No write scope is mintable on this path.
- **Refresh:** all minting and refresh goes through the TokenBroker
  (`services/review-app/app-auth.ts`); the fetcher holds no key, caches
  nothing to disk, and never implements its own JWT.
- **Secrecy:** token values are never logged, persisted, or embedded in error
  strings (broker guarantee carried over); errors name the repo and cause,
  never the credential.

## Consequences

- Private/detached source becomes indexable without a new secret holder or a
  broader token anywhere in the system.
- A compromised builder host exposes at most short-lived read tokens for
  allowlisted repos: no key material, no write reach, no cross-repo reach.
- Scope creep on this path (any write or `checks` grant) requires a
  superseding ADR; the broker role table is the enforcement point.
