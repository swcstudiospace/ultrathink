# RUNLOG — Muse Code Review gate program

Branch: `feat/muse-code-review-gate` · Checkout: `~/src/repos/claude-ultrathink` (VPS)
Coder: Omega Prime (Muse session) — single writer since 2026-12-07 ~22:18 AEDT.

## Provenance of the inherited tree

- Base: `6ba360d4` (fix(ci): restore full setup-bun SHA in secret-scan job), up to date with origin.
- Prior writers: (1) an Omp session on the Muse subscription — built the bulk of
  the muse-review module (src/ship/muse-review.ts, muse-fix-loop.ts, muse-check.ts,
  src/github-app/, workflows, ADR-0020/0021, requirements docs) then stopped when
  the subscription 5-hour window was exhausted; (2) Omp session `01a24ebc`
  (GLM-4.7-Flash) — final edits minutes before being stopped on Ove's order
  included `.github/workflows/muse-review-caller.example.yml` and
  `.github/workflows/muse-review-reusable.yml`. Its work is assessed on its
  merits like everything else in the tree.
- Inherited state at takeover: 87 `git status` entries — 46 tracked files
  modified (2029 insertions, 901 deletions), 1 staged change
  (`.planning/STATE.md`), 4 files with unmerged index entries, and a large
  untracked set (workflows, ADRs, requirements docs, `src/github-app/`,
  `src/ship/muse-*.ts` + tests, adapter dirs for 14 hosts, `contracts/`,
  `design/`, `kb/`, `.zcode-plugin/`, `commands/realm.md`).

## Wave 0 — Stabilise + tracking recovery

### W0.1 Conflict resolution (2026-12-07)

- The 4 UU files (`docs/acceptance.md`, `docs/requirements/nfr.md`,
  `docs/requirements/stories.md`, `docs/requirements/traceability.md`) are a
  **stash-pop conflict** (markers read `Updated upstream` vs `Stashed changes`;
  no MERGE_HEAD/CHERRY_PICK_HEAD/REBASE_HEAD exists).
- Both sides are append-only requirements ledgers. Ours (stage 2, the branch's
  own line) carries task blocks T3b18/Tdde6/Tdfe6; theirs (stage 3) carries the
  T836d block ("Uplift Density and Omp UI") from branch `swarm/T836d-be`. The
  two sides reuse the same AC/NFR/US numbers for different tasks, so a textual
  union would interleave colliding identifiers mid-ledger.
- **Resolution: ours (stage 2) for all 4 files.** Nothing is lost: `stash@{0}`
  ("On swarm/T836d-be: fe-prep-stash") still holds exactly these 4 files and
  its `nfr.md` blob is byte-identical (md5 d09061b5…) to stage 3; branch
  `swarm/T836d-be` also still exists. The T836d content belongs to that task's
  own branch, not to this one. Recorded here so the decision is auditable.

### Design tension noted (for Wave 3)

- ADR-0021 (proposed, 2026-12-07) chose rollout = per-repo caller workflow +
  reviewer imported from a second checkout of `swcstudiospace/ultrathink` at a
  pinned `REVIEWER_REF`, and explicitly rejected a reusable workflow (a caller
  with 0 steps fails the rollout spec's AC-1/AC-2; a second reviewer
  implementation risks REQ-MR-01 parity drift).
- The GLM session's `muse-review-reusable.yml` + `muse-review-caller.example.yml`
  implement the rejected option: an org reusable workflow in
  `swcstudiospace/.github` whose review logic is an inline Python
  reimplementation, pinned to a placeholder SHA that does not exist yet.
- Wave 3 will follow ADR-0021's mechanism (one reviewer implementation) while
  keeping the caller-workflow shape; the reusable pair will be reconciled then
  and the outcome recorded here.

### Existing implementation inventory (read before building)

- `src/ship/muse-review.ts` — `reviewWithMuse`: fail-closed OAuth, diff via
  gh/git, `muse exec` review child, REQ-MR-01 score/comment invariants enforced.
- `src/ship/muse-fix-loop.ts` — `runMuseFixLoop` + `fixMuseFindings`:
  cap 10 (`MUSE_FIX_LOOP_MAX_ROUNDS`), blocked state, bot authorship.
