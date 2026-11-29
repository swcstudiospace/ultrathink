# Architecture Patterns — Structural Standards

SOTA code-quality program · graph `ut-26dda18058` · Linear SPE-40534 ([n4] Structure and architectural patterns).

These standards govern how code is organized under `src/`. They are
docs-only: they describe where code lives and when to split it, not runtime
behavior.

## 1. Module boundaries (top-level `src/` dirs)

Each top-level directory owns exactly one responsibility. Cross-imports must
respect the direction below: higher-level orchestrators import lower-level
mechanisms, never the reverse.

| Directory | One-line responsibility |
|---|---|
| `src/workflow/` | FSM run lifecycle: phase loop, run store, worktree locks, readiness gates. |
| `src/think/` | Planning-graph core: graph model, pipeline, prompts, uplift passes. |
| `src/host/` | OMP host runtime: session hosting, rendering, flight control, cross-session coordination. |
| `src/substrate/` | Shared substrate client: brief/contract/surface/inject primitives other layers compose. |
| `src/pstack/` | Parallel-stack execution: dispatcher, background hosts, outcomes, phase summaries. |
| `src/swarm/` | Agent-swarm orchestration: lanes, teams, commands, run/skill/skip routing. |
| `src/uplift/` | Plan-uplift tooling: prompt/run/detect/fallback passes over stored plans. |
| `src/track/` | Run tracking and closeout: gateway, pending set, verification matrix, observability, sync. |

Evidence: `src/` listing at time of writing shows `workflow/ think/ host/
substrate/ pstack/ swarm/ uplift/ track/` alongside narrower siblings
(`config/ doctor/ ship/ gateway/ …`). New code belongs in the narrowest
matching directory above; a new top-level dir requires a README justifying why
none of the existing eight fits (see §2).

Rules:

- A module exposes its contract through its named exports (`brief.ts`,
  `contract.ts`, `surface.ts` pattern in `src/substrate/`); internals stay
  unimported outside the directory.
- `src/workflow/` never imports from `src/host/` or `src/swarm/`; coordination
  flows downward (orchestrator → workflow), not upward.
- Shared types live in the owning directory's `types.ts`, not in a global
  types bucket. (Counter-example to avoid: scattering `types.ts` files with no
  owner — each one must sit beside the code that defines its vocabulary.)

## 2. Pattern README requirement for new directories

Any new directory under `src/` (or a new sub-area with its own vocabulary)
MUST ship a `README.md` in the same commit that creates it, containing:

1. **Responsibility** — one sentence: what lives here and what does not.
2. **Boundaries** — which sibling dirs it may import, and which must never
   import it (import direction).
3. **Exemplar split** — one past or anticipated split showing the seam (see §3
   exemplar below).

No README, no new directory. Reviewers reject directory-creating PRs without
one.

## 3. File-length guidance with split triggers

Guidance, not a gate: no line-count CI check. Split when a trigger fires, not
when a number is hit.

- **Soft signal:** ~400 lines. At or above this, the author must be able to
  name the file's single responsibility in one sentence during review.
- **Hard triggers — split when ANY holds:**
  1. Two independent vocabularies share one file (e.g. locking primitives +
     cross-worktree registry in one module).
  2. A test file needs sections with disjoint fixtures/mocks (sign the seam
     is real: the `.test.ts` already wants to be two files).
  3. A change to feature A routinely touches code paths only used by feature B
     (shotgun-surgery smell).
  4. A coherent subset can be described, tested, and documented without
     mentioning the rest of the file.

**Exemplar split (real repo evidence):**
`src/workflow/worktree-lock.ts` (~14 KB, per-worktree single-owner guard via
`<worktreeDir>/.ultrathink-fsm.lock` with `O_EXCL` create + token-compared
release) vs `src/workflow/worktree-fsm-coord.ts` (~15.6 KB, home-level session
registry at `~/.ultrathink/worktree-sessions.json` electing one owner per
`runtimeId` across worktrees). The coord module's header states the seam
explicitly: it "Complements the per-worktree guard in `worktree-lock.ts`,
which stays the single-worktree mechanism — this module never reads or writes
guard files." One mechanism per file, one sentence each, enforced by refusing
to share file-level state.

Split mechanics: extract the coherent subset into a sibling file with a
header comment naming what it owns and what it explicitly does NOT touch
(copy the exemplar's "never reads or writes guard files" style). Keep both
halves independently testable (`worktree-lock.test.ts` /
`worktree-fsm-coord.test.ts` coexist as the proof).

## 4. Package-manager scope (bun-only)

- **bun-only.** Scripts, hooks, and docs invoke `bun` / `bun run` / `bun test`
  (`package.json`: `"test": "bun test"`, `"grep-gate": "bun run
  scripts/grep-gate.ts"`, `"uplift": "bun hooks/uplift.ts --ctl"`).
- **No `npm`/`npx` in scripts.** Do not add `npm run`, `npx <tool>`, or
  `node_modules/.bin` invocations to `package.json` scripts, hook scripts, or
  onboarding docs. If a tool lacks a bun entrypoint, add a `bun run` script
  shim instead of reaching for npm/npx.
- Rationale: one lockfile, one runner, reproducible CI. Mixed managers caused
  the class of "works on my machine" failures this program exists to kill.

## 5. Boring design over abstraction

Prefer the obvious, repetitive, deletable solution over the clever shared one.

1. **No abstraction without three call sites.** A helper, base class, or
   generic layer needs three concrete users before it earns existence. Two
   similar blocks stay duplicated until the third proves the seam.
2. **Delete dead weight.** Unused exports, speculative options, compatibility
   shims for finished migrations, and "just in case" configuration knobs are
   removed in the same PR that obsoletes them — never left for a cleanup
   milestone. Correctness first, then six-month maintainability: code that
   survives must justify its reading cost.
3. **Composition over framework.** Like the exemplar (lock guard + registry
   composed by callers, neither importing phase-loop modules), prefer small
   modules with explicit contracts composed at the call site over registries,
   plugins, or dependency-injection containers.
4. **Boring technology.** Standard library + existing repo patterns before new
   dependencies. A new dependency needs a one-paragraph ADR-style justification
   in the PR: what it replaces, why stdlib fails, exit cost.
