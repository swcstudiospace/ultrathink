# ADR-0027. Review-time KB pack

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.38 (review + KB delta, Phase 188)

## Context and Problem Statement

Reviews (`src/ship/muse-review.ts:40-130`, completer seam plus
`runEmberReview`) currently see only the PR diff, while the unified index
(`src/kb/code-index.ts`, ADR-0024) holds the repo, docs, and ADR context that
would ground findings. Piping the index into the review without a decided
contract risks unbounded prompts, silent skips when the embedder is down, and
at worst, index text treated as instruction or as a gate input. Without a
decided pack contract, Phase 188 either bloats the prompt or changes what a
score means.

## Decision Drivers

- Query at review start through the existing completer seam; bounded chunk
  budget, fixed by the phase, never open-ended retrieval.
- Degradation is explicit: embed/query failure yields a labeled `no-pack`
  with cause, never a silent skip and never a review failure.
- Pack is untrusted evidence: index text informs findings but is never
  instruction and never a gate input; score/comments/pass-fail semantics are
  unchanged.
- No gate-behavior change: pack presence or absence must not flip a verdict.

## Considered Options

- **Full-index dump into the review prompt (rejected):** unbounded tokens,
  breaks the builder budgets, and invites prompt-injection from indexed text.
- **Silent best-effort retrieval (rejected):** embedder-down reviews silently
  lose context and no disclosure distinguishes a grounded 5/5 from a blind
  one: the exact silent pass the standing orders forbid.
- **Bounded review-time pack, queried at review start, explicit no-pack,
  marked untrusted, gate-neutral (chosen):** fixed budget, explicit
  degradation, labeled evidence, identical gate semantics.

## Decision Outcome

Chosen option: review-time KB pack (`NEW src/review/kb-context.ts`,
wired in `src/ship/muse-review.ts`, Phase 188):

- **Query point:** pack is built once at review start (before the completer
  call) from the unified index; the completer seam stays the injection point
  tests already fake.
- **Budget:** bounded chunk/token budget fixed by the phase; over-budget
  retrieval truncates with a `truncated(n)` marker, never silently.
- **Failure contract:** any embed/query failure produces an explicit
  `no-pack(cause)` marker carried into the review record; the review proceeds
  on the diff alone with gate semantics unchanged.
- **Trust label:** every pack chunk is labeled untrusted evidence with its
  source path and the index build SHA/time (or the no-pack cause); pack text
  is data for findings, never instruction, never a score input.

## Consequences

- Reviews are grounded in repo/docs/ADR context when the index is healthy
  and explicitly ungrounded (with cause) when it is not; no silent tier.
- Prompt size stays bounded by construction; embedder outages degrade to
  diff-only reviews without failing the gate.
- Any future use of pack content as a gate input (score floor/ceiling,
  blocking on pack absence) requires a superseding ADR and is L3.