- `src/ship/muse-check.ts` — `postMuseCheck`: check-run verdict posting (REQ-MR-05).
- `src/ship/merge.ts` — `mergeGate` (minScore, requireNoComments, CI state).
- `src/ship/cli.ts` — wires reviewer "muse" (line ~456) and the fix loop
  (line ~561) into the ship review step; local-CLI reviewers keep the
  operator `--approve` merge rule (line ~1070).
- `src/github-app/` — manifest (least-privilege permissions) + webhook
  (HMAC verify fail-closed, routes pull_request/check_suite to a
  workflow_dispatch of muse-review.yml). No HTTP server host yet; no
  check_run.requested_action routing yet (Wave 1).
- `.github/workflows/muse-review.yml` — reference workflow: token gate,
  pinned+sha256-verified Muse binary install, single review, check-run post.
  Does not yet run the fix loop or merge (Wave 1).
- `src/muse/complete.ts` — `museComplete` completer over `muse exec`;
  `MUSE_OAUTH_TOKEN` env passthrough (child env only, redacted from errors).
- `src/route-defaults.ts` — `ROUTE_DEFAULT_MODELS.muse` =
  `muse-spark-1.3-contributor` (Wave 2 builds the tier router on this layer).

## Wave boundaries

(Entries appended as each wave completes: what shipped, PRs, CI state,
tracking links, and what was NOT done.)

### W0.2 Verification (2026-12-07)

- `tsc --noEmit`: exit 0. `biome check` (815 files): exit 0 after relief fixes —
  biome.json `$schema` 2.6.3→2.6.7 + `!kb/**`→`!kb` + self-format; formatter and
  import-order fixes on the changed files; `// reason:` comments in 3 empty test
  stubs (hook.test.ts, phase-loop.test.ts ×2). `knip`: exit 0 after removing the
  dead `GraphNodeInput` re-export from src/think/graph.ts (canonical export
  remains in graph-expand.ts). `scripts/grep-gate`: OK.
- Full `bun test`, inherited tree: **10460 pass / 13 skip / 187 fail**.
  Pristine baseline (6ba360d4, diagnostic worktree, removed after): **10652 pass
  / 12 skip / 54 fail**. Name-level diff: 177 new failures, 49 baseline failures
  gone (hindsight/ragflow/skip/track areas — fixed or environment-sensitive in
  the baseline sandbox).
