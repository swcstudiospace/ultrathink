# SUMMARY - Wave 2 U-SHAPE (P-SPE-23, enhancements 1-3: SPE-47652, SPE-47653, SPE-47654)

Core run: run-20261211T023857Z-62717b31 · Branch: `wave2/u-shape` · Worktree: `/tmp/w2-u-shape` (VPS)
Benchmark baseline stamp: origin/main HEAD `290ceaff0723dd32836c9f8797a2c956b6ffad6c` (PR #502, P-SPE-21 driver scoring) at branch time. The local clone's own main was stale at 3fe7e7b3; origin/main is the baseline used.

## What was built, per enhancement

### (1) GoT node-count discipline - SPE-47652 (SHAPE §2)
- `MIN_NODES` 6 → 5 in `src/think/types.ts` (MAX_NODES stays 8); header comment now points at the ADR-0006 amendment.
- ADR-0006 amendment note appended to `docs/adr/0006-restore-dense-uplift-defaults-6-8-nodes-no-truncation.md` (D-S1 default: drafted WITH the change). FALLBACK_GRAPH unchanged at 6 nodes (inside the new window, per §2.1).
- Graph prompt (`buildGraphSystemPrompt`, `src/think/prompts.ts`) now says "5 to 8 nodes" and carries the §2.2 sizing table as normative prompt text, including the no-padding rule and the §2.3 breadth-over-depth level guidance.
- `prescribedNodeCount(signals)` in the new `src/think/shape.ts` implements the §2.2 sizing table in code (highest matching row; the exact 5-row is checked first because the 6-row's "1-2 surfaces" wording would otherwise swallow it). Node-kind inventory untouched (D-S5 closed; the pre-existing `aggregate`/`refine` kinds remain).

### (2) Variable ToT branching 5-8 per node - SPE-47653 (SHAPE §§3-4)
- New `src/think/shape.ts`: the 8-lens set (5 base lenses retained verbatim + second-pass variants `robust-2`, `evidence-2`, `complete-2` per §3.1/D-S2), the §4.1 allocation table by node kind (understand 6, decompose 5, generate 7, compare 7, critique 8, synthesize 6; pre-existing kinds outside the table: aggregate 6, refine 5), and `allocateBranches()` implementing the hard Σ ≤ 48 ceiling with the §4.2 trim order (parallel generates → 5, compare → 6, synthesize → 5, understand → 5; critique never below 6, nothing below 5).
- `src/think/pipeline.ts`: branch payloads now carry `of="<allocated count for this node>"` instead of the global constant; `attemptBranches()` fans out the node's allocated count. `MIN_BRANCHES`/`MAX_BRANCHES` added to types.ts; `TOT_BRANCHES` is now the floor alias. Selector fallback lens order extended with variants ranked after their base lens (§5.1).

### (3) Call-shape orchestration - SPE-47654 (SHAPE §§5-7)
- Wave-bundled selection (§5.2): fills now run level by level in both the sequential and concurrent paths (`fillWave`). A wave with >1 node needing selection makes exactly ONE selector call with the new `TOT_WAVE_SELECTOR_SYSTEM_PROMPT` and the `<selections><selection node="…">` reply format (§5.2); a node missing/out-of-range in the reply falls back for that node only. A wave of one node uses the per-node selector, preserving the legacy retry/SelectorFailedError semantics exactly. Score-margin skip NOT adopted (D-S3).
- Host seam (`src/host/grokbot.ts`): the wave selector prompt classifies as stage `tot-select`; `validateWaveSelection()` validates `<selections>` replies at the journal boundary.
- F5 fix (§5.4): every filled node now records `totEvidence` - allocatedBranches, EVERY branch (index, lens, steps, conclusion, survived), and a non-null `selectedBranch` {index (1-based), lens, reason (verbatim; fixed literal + attempt count for fallback mode), selectorMode: wave-bundled | single-survivor-skip | fallback-lens-order}. `services/ultrathink/engine/graph-view.ts` now surfaces `totEvidence` in the GraphView (bounded like other fields; older records without recorded verdict metadata omit it rather than inventing one).
- Shape record (§7): `graph.shape` + `ThinkResult.shape` carry {shapeEdition "got-tot-shape/1", nodeCount, branchBudget {ceiling 48, used}, topLevelCalls: null (never an estimate - §7.1, until P-SPE-22 journaling supplies a measured count), dependencyLevels, flags[]}. Flags are record-only (D-S4): node_count_out_of_range, node_count_below_sizing_table (when prescribed signals are supplied), branch_count_out_of_range, branch_budget_exceeded, wave_depth_exceeds_call_budget, tot_evidence_missing, selector_fallback_used.

## Files changed
- `src/think/shape.ts` (new) + `src/think/shape.test.ts` (new, 14 tests)
- `src/think/types.ts`, `src/think/pipeline.ts`, `src/think/prompts.ts`, `src/think/graph.ts` (parseSelectionReply: index + reason)
- `src/host/grokbot.ts` (stage classification + wave-reply validation)
- `services/ultrathink/engine/graph-view.ts` (totEvidence in the view)
- `docs/adr/0006-…md` (amendment note)
- Tests updated where the shape change legitimately changed counts/fixtures: `src/think/pipeline.test.ts`, `src/think/types.test.ts`, `src/host/grokbot.test.ts`, `services/ultrathink/engine/headless.test.ts` (scripted fakes now answer the wave selector prompt; per-node call-count expectations recomputed from the §4.1 allocations - each updated expectation is commented with its arithmetic).

## Test results (commands + exit codes)
- `bunx --package typescript@5.9.3 tsc --noEmit` (repo `check` script): EXIT 0.
- `bun test src/think/shape.test.ts`: 14 pass / 0 fail (sizing table, allocation + ceiling trim, wave-selection parsing, shape flags, wave-bundled end-to-end with totEvidence assertions).
- `bun test src/think/pipeline.test.ts src/think/types.test.ts`: all pass (after the count-expectation updates above).
- `bun test --timeout 60000 src/host/grokbot.test.ts src/think/double-uplift.test.ts src/think/history.test.ts`: all pass. NOTE: at the default 5 s per-test timeout, 5 grokbot tests flaked as timeouts on this VPS under load (load average ~7, parallel programme work); the same tests pass individually (e.g. graph_register payload: 6 pass) and pass with a 60 s timeout. No assertion failures.
- `bun test --timeout 60000 services/ultrathink/engine/headless.test.ts services/ultrathink/engine/graph-view.test.ts`: all pass (after the shape.test sizing fix).
- `bun run check:services` (services tsconfigs): EXIT 0.
- `bun run lint` (biome check --error-on-warnings): EXIT 0 (after `bun run format` on the touched files).
- Full suite `bun run test`: 13,236 tests, 13,216 pass, 7 fail, EXIT 1. All 7 failures are ~5 s default-timeout expiries under VPS load (load average ~7) in areas untouched by this change (grok-bot answers/track-bridge, headless upstream breaker, tokenOpt session_start). Standalone re-run of those exact files with `--timeout 60000`: 209 pass / 0 fail, EXIT 0 - load flakes, not regressions.
- Post-format re-run of every area this change touches (`bun test --timeout 60000 src/think/ src/host/ src/claude/hook.test.ts services/ultrathink/engine/ services/ultrathink/routes/app.test.ts services/ultrathink/chaos/pipeline/drive.test.ts`): 1,996 pass / 0 fail, EXIT 0.
- Fan-out bounds follow the new ceiling: the per-flight throttles and the branch-selection validator that were sized from the fixed TOT_BRANCHES=5 now use MAX_BRANCHES=8 (hook MAX_FLIGHT_CONCURRENCY, grokbot journal throttle; omp native completer cap stays TOT_BRANCHES=5), with their tests updated to the new cap (halving 8 -> 4 included).

## Benchmark (SHAPE §8; derived method, labelled - no live re-run was possible)

Benchmark set: the 10 real planned briefs from the FORENSIC §2 session record. Method: baseline branches/calls counted from each recorded graph (FORENSIC method); new-shape figures DERIVED by applying §4 allocations (with the §4.2 trim) and the §6 sequence (calls = 4 + levels + select-levels; baseline calls = 4 + levels + per-node selectors) to the same recorded graphs. Nothing here is a measured live re-run: the client-answered loop needs a host model in the loop, and per-plan invocation counts remain unmeasurable until P-SPE-22 journaling lands (F7). Quality proxies available without a re-run: stage completion and answer acceptance are the recorded sessions' own outcomes (10/10 planned).

| Brief (session) | Nodes | Levels | Baseline branches (5/node) | Baseline calls (derived) | New branches per node (Σ) | New calls (derived) | totEvidence baseline → new |
|---|---|---|---|---|---|---|---|
| 167a6ef2 GoT×ToT/XML upgrade programme | 7 | 5 | 35 | 16 | 6/5/7/7/7/8/6 = 46 | 14 | 0/10 → recorded (by construction + e2e test) |
| 4396bfbc USSR Toolkit site build-out | 7 | 4 | 35 | 15 | 6/5/7/7/7/8/6 = 46 | 12 | 0/10 → recorded |
| 5ab1443b Katalyst v0.2 | 8 | 4 | 40 | 16 | 6/7/5/6/6/5/8/5 = 48 | 12 | 0/10 → recorded |
| 866a69b9 gsd-pstack Core catalogue | 7 | 6 | 35 | 17 | 6/5/5/7/8/5/6 = 42 | 16 | 0/10 → recorded |
| a649934b Katalyst v0.4 full-stack | 8 | 5 | 40 | 17 | 6/5/7/5/5/8/6/6 = 48 | 14 | 0/10 → recorded |
| b9f0f2b9 Multi-provider Code Review | 7 | 4 | 35 | 15 | 6/5/7/7/7/8/6 = 46 | 12 | 0/10 → recorded |
| c8e8ca0a Smoothness programme | 7 | 6 | 35 | 17 | 6/5/5/7/8/5/6 = 44 | 16 | 0/10 → recorded |
| d9589449 KB module programme | 7 | 4 | 35 | 15 | 6/5/7/7/8/5/6 = 44 | 12 | 0/10 → recorded |
| de792867 Core dispatch programme | 7 | 5 | 35 | 16 | 6/5/7/7/7/8/6 = 46 | 14 | 0/10 → recorded |
| eafbd9ea Substrate connector programme | 8 | 6 | 40 | 18 | 6/5/7/5/8/5/6/6 = 48 | 16 | 0/10 → recorded |
| **Mean** | **7.3** | **4.9** | **36.5** | **16.2** | **45.8** | **13.8** | |

### Verdicts against the §8 targets
- Branches per node 5-8 by kind, Σ ≤ 48: **MET (derived)** - every brief's allocation lands in range; the three 8-node briefs hit exactly 48 after the trim rule.
- totEvidence on 100% of nodes with non-null selectedBranch: **MET by construction and by the new end-to-end test** (every filled node in the test run carries complete totEvidence; the `tot_evidence_missing` flag guards regressions). Not measured on live plans - no live re-run was run.
- Top-level calls ~8-9: **REFUTED for the recorded graph structures.** Wave-bundling cuts derived calls 16.2 → 13.8 on average (−2.4/plan), but the recorded graphs run 4-6 dependency levels, not the ≤3 the §6 budget assumes. The 8-9 figure holds only for graphs that meet the §2.3 level guidance (now normative prompt text); on the baseline graphs as recorded, it does not. Reported as refuted, not rationalised: the remaining gap is graph depth, which is a graph-stage behaviour the prompt text now instructs but only a live re-run can evidence.
- Node distribution 5-8 per the sizing table: **NOT MEASURED** - the recorded graphs were produced under the old 6-8 prompt (7-8 observed). Whether the new prompt sizes small briefs to 5-6 requires a live re-run of the benchmark briefs through the client-answered loop, which was not run in this unit.

## Deferred / not done
- §7.2 `provenance` block (correlationId / planDigest / specDigest) and `stageMetrics` surfacing: NOT in this unit's scope (enhancement 10 territory); the `shape{}` + `totEvidence` fields were implemented in this repo's own record path (SessionRecord.graph via runThink), so the D-S6 stop condition (record-writing living in the connector bin/ driver) did not trigger - the driver only ferries `{result, graph}`, and both now carry the new fields. The joint-schema coordination with P-SPE-22 journaling remains: `topLevelCalls` stays null until its journal lands.
- Live benchmark re-run: deferred (see above) - needs a host-model loop run per brief; labelled derived instead.
- No changes to `src/ship/` (P-SPE-21) or the Muse-machine connector `bin/` (P-SPE-22), and no `.gsd/`/`.planning/` state touched.

## Merge gate
Merge ONLY at Code Review 5/5 + all-green CI. Known environment fact at build time: Muse review quota exhausted until 14 Dec (429s), Qwen/OpenRouter legs crash E2BIG - if the gate cannot be reached, this PR stays OPEN with the gate state recorded in the PR body. No 5/5 is claimed unless it happened.
