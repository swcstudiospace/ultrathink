# Correlation ID lookup

One uplift mints exactly one graph-level id
(`corr_<9-char base36 ms-epoch>_<4-char base36 random>`, ADR-0018) and
stamps it everywhere: FSM record, projection stamp, Linear footer,
Notion row, uplift XML header, graph node metadata, handoff payloads.
Given an id, work outward from the cheapest local hit to the trackers.
Use only the commands below — never invent gateway calls or schema fields.

## 1. Validate the id

```bash
bun -e 'import { isCorrelationId, parseCorrelationId } from "./src/workflow/correlation.ts";
  console.log(parseCorrelationId("corr_<paste time+random parts here>"))'
```

A non-null result confirms the format and prints the mint timestamp
(`mintedAtMs` / `mintedAtIso`) — a rough lower bound for when the uplift
ran. `null` means the token is not a graph-level id (it may be the
unrelated omp transport `correlationId`, an opaque per-invocation string).

## 2. FSM record (source of truth)

```bash
rg -l "corr_<id>" .planning/ src/workflow/
```

The record holding the id is lifecycle truth; read its `phaseOrder` and
status there. No record contains the id → the uplift predates Phase 123
or the id was mistyped; fall back to the graph id in the same log line.

## 3. Linear issue

Search issues for the footer fragment `corr <id>` (the footer is
`ultrathink graph <graphId> · node <nodeId>[ · step <n>] · corr <id>`,
so the legacy `ultrathink graph <graphId>` query still works):

```bash
rg "corr_<id>" -- .planning/  # recover the graph id first if needed
```

then open the issue whose description footer contains that graph id.
The footer is written by `footer()` in `src/track/create.ts`.

## 4. Notion card

Filter the tracking database on the row property holding the graph id
(the gateway's existing writable fields only — no new properties were
added for correlation ids), or search the card body for `corr_<id>`.
Row-property names live in `CORE_PROPERTIES` in `src/track/create.ts`;
check there before filtering.

## 5. Future swarm / realm / substrate artifacts

Sibling halves (swarm Phase 4, realm Phase 5, substrate Phase 7) consume
this contract as readers: they stamp the same `corr_` id on their
artifacts but never mint or reinterpret it. Trace them the same way:

```bash
rg -l "corr_<id>" <their checkout or artifact dir>
```

If a sibling artifact carries the id without a local record, the FSM
record from step 2 remains the authoritative state — treat the sibling
copy as a pointer back to it.
