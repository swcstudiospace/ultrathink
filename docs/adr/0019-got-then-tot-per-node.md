# ADR-0019. Graph of Thought, then Tree of Thought per node

- **Status:** accepted
- **Date:** 2026-12-05
- **Deciders:** HITL (owner)
- **Task:** [SPE-44208](https://linear.app/swcstudio/issue/SPE-44208/n4-per-node-tot-upgrade-design) (graph `ut-6141c0afaa-60e64e44`)

## Context and Problem Statement

Until now the think pipeline ran Graph of Thought (GoT) decomposition and
then filled each node with a single Chain of Thought (CoT) completion: one
linear rationale of 5-8 numbered steps plus a conclusion, where each step
becomes a tracker Sub-Issue. A single completion commits to the first
reasoning line the model produces - there is no competing candidate to
compare it against, so a node whose first take misses an edge case, drifts
out of its scope, or contradicts a predecessor is filled that way anyway.

The owner judged that a small tree search per node - several independent
candidate fills plus an explicit selection between them - will prompt
better node rationales than one linear chain, and accepted the extra
completions this costs (see Consequences).

This is unrelated to the Tree-of-Thought PRD stage removed by ADR-0002:
that stage generated a PRD per Sub-Issue after the graph was filled. This
decision changes only how each node itself is filled.

## Decision Drivers

Locked SPE-44208 inputs: GoT decomposition, Graph IDs, the node/step
windows (ADR-0006), the step → Sub-Issue mapping, the graph XML, and the
existing fill retry/degrade/repair semantics all stay unchanged; branches
must be independent completions so a selector has real candidates to
score; every successful branch is retained on the node for audit; the
cutover is clean - no `COT_*` aliases and no `cot|tot` config mode;
backward compatibility is kept only for parsing stored legacy completions
(the `thinking` / `chain_of_thought` tags).

## Considered Options

- **Keep per-node CoT (status quo):** cheapest at 1 prompt per node, but
  keeps the single-take weakness above.
- **Single-call in-head ToT:** one completion that sketches several
  branches and picks one itself. No extra calls, but the branches are not
  independent, none is a complete scored candidate, and there is nothing
  verbatim to retain or audit.
- **Depth-2 expansion:** expand each branch again before selecting. More
  search, but multiplicatively more prompts and selection noise; rejected
  for cost/noise and to be revisited only with evidence depth-1 is
  insufficient.
- **Configurable `cot|tot` mode:** keeps both engines selectable. Rejected:
  two fill engines to maintain, prompt, and test indefinitely for a
  behavior the owner has already chosen.
- **Depth-1 multi-call ToT (chosen):** 3 independent branch completions
  per node under fixed lenses, then 1 selector completion. Full-success
  cost is 4 prompts per node.

## Decision Outcome

Chosen option: depth-1 Tree of Thought per node, after the unchanged GoT
decomposition (`src/think/prompts.ts`, `src/think/types.ts`,
`src/think/graph.ts`):

- **Branches:** each node is filled by `TOT_BRANCHES = 3` branch
  completions under the `TOT_BRANCH` prompts (`buildTotBranchSystemPrompt`
  / `TOT_BRANCH_SYSTEM_PROMPT`), one per fixed lens - **direct** (the
  straightforward fill), **robust** (edge cases and failure handling),
  **complete** (fullest coverage of the node's scope). Each branch returns
  the same fill shape and output XML as the old CoT fill (numbered
  rationale steps within the existing step window, plus a conclusion).
- **Selection:** one selector completion under the `TOT_SELECTOR` prompts
  (`buildTotSelectorSystemPrompt` / `TOT_SELECTOR_SYSTEM_PROMPT`) scores
  the surviving branches on correctness to the node's scope, edge/error
  completeness, consistency with predecessors plus actionability, and
  minimal scope creep. It returns exactly
  `<selection><selected>k</selected><reason>…</reason></selection>` with
  `k` 1-based; `parseBranchSelection` converts it to the 0-based index.
- **Node fill:** the selected branch verbatim becomes the node's
  rationale/conclusion (its steps become the Sub-Issues, as before). All
  successful branches and the selected index are retained on the node
  (`branches`, `selectedBranch`) so the rejected candidates stay auditable.
- **Degenerate cases:** exactly one surviving branch is used directly with
  no selector call; zero surviving branches follow the pre-existing fill
  retry/degrade/repair semantics unchanged.
- **Clean cutover:** `buildCotSystemPrompt` / `COT_SYSTEM_PROMPT` are
  removed with no aliases, and the stage metric `per-node-cot` is renamed
  `per-node-tot`. The only backward compatibility kept is parsing stored
  legacy completions (`thinking` / `chain_of_thought` tags).

## Consequences

- **Prompt count:** full-success prompts per planned prompt rise from
  `1 + N` to `1 + 4N` for N nodes (3 branches + 1 selection per node),
  plus uplifts where double-uplift applies. The owner accepted this cost
  explicitly; the flight throttle still bounds concurrent provider calls
  when configured, so the increase is in total calls, not unbounded
  parallelism.
- **Unchanged contracts:** Graph IDs, node/step windows (ADR-0006), the
  step → Sub-Issue mapping, graph XML, and degrade markers are all
  unchanged - downstream tracking, rendering, and stored-plan consumers
  see the same shapes, with `branches` / `selectedBranch` as additive
  node fields.
- **Auditability:** every node's rejected branches and the selector's
  pick are stored on the node, so a surprising fill can be inspected
  against the candidates it beat.
- **Rollback:** reverting means restoring the single-completion fill;
  plans already stored with `branches` / `selectedBranch` still parse,
  since branch fills use the legacy fill XML.

## Amendment: 5-branch widening

Owner HITL widened the tree from 3 to 5 branches on all nodes
(`TOT_BRANCHES = 5`): the three original lenses plus **contrarian**
(steel-man the strongest objection and resolve it) and **evidence**
(ground every step in observable repository evidence). The selector,
scoring rubric, degenerate cases, and per-node retry/repair semantics
are unchanged - only the candidate pool grows. Full-success cost rises
from `1 + 4N` to `1 + 6N` prompts; per-node attempt budget still caps
a failing attempt, with the repair pass as the backstop, so the extra
cost applies to fills that succeed, not to unbounded retries.
