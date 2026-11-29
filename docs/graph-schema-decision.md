# Graph Schema Decision: guarded versioned XML

Status: decision (locked for Wave 3 n4). Inputs: `docs/graph-state-spike.md`
(prototype A), `docs/fsm-decomposition.md` §5, `src/think/graph.ts` GoT model.
No code changes — create-only doc.

## 1. Existing uplifted-XML inventory (what exists today)

- **GoT model** (`src/think/types.ts`): `ThoughtGraph { goal, nodes[] }`;
  `ThoughtNode { id, title, kind, question, dependsOn[], thinking?, conclusion?, degraded? }`.
  8 `NodeKind`s (understand…synthesize); 6–8 nodes, 5–8 steps/node (ADR-0006).
- **XML shape** (`graphToXml`): `<GRAPH_OF_THOUGHT>` → `<GOAL>`, N×
  `<NODE id kind title degraded?>` → `<QUESTION>`, `<DEPENDS_ON>`,
  `<RATIONALE>`, `<CONCLUSION>`, plus `<WORKFLOW>` of `<WAVE n parallel>`.
  `injectGraphXml` embeds/replaces the block in uplifted prompts; no
  `graphId`, `version`, edge ids, guards, or terminal markers.
- **Execution helpers**: `topoSort`, `dependencyLevels`, `workflowWaves`
  (parallel waves); `readNodeText`/`parseNodeFill` treat closed
  `<RATIONALE>`/`<CONCLUSION>` as the decision record; failure → `ok:false`.
- **Phase loop** (`src/workflow/phase-loop.ts`): `PhaseLoopState`
  (`FSM_SCHEMA_VERSION=2`, 50-ring + cumulative counters,
  checkpoint/restore) has **no `graphId`**; `deriveLifecycle` is linear
  (phaseOrder + checkpoint + audits), not graph-shaped.
- **Decided deltas** (spike A + FSM §§1–6): optional `graphId?` +
  `GraphStatePtr { graphId, loopSeq, at }`; node substates
  (queued|running|persisted|verified|failed) as read-only projection;
  crash resume via `fsm-snapshot.json` + `STATE.md` + digest check.

## 2. Comparison criteria

1. **Validatability**: schema rejects malformed graphs before execution
   (closed markup, known kinds, acyclic edges, pinned digest).
2. **Deterministic expansion**: same XML + version → same `.planning/`
   outputs, byte-identical on re-run.
3. **Atomic States**: one cursor move = one durable snapshot
   (`fsm-snapshot.json` tmp+fsync+rename, then `STATE.md`); no half-States.
4. **Pause / resume / retry-node / abort**: resume from cursor on digest
   match; `retry_node` resets one node; `abort` → terminal `FAILED`.
5. **Ingest observability**: every transition carries seq/actor/traceId;
   refusals recorded with reason, never silent.

## 3. Minimal-DAG vs guarded-versioned — verdict: guarded

| Criterion | Minimal DAG (nodes + edges) | Guarded versioned XML |
|---|---|---|
| Validatability | weak: unknown kinds/edges pass | strict: reject on unknown kind, cycle, missing guard |
| Deterministic expansion | order-dependent, digest-less | versioned + digest-pinned, reproducible |
| Atomic States | cursor-only, no joint commit | joint commit (loop accepts ⇔ graph store accepts) |
| Pause/resume/retry/abort | resume ambiguous after edit | stale-pointer → BLOCKED until re-pinned; per-node retry |
| Observability | seq only | seq + digest + refusal record |

Verdict: **guarded versioned XML**. Minimal DAG cannot distinguish
"edited graph" from "paused graph" (stale-pointer failure in spike A) and
gives the FSM nothing to guard on. Version + digest + guards cost ~5
attributes and buy back resume safety.

## 4. Guarded schema sketch

```xml
<GRAPH_OF_THOUGHT id="gsd-n6-18-plugin-connection" version="1">
  <NODE id="n3" kind="decompose" stateBinding="planning">
    <QUESTION>…</QUESTION>
    <DEPENDS_ON>n1,n2</DEPENDS_ON>
    <RATIONALE>…</RATIONALE>
    <CONCLUSION>…</CONCLUSION>
  </NODE>
  <EDGE from="n3" to="n4" guard="state_persisted(n3)" />
  <TERMINAL id="merged" />
  <TERMINAL id="failed" />
</GRAPH_OF_THOUGHT>
```

- `graph`: `id` (stable, `NODE_ID` charset) + `version` (int, bump on edit).
- `node`: `id` / `kind` (8-way closed) / `stateBinding` (phase lifecycle hint,
  advisory only — no lifecycle↔kind mapping stored).
- `edge`: `from` / `to` (must reference known nodes, acyclic) / `guard`
  (closed vocabulary: `state_persisted`, `verified`, `ingest_acked`, …).
- `terminal`: exactly the two terminal nodes (`merged`, `failed`); every
  guard-chain must reach one (traversal termination).
- **Strict rejection rule**: any unknown kind, dangling/cyclic edge, unknown
  guard, missing terminal, or digest mismatch → `InvalidTransitionError`
  (`kind="rejection"`, `allowedEvents` listed), State unchanged; non-strict
  flag downgrades to recorded `GateOutcome` refusal only.

## 5. Expansion contract

1. **Deterministic**: validate → `topoSort`/`workflowWaves` → emit; same
   (id, version, digest) → byte-identical output. Never depend on input order.
2. **Idempotent**: re-expansion overwrites identical files; no duplicate
   sub-issues/records; safe to re-run before re-executing the cursor node.
3. **Atomic `.planning/` writes**: per-file tmp + fsync + rename;
   `fsm-snapshot.json` first, then `STATE.md`; joint commit with loop
   acceptance (loop accepts ⇔ graph store accepts, else omit pointer).
4. **Header**: every emitted file starts with
   `<!-- graph:<id> version:<v> node:<cursor> phase:<lifecycle> -->`.
5. **Manifest checksum**: `manifest.json` maps path → sha256; resume
   re-verifies manifest + graph digest before continuing from cursor.

## 6. Loop-hardening alternative — weighed and rejected

Alternative: skip the graph layer; add guards/retries/timeouts to the
existing phase loop only (cheaper, no schema change).
Rejected: it fixes single-step reliability but leaves the resume hazard
open — after any graph edit there is no (id, version, digest) to detect
staleness, so resume can continue a plan the graph no longer describes.
Cost of guarded schema is one versioned header + edge guards; hardening
alone cannot supply that evidence. Revisit only if graphs stay
human-edited-never, which contradicts the Wave 3 traversal goal.
