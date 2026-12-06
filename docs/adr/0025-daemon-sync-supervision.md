# ADR-0025. Daemon sync supervision

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.37 (`.planning/milestones/v1.37-CONTEXT.md`: `sync_triggers = daemon`)

## Context and Problem Statement

The locked decision adds a background sync process (watcher/timer) plus manual
`kb sync` and post-merge reconcile, and names the daemon a new long-lived
component whose supervision, logging, and failure behavior are in-scope
deliverables. An unsupervised watcher risks duplicate builders, lock pileups,
and silent staleness: the exact silent passes the standing orders forbid.

## Decision Drivers

- Locked CONTEXT.md: daemon (watcher/timer) plus manual `kb sync` plus
  post-merge reconcile; supervision, logging, failure behavior in scope.
- Carried-over discipline: `.lock` serializes builders; atomic last-known-good
  swap; serve-whatever-is-indexed with SHA/time disclosure.
- Operability: exactly one builder at a time, bounded retries, and logs an
  operator can act on (cause plus resume path, per the no-silent-passes rule).

## Considered Options

- **Cron-only rebuilds, no watcher (rejected):** simplest supervision but no
  freshness between ticks and no post-merge reconcile hook; rejects the locked
  watcher/timer trigger.
- **Watcher that rebuilds in place with no supervision (rejected):** races
  concurrent builders, corrupts or half-writes the live DB, and goes stale
  silently on failure.
- **Supervised daemon: single-flight watcher/timer, all triggers funneled,
  backoff, last-known-good, structured logging (chosen):** one component owns
  freshness end to end with explicit failure behavior.

## Decision Outcome

Chosen option: supervised daemon (`NEW src/kb/daemon.ts`, manual trigger in
`src/kb/cli.ts`, Phase 185):

- **Triggers funneled:** file watcher (debounced), interval timer, manual
  `kb sync`, and post-merge reconcile all enqueue the same single-flight
  build job; concurrent triggers coalesce, never run parallel builders.
- **Single-flight + lock:** the daemon respects the carried-over `.lock`; a
  second builder (e.g. a manual run during a daemon build) exits with
  `locked(holder, since)` instead of queuing behind it unboundedly.
- **Backoff:** consecutive build failures back off with jitter up to a stated
  ceiling; each failure logs cause plus resume path and updates the disclosed
  staleness (index time stops advancing; visible, not silent).
- **Last-known-good:** a failed build never touches the serving DB; rollback
  is automatic by keeping the previous good artifact; the state row keeps its
  SHA/time so staleness is measurable.
- **Logging:** structured events (trigger, start, done/fail with cause,
  swap, skip-unchanged-SHA) suitable for the operator to tail; no secrets or
  file contents in logs.

## Consequences

- Freshness is one component's responsibility with one log to read; post-merge
  reconcile is a trigger, not a separate pipeline.
- Embedder-down builds still complete as lexical-capable indexes labeled with
  cause (per ADR-0023), so the daemon never blocks serving on the Mini.
- Long-lived-process concerns (restart, crash recovery via lock staleness
  detection, clean shutdown mid-build keeping last-known-good) are acceptance
  criteria of Phase 185, not follow-ups.
