# FSM Decomposition (graph-state loop)

Source truth: `src/workflow/phase-loop.ts` (`PhaseLifecycle` + transition ring,
`FsmError`, `MAX_TRANSITIONS=50`, `FSM_SCHEMA_VERSION=2`); prototype A in
`docs/graph-state-spike.md`; `.planning/STATE.md` Graph Association. `PhaseLoopState`
has no `graphId` today — this doc assumes spike A lands (`graphId?` + `GraphStatePtr`).

## 1. States

Top-level (maps to `PhaseLifecycle`): `IDLE` (ready) → `PLANNING`
(discussing/planning) → `READY` (planned, pre-execution) → `EXECUTING` →
`VERIFYING` → `MERGED` (completed) | `FAILED` (quarantined/corrupt path).
Cross-cutting: `BLOCKED` (open HTIL/audit-fail), `CI_WAIT` (verify dispatched,
awaiting external signal). Terminal: `MERGED`, `FAILED` accept no events.

Per-node substates (node-as-state is a read-only projection, spike meaning 2
rejected as storage): `queued | running | persisted | verified | failed`,
keyed by `nodeId`. Top-level `EXECUTING`/`VERIFYING` = fold over node states;
parallel waves allowed, top-level stays single-valued.

## 2. Events

`graph_validated`, `node_start`, `node_done`, `state_persisted`,
`ingest_acked`, `verify_pass`, `verify_fail`, `blocker_raised`,
`hitl_resolved`, `abort`, `retry_node`.

## 3. Transition table [from, event, guard, to]

| From | Event | Guard | To |
|---|---|---|---|
| IDLE | graph_validated | graph digest pinned | PLANNING |
| PLANNING | node_done | all plan nodes `verified` + `state_persisted` | READY |
| READY | node_start | `graphId` set + prior State persisted | EXECUTING |
| EXECUTING | node_done | node output persisted (`state_persisted` seen) | EXECUTING |
| EXECUTING | state_persisted | — | EXECUTING |
| EXECUTING | ingest_acked | `state_persisted` seen for node | VERIFYING |
| VERIFYING | verify_pass | audit cited by id (LIFE-02) | MERGED |
| VERIFYING | verify_fail | — | BLOCKED |
| EXECUTING/VERIFYING | blocker_raised | HTIL open recorded | BLOCKED |
| BLOCKED | hitl_resolved | open HTIL set empty | EXECUTING |
| BLOCKED | retry_node | node reset persisted | EXECUTING |
| EXECUTING | abort | owner/operator decision recorded | FAILED |
| CI_WAIT | ingest_acked | external signal digest matches | VERIFYING |
| *_nonterminal* | abort | decision recorded | FAILED |

Advance-only-on-persisted-verified-State: `READY→EXECUTING`,
`EXECUTING→VERIFYING`, `VERIFYING→MERGED` all require the latest
`fsm-snapshot.json` + `STATE.md` snapshot durably written for the current
`graphVersion/nodeId/cursor` (guard fails → stay, record refusal).

## 4. Entry/exit actions

Entry: snapshot `.planning/STATE.md` section + append `TransitionRecord`
(seq, from/to, event, actor, traceId); bounded ring (50) + cumulative counters.
Exit: audit strip (redact secrets), verify snapshot digest matches in-memory
row before commit (CAS; lost race → reload, refuse duplicate). Terminal entry:
`MERGED` writes close record (audit id or live quorum decision); `FAILED`
quarantines corrupt copy, writes nothing further.

## 5. Crash resume

Atomic commit: write `fsm-snapshot.json` tmp + fsync + rename, then `STATE.md`
snapshot; resume loads snapshot `{ graphId, graphVersion, nodeId, cursor,
verdict, loopSeq, digest }`, re-derives lifecycle (`deriveLifecycle`), and
continues from `cursor` iff digest matches graph store — else stay `BLOCKED`
(stale pointer) until re-pinned. Checkpoint (`checkpointPhaseLoop`) → paused;
`restorePhaseLoop` reports restored vs quarantined.

Traversal (Graph State Loop): validate XML graphs first, expand to
`.planning/` markdowns, then traverse node-by-node as FSM transitions.
`Graph` = XML nodes/edges/guards; `State` = markdown + `fsm-snapshot.json` +
Substrate LightRAG pointer. Re-validate expansion idempotence before
re-executing the cursor node.

## 6. Flagged-strict mode

Strict (default): any illegal `[state, event]` throws `InvalidTransitionError`
(a `FsmError` with `kind="rejection"`) and changes nothing:

```ts
{ name: "InvalidTransitionError", fromState, event, allowedEvents: nextEvents(state) }
```

Non-strict (flag off): same refusal recorded as `GateOutcome` refusal with
reasons, no throw. Terminal states have `allowedEvents: []`; corrupt records
throw `PhaseLoopCorruptError`, never `InvalidTransitionError`.