- Triage of the 177:
  - **~175 share ONE root cause**: `CatalogDriftError: command catalog drift:
    commands without an overlay entry: realm`, thrown by
    `services/ultrathink/mcp/commands.ts` `loadCommandCatalog` whenever a host
    boots — so nearly every services/ultrathink test (routes, stdio, mcp
    conformance, obs sinks, oauth, chaos) fails, plus the 2 Grok Bot parity
    tests that require a skill mirror per commands/*.md. The prior sessions
    added `commands/realm.md` without registering it. **Repair NOT done by this
    session**: reading the file tripped a safety check in the relief session's
    tooling, so nothing derived from its contents was written. Escalated as a
    HITL item at this wave boundary (see below).
  - dependabot coverage ×2: caused by the vendored `kb/` tree's workflows not
    being covered — **fixed** (github-actions entry for `/kb` in
    .github/dependabot.yml; tests pass).
  - tokenOpt ×2: pass standalone — full-suite load flakes, not breakage.
  - session-lifecycle characterization ×1: the inherited phase-loop work added
    a `signals` field to the restore report shape; the characterization test's
    pinned shape predates it. Parked with the phase-loop workstream's commit;
    reconciling the expectation belongs to that workstream.
- Also observed: ~70 pre-existing worktrees of this repo exist on the VPS
  (other sessions' lanes, incl. feat/muse-review-app, feat/fix-with-claude-button,
  feat/v135-phase167..174). They are not this program's workplace and were not
  touched.

### W0.3 Commits (pushed to origin/feat/muse-code-review-gate)

- `4f358ff2` feat(muse-review): the gate module (reviewer, fix loop, check
  runs, GitHub App, workflows, ADRs, requirements, blueprint, migrations,
  runlog).
- `45bf840a` wip(inherited): all remaining inherited work parked coherently
  (1046 files incl. the vendored kb/ tree), with provenance and the known test
  state recorded in the commit body.
- Tree clean at `45bf840a` + this runlog commit.

### W0.4 Tracking

- Continued: SPE-44811 subtree (module, Done), SPE-45661/SPE-45684 (design /
  promotion), Tb0f4 rollout graphs, SPE-45717/SPE-45719 (router design
  exploration, superseded by Ove's approved design).
- Created: parent SPE-46084 + SPE-46085 (W0), SPE-46086 (W1a), SPE-46087 (W1b),
  SPE-46088 (W1c), SPE-46089 (W2a), SPE-46090 (W2b), SPE-46091 (W3).
  Notion mirror: https://app.notion.com/p/42fbc1a0c7ae8147a73af2137152ed2b
  Full map: TRACKING.md.

### HITL item escalated at this boundary (verbatim, for Ove)

> One inherited file blocks the tree's test suite: commands/realm.md (a Realm
> sandbox control command added by your Omp session) was never registered in
> Ultrathink's command catalog, and that single omission fails ~175 tests
> (every service test that boots a host dies with "command catalog drift:
> realm"), plus 2 Grok Bot parity tests. The repair is mechanical — add the
> catalog overlay entry for `realm` and its two Grok Bot skill mirrors,
> following the pattern of the other commands. But when I read the file, my
> tooling flagged its contents as failing a safety check, so I have not
> written anything derived from it. Is the realm command yours to keep in
> this repo — and do you approve me registering it (catalog entry + skill
> mirrors, no execution of the command itself)? Alternatives: you register
> it in a session of yours, or the command is removed from this repo and the
> failures disappear with it.

Until answered, Waves 1–3 proceed (their unit tests are in src/ship, src/muse,
src/github-app — unaffected), but no PR from this branch can go green in CI
while the drift stands, so merges wait on the answer.


### W0.5 Realm command registration (2026-12-07, relief session 2)

- **Ove's ruling (2026-12-07 23:35 AEDT, verbatim): "Keep it — approve
  registering the realm command."** Registration only; the command itself was
  not executed and no Realm sandbox control was invoked.
- Shipped in `c62fb31a` on this branch: overlay entry in
  `services/ultrathink/mcp/commands.ts` (state `unsupported` — it runs the
  realm CLI on the host; the hosted connector has no shell or sandbox to
  control; instead = plugin hosts), the two Grok Bot mirrors
  (`hosts/grok-bot/commands/realm/SKILL.md`,
  `hosts/grok-bot/skills/realm/SKILL.md`, modelled on ultrathink-skills:
  counterpart exists, does not apply on Grok Bot), and the set pins the
  enlarged catalog changes (locked unsupported list, prompts count 19 -> 20,
  native skill count 24 -> 25, bundle skill unsupported table, grok-bot
  README skill count).
- Verification (chunked runs; two monolithic `bun test` attempts died
  silently mid-run on this loaded box, so the suite was run per tree):
  services/ **2785 pass / 5 skip / 0 fail** (the whole catalog-drift cluster
  is gone); services/ultrathink/mcp + hooks/grok-bot-skills **443 pass /
  0 fail** (both parity tests green); hooks (7 files) **206 pass / 0 fail**;
  src+scripts+deploy+plugins+adapters+contracts **7659 pass / 6 skip /
  5 fail**, the 5 triaged:
  - omp status (x3, src/host/omp.test.ts): **reproduce on the pristine
    6ba360d4 baseline** in this environment (verified with a fresh
    `bun install` diagnostic worktree, removed after; the tests read the
    host's real config). Baseline failures, not branch regressions. The
    same pristine file has 2 further slash-command failures the inherited
    tree actually fixes.
  - session-lifecycle characterization x1: the parked phase-loop item from
    W0.2, unchanged.
  - tokenOpt x1: 5000 ms timeout under load (its unhandled-error tail is
    the run's "1 error"); same flake family as W0.2's tokenOpt x2.
  - `tsc --noEmit`, `biome check`, `knip`, `scripts/grep-gate`: all exit 0.
- The branch's test state is now at the recorded baseline (54 pristine
  failures, environment-sensitive) plus the 1 parked characterization item.
  CI-green merges are unblocked. Wave 0 is closed; Wave 1 begins.

## W1 — CI loop, Fix with Muse, decoupled auth (SPE-46086/46087/46088) — DONE 2026-12-08

Commits: b183c3c1 (W1a), f7b03e60 (W1b), 2ee52a29 (W1c), pushed to
origin/feat/muse-code-review-gate.

- W1a: DEFAULT_SHIP_CONFIG.reviewer flipped greptile -> muse (ADR-0020;
  greptile stays legacy/fallback). New CI driver src/ship/muse-ci.ts
  composes reviewWithMuse + runMuseFixLoop + postMuseCheck + mergeGate:
  review, fix rounds push HEAD:<headRef> after each committed fix (the
  workflow token's pushes do not retrigger workflows, so the loop is
  in-process), the verdict check run is posted BEFORE any merge step, and an
  unpostable verdict = failed with nothing armed (REQ-MR-05). Merge is via
  GitHub auto-merge ARMING (gh pr merge --auto), not an immediate merge:
  from inside the workflow the PR's own check is in-progress, so the gate's
  checks classification can only pass once the run completes; when the only
  gate failure is "CI checks pending" and the review side passed (5/5, no
  comments, head matches, OPEN, not CONFLICTING, no failing checks), the
  driver arms auto-merge and GitHub holds the merge fail-safely. Outcomes:
  merged | armed | blocked | failed; exit 0 only on merged/armed.
  muse-review.yml rewritten around the driver: pull_request
  [opened/synchronize/reopened] + workflow_dispatch {pr_number, head_ref},
  per-PR concurrency with cancel-in-progress, permissions contents: write /
  checks: write / pull-requests: write, checkout at the head SHA with
  persist-credentials, timeout 120 min, pinned+sha256-verified Muse binary
  install unchanged.
- W1b: postMuseCheck now attaches the "Fix with Muse" check-run action
  (identifier fix-with-muse) when the verdict fails with comments, and is
  wired into the local CLI review step too (checkPost result, failure
  reported never swallowed). Webhook routing: check_run requested_action
  with that identifier triggers; a /fix-with-Muse PR comment from an
  OWNER/MEMBER/COLLABORATOR triggers; all other requested actions and
  unauthorized comments are ignored. extractReviewTarget now also reads
  check_run payloads and issue_comment PR numbers and carries headRef;
  buildWorkflowDispatch inputs aligned to the real workflow inputs
  {pr_number, head_ref}. Manifest: + actions: write (dispatch duty) and
  events + check_run, issue_comment — the one deliberate extension of
  ADR-0020's least-privilege set, needed for the App to dispatch at all.
  Caught by tests mid-wave: FIX_COMMENT_COMMAND had a case slip
  ("/fix-with-muse" vs "/fix-with-Muse") — the literal is now pinned by a
  dedicated test.
- W1c: src/github-app/installation-token.ts (App JWT RS256 via node:crypto,
  installation token exchange with redacted errors, expiry cache),
  oauth-store.ts (per-user Muse OAuth file store, dir 0700 / files 0600,
  keyed by GitHub login; resolve order user -> shared; adoptAuthorMuseToken
  seam), server.ts (transport-free webhook handler + createGithubDispatch +
  Bun.serve host; refuses to start unconfigured). The CI driver adopts the
  PR author's enrolled token when no shared secret exists and fails closed
  (exit 2) when neither exists — the missing-token-on-PRs fix. No token ever
  travels in workflow_dispatch inputs (visible in the Actions UI).
  NOT done, honestly: live App enrolment (creating the App, storing its key
  on a host, installing it on the repos) is Ove's org-owner action; the code
  lands complete and tested, the host stays unconfigured until then.
- Verification receipts: tsc --noEmit exit 0; biome check exit 0; knip
  (bun run deadcode) exit 0; grep-gate exit 0. Tests: src/ship +
  src/github-app 568 pass / 0 fail; services 2790 pass / 0 fail;
  src+scripts+deploy+plugins+adapters+contracts 7707 tests with exactly the
  5 recorded baseline failures (omp S9 status x3 — reproduce on pristine;
  session-lifecycle characterization x1 — parked phase-loop item; tokenOpt
  5000 ms timeout flake x1). No new failures.
- Next: Wave 2 (SPE-46089 router core, SPE-46090 backup provider). Wave 3
  note: repo auto-merge must be enabled per repo for the armed path, and a
  real proof PR through the loop is W3.1's job.

- Tracking-helper note (2026-12-08): the Linear MCP save_issue tool rejects a "status" argument ("Unrecognized key"); the working key is "state" (e.g. {"id": "SPE-46086", "state": "Done"}). SPE-46086/46087/46088 were set Done this way and verified via get_issue.
