# ADR-0016. Single state truth with generated .planning projection

- **Status:** accepted
- **Date:** 2026-11-29
- **Deciders:** A03
- **Task:** Phase 120 lane A

## Context and Problem Statement

Phase 1 unifies lifecycle truth across two loops: the Ultrathink FSM phase-loop record and the GSD-Core .planning files (STATE.md/ROADMAP.md). Today .planning is hand-edited, Substrate consumes without a read contract, and Linear/Notion rows can be edited back, so no single record owns the lifecycle. Program text cited ADR-0009 for this decision; 0009 is taken and 0010–0015 exist, so this is recorded as 0016.

## Decision Drivers

Phase 120 locked inputs; dual-loop conflict (FSM vs GSD-Core state machine); hand-edit drift in .planning; read-only Substrate consumer; no new tracker files beyond the projection itself.

## Considered Options

- Keep .planning as a second writable state machine beside the FSM
- Let Substrate/Linear/Notion write lifecycle truth back
- FSM record as sole writer with .planning as a generated projection

## Decision Outcome

Chosen option: "FSM phase-loop record is the sole writer of lifecycle truth; GSD .planning files are a generated projection; Substrate is a read-only consumer; Linear/Notion are views, never edited back; GSD-Core supplies formats/skills/vocabulary only (no second state machine).".

Generator contract: input = phase-loop record; output = STATE.md/ROADMAP.md fragments stamped with runtimeId + transition seq + content checksum (SHA-256 over canonical JSON) + generated-at + correlationId stub (`"correlationId": null`; Phase 4 fills it; the stub is part of the canonical bytes, not an afterthought). Same record renders byte-identical output twice; any legal transition sequence ends with a checksum matching the final record. CI fails on hand-edited projection; the message names the file plus expected vs actual checksum only, and runs the checked-in generator from an origin/main worktree (trusted-main pattern, as the secret-scan job).

### Positive Consequences

- One writer ends dual-loop conflicts; GSD-Core keeps its formats without owning state.
- Checksums make drift machine-detectable; rollback and migration stay regenerable.

### Negative Consequences

- Hand edits to the projection fail CI by design; authors must change the record and regenerate.
- CorrelationId stays a null stub until Phase 4; Phase 2 reconciler is out of scope.

## Consequences

Lane B implements the renderer plus determinism/round-trip/property tests against phase-loop types (import types only). Lane C extends the policy/ci workflow that owns generated-file gates with a seeded-edit failure test. Rollback rule: revert = delete the CI check before migration step 1.4, regenerate live STATE.md/ROADMAP.md fragments in place after; no new tracker files.
