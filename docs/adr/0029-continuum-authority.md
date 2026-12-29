# ADR-0029. The continuum drives orchestration, not the loops

- **Status:** accepted
- **Date:** 2026-12-30
- **Deciders:** HITL (owner)
- **Task:** v1.45 (CONT-45-01 to CONT-45-09), phases 210 to 217

## Context and Problem Statement

The owner asked for loops to be replaced by continuums, so a crashed run picks up where it left off.
Earlier work added ledgers, review nodes and XState charts. On `329bf3b` they mostly record beside the
loops that still drive the work: the CI fix loop is a `for (;;)` in `src/ship/muse-fix-loop.ts`, the
review chart has no production caller, the planning chart is a shadow that is off by default, and a
planning run saves nothing until its graph, fill and clarify stages finish.

## Decision Drivers

- A killed run resumes without paying again for a model answer it already has.
- It works offline, inside plugin hosts that never run `bun install`, and in CI.
- One transition table. The vendored kernel phase machine (SPEC 1.0.0, machine 1.1.0) stays it.
- Merge gates and review scoring do not change.

## Considered Options

1. **A statechart per loop.** Cheap to start, but keeps one storage format per loop and repeats the
   pattern that left the charts unused.
2. **A local event-sourced continuum.** One append-only log per run, folded by the kernel; XState
   actors supervise the work; exports to Substrate, Databend and JetStream are derived.
3. **Substrate or Databend as the authority.** Closest to the estate specification, but an outage or
   an offline host stops work.

## Decision Outcome

Option 2.

- **Log.** Each run has an append-only event log. Writes are locked and durable, events have stable
  ids, and a torn or corrupt entry is set aside, never silently replayed.
- **Fold.** State is rebuilt from the log. A persisted XState snapshot is only a cache.
- **Record first.** A transition is written before the actor moves. A side effect records its intent
  before it runs and its receipt after.
- **Actors.** A graph actor supervises one actor per node. Model calls are invoked actors, so a resume
  starts only the nodes with no stored result.
- **Interruption.** An interrupted run is `held`, never `failed`.

A loop is removed only after its continuum passes a kill-and-resume test and gives the same outcomes
on the existing tests.

## Consequences

- `xstate` must load without `node_modules` wherever an entry point needs it.
- The loop contract other projects read did not have to change for the phase loop (phase 216): the
  statechart accepts every row of it. A later change to the contract waits for an owner decision.
- The round cap of 5 (ULTRATHINK-162) replaces the no-round-cap statement in ADR-0028.
