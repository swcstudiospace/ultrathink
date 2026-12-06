# Loop Contract (F1)

Generated from the FSM code in src/workflow/phase-loop.ts by `bun run gen:loop-contract`. Do not edit by hand: the drift check (`bun run check:loop-contract`, and the Loop contract drift step in CI) fails when this file or the JSON artefacts diverge from the code.

- Contract: loop-contract, artefact version 1
- FSM schema version: 3
- Contract digest: aff1a038214ee141473cb8fc9ebe8eb770bc8c48a64dc14a5f60ff4d135abff3
- Guard catalogue digest: 32e190d7d9ee3e3d684ea2da8bf9962762587bccaae6a5d9155f2f91029b91f5

## Phases

| Phase | Runs in lifecycle |
| --- | --- |
| Discuss | discussing |
| Plan | planning |
| Execute | executing |
| Verify | verifying |
| Ship | completed |

## Lifecycles

ready, discussing, planning, executing, verifying, awaiting-decision, blocked, paused, failed, completed, cleaned-up

## Transitions

| From | Event | To | Answer id required | Recorded |
| --- | --- | --- | --- | --- |
| ready | attempt(Discuss) | discussing | no | yes |
| discussing | attempt(Plan) | planning | no | yes |
| planning | attempt(Execute) | executing | no | yes |
| executing | attempt(Verify) | verifying | no | yes |
| verifying | attempt(Execute) | executing | no | yes |
| verifying | confirmShip | completed | no | yes |
| verifying | recordAudit | verifying | no | yes |
| verifying | open(HTIL) | awaiting-decision | no | yes |
| awaiting-decision | resolve(HTIL) | ready, discussing, planning, executing, verifying, blocked | yes | yes |
| awaiting-decision | escalate(HTIL) | awaiting-decision | no | yes |
| blocked | confirmShip | completed | no | yes |
| blocked | recordAudit | blocked | no | yes |
| blocked | open(HTIL) | awaiting-decision | no | yes |
| paused | restore | ready, discussing, planning, executing, verifying, awaiting-decision, blocked | no | yes |
| completed | cleanup | cleaned-up | no | yes |

Terminal states (failed, cleaned-up) accept no transitions and so have no rows above.

## Transition event envelope

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| at | string (ISO 8601) | yes | Caller-supplied timestamp of the attempt; the decision stays clock-free. |
| from | PhaseLifecycle | yes | Lifecycle state the attempt was made from. |
| event | string | yes | The matrix event name, for example attempt(Verify) or confirmShip. |
| to | PhaseLifecycle | yes | Lifecycle state the attempt is recorded as moving to. |
| accepted | boolean | yes | Whether the transition was accepted. |
| refusals | string[] | yes | Refusal prose from the guard catalogue; empty on accepted records. |
| seq | number | no | Monotonic sequence within the loop, assigned on append; absent on legacy records. |
| source | "omp" | "ship" | "direct" | no | Origin of the call, when the caller supplied it. |
| traceId | string | no | Caller-supplied correlation id; the F4 trace joins on it. |
| refusalCodes | string[] | no | Refusal reasons as codes, on refused records recorded with recordRefusals. |
| graphPtr | GraphStatePtr | no | Snapshot pointer; present only on accepted transitions whose joint loop and graph-store commit succeeded. |

The graphPtr field, when present, carries a GraphStatePtr:

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| graphId | string | yes | Stable graph id the transition ran against. |
| loopSeq | number | yes | The loop sequence the transition was recorded under. |
| at | string (ISO 8601) | yes | Caller-supplied timestamp of that transition. |
| graphDigest | string | no | Pinned graph digest; absent when the caller pinned none, and then no staleness check applies. |

## Guards

The guard catalogue is its own artefact (guard-catalogue.json, digest 32e190d7d9ee3e3d684ea2da8bf9962762587bccaae6a5d9155f2f91029b91f5): plan-gate, ship-confirmation, htil-sla, quorum, workbook-complete, budget-gate, train-proof. Regenerate it with 'bun run gen:guard-catalogue'.

## Conformance corpus

conformance-corpus.json holds 130 transition walks (22 legal, 108 illegal) generated from the state matrix by `bun run gen:conformance-corpus`. Every project's FSM tables run this corpus (F3): legal walks must reach their named final state, illegal walks must be rejected at the named step. This repo's reference runner is src/workflow/conformance-corpus.test.ts, which executes the walks against the FSM's own replay engine.

## Regenerating

- `bun run gen:guard-catalogue` writes guard-catalogue.json
- `bun run gen:loop-contract` writes loop-contract.json and this README
- `bun run gen:conformance-corpus` writes conformance-corpus.json
- `bun run check:loop-contract` rebuilds all three artefacts and fails with a diff on any divergence

