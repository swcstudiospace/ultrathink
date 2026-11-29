# Graph-State Loop: research spike

Status: spike only — no code changes. Read `src/workflow/phase-loop.ts`
(`PhaseLoopState`, `deriveLifecycle`, transition ring), `src/think/graph.ts`
+ `src/think/types.ts` (`ThoughtGraph`/`ThoughtNode`), `.planning/STATE.md`
(Graph Association), `src/substrate/{brief,surface}.ts`.

## (a) Three candidate meanings

### 1. Versioned snapshots of loop + graph as "state"

Claim: "Graph State" = one versioned snapshot `{ loop, graph, at, seq }`
stored per transition (event-sourced).

- For: `PhaseLoopState` already versions schema (`FSM_SCHEMA_VERSION = 2`,
  migration on first accepted transition); transition ring (`MAX_TRANSITIONS
  = 50`) + cumulative `transitionSeq`/`transitionStats` is snapshot-log
  shaped; checkpoint/restore (`checkpointPhaseLoop`/`restorePhaseLoop`) is
  already snapshot semantics.
- Against: `PhaseLoopState` has **no `graphId` field today**
  (`phase-loop.ts:126-156` — `runtimeId`, `phaseOrder`, audits, overrides,
  transitions only), despite STATE.md claiming it declares one; snapshot
  doubles persisted bytes per transition; ring eviction (50) silently drops
  history snapshots unless counters suffice.

### 2. Graph nodes AS phase-loop states

Claim: each GoT node (or wave) is a state; lifecycle =
position-in-graph (e.g. `executing[n3]`, waves as superstates).

- For: `ThoughtGraph` (`{ goal, nodes[] }`, `ThoughtNode` =
  `id/title/kind/question/dependsOn/thinking/conclusion/degraded`) already
  models DAG execution; `workflowWaves`/`dependencyLevels` give a ready-made
  superstate hierarchy; Tab6a narrative ("GSD phases use Ultrathink graph")
  points this way.
- Against: `deriveLifecycle` derives state from `phaseOrder` + checkpoint +
  audits + HTIL — nothing graph-shaped; 8 `NodeKind`s
  (understand…synthesize) do not map onto 11 `PhaseLifecycle`s
  (ready…cleaned-up); node DAG allows parallel waves, lifecycle is a single
  linear value — one of them must give.

### 3. XML GoT as the persisted transition log

Claim: `graphToXml` output is the audit trail — each accepted transition
appends/replaces a `<GRAPH_OF_THOUGHT>` block (via `injectGraphXml`)
recording rationale + conclusion per node.

- For: `graphToXml`/`injectGraphXml`/`graphSketch` already serialize the full
  graph deterministically; `readNodeText`/`parseNodeFill` already treat
  `<RATIONALE>`/`<CONCLUSION>` as the record of what was decided; matches the
  "evidence over plan" Tab6a closeout style.
- Against: XML is presentational, not queryable (no seq, no actor, no
  refusal record); `TransitionRecord`/metrics already log attempts with
  sequence numbers — XML would duplicate that in a slower format; unbounded
  rationale text breaks the bounded-ring discipline.

## (b) Two minimal prototypes (shapes + one transition, not implemented)

Prototype A — snapshot pointer (cheapest, favors meaning 1):

```ts
interface GraphStatePtr { graphId: string; loopSeq: number; at: string; }
// transition: attempt(Plan) accepted →
//   write { graphId: "gsd-n6-18-plugin-connection", loopSeq: row.transitionSeq! + 1, at: now }
```

Prototype B — node-as-state projection (favors meaning 2, read-only view):

```ts
type Projected = { lifecycle: PhaseLifecycle; atNode?: string; wave?: number };
// transition: deriveLifecycle(row) = "planning", workflowWaves(graph)[1] = ["n3","n4"] →
//   { lifecycle: "planning", atNode: "n3", wave: 1 }
```

## (c) Recommendation

Recommend **A (snapshot pointer)**: add optional `graphId?: string` to
`PhaseLoopState` (making STATE.md's claim true), store one `GraphStatePtr`
per accepted transition, keep `deriveLifecycle` untouched.

- Failure modes: stale pointer (graph edited after pointer written → pin
  graph digest alongside id); ring eviction (keep pointers inside the
  cumulative counters, not only the 50-ring); dual-write skew (loop accepts,
  graph store rejects → record pointer only on joint commit, else omit).
- Explicit non-goals: no lifecycle↔node-kind mapping (meaning 2), no XML
  persistence (meaning 3); both stay read-only projections/views.
