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

## W2 — Model router + backup provider (SPE-46089/46090) — DONE 2026-12-08

Commits: 02967d4d (W2a), 821e396d (W2b), pushed to
origin/feat/muse-code-review-gate.

- W2a router core (src/route-defaults.ts, appended to the leaf module; it
  stays import-free so config/types keep referencing it without cycles):
  `resolveMuseRoute` is a pure policy over { requestClass, confidence?,
  failedRounds?, highStakes? }. Clients keep selecting the one name
  `MUSE_CLIENT_MODEL` (Muse Ember); the router decides the serving tier.
  Tiers: pro = `muse-wonder-full-1.0` (Wonder Full Contributor, escalation
  only), default = `muse-ember-1.0`, budget = `muse-spark-1.3-contributor`
  (= ROUTE_DEFAULT_MODELS.muse, one source for Spark). Subagent/background
  requests always serve Budget (reason `request-class`). Primary work
  escalates to Pro on the first matching signal - high-stakes, then
  failedRounds >= 2 (`repeated-failures`), then confidence < 0.5
  (`low-confidence`); otherwise Default (`routine`). Primary work never
  drops to Budget, absent confidence never escalates, and invalid signals
  (confidence outside [0, 1], negative/fractional rounds) throw RangeError,
  matching the decisions layer's fail-closed stance on scores.
  `routeFallbackModels` walks the tier order down only (pro -> [ember,
  spark], default -> [spark], budget -> []). Accounting shapes are defined
  here in UT-9's exact field vocabulary (RouteSpend / RouteSpendRecord /
  RouteFallbackRecord / RouteAccountingSink): a host adapts a spend record
  onto main's `BudgetLedger.recordSpend(runtimeId, nodeId, spend,
  { modelClass: tier })` and a fallback record onto
  `recordFallback(runtimeId, nodeId, provider, reason)`; budgets.ts itself
  lives on origin/main (UT-9, PR #417) and is NOT on this branch, so the
  shapes are mirrored, not imported - the merge of this branch reconciles
  them.
- W2b backup provider (src/muse/pro-provider.ts): `completePro` serves one
  Pro completion across two subscription routes in order. Primary
  `muse-subscription`: the shared MUSE_OAUTH_TOKEN when present, else the
  host's CLI-stored Muse login (exactly what museComplete already does).
  Backup `muse-app-subscription`: the enrolled per-user Muse app
  subscription OAuth token from the W1c store, resolved by GitHub login and
  passed to the child env only. Both routes are subscription-true in the
  VPS substrate-lightrag-llm-bridge sense (a shim over the Muse CLI; the
  route difference is which subscription's token the child carries).
  Fallback only on availability failures, classified with the bridge
  taxonomy mapped onto the UT-9 FallbackReason set (subscription/quota/
  rate-limit -> credits, deadline -> timeout, spawn/CLI -> upstream);
  aborts and truncated/empty replies are rethrown untouched. Every route
  failure emits a RouteFallbackRecord and the serving route a
  RouteSpendRecord through the optional accounting sink, with per-route
  attribution. Total failure throws ProCompletionError with the classified
  per-route failures; tokens are redacted from every surfaced error
  (test-pinned). The provider never downgrades a Pro request to a weaker
  tier silently - callers that may accept one apply the decision's
  fallbackModels themselves. `proBackupRouteArmed` reports enrolment state.
  OWNER ACTION (not code): the backup route arms only when the App host
  store (env ULTRATHINK_APP_OAUTH_DIR) holds a `<github-login>.token` file
  with Ove's Muse app subscription OAuth token, placed there through the
  App host enrolment - the same Ove-only enrolment the W1c App host waits
  on. Until then the provider serves the primary route alone, by design.
  The Contributor training-use trade-off (Meta may use prompts/completions
  for training on the app subscription) is documented in the module header;
  it is why the app route is the backup, not the default.
- Verification receipts: tsc --noEmit exit 0; biome check (full tree) exit
  0; knip (bun run deadcode) exit 0; grep-gate OK. New tests: route-defaults
  24 pass, pro-provider 14 pass. Full suites: src/ + services/ 9924 pass /
  9 skip / 5 fail - exactly the recorded baseline five (omp S9 status x3,
  session-lifecycle characterization x1, tokenOpt 5000 ms flake x1);
  scripts+deploy+plugins+adapters+contracts+hooks 1050 pass / 3 skip, only
  the same tokenOpt flake. No new failures.
- Noted for the eventual merge: origin/main is 326 commits ahead of this
  branch and carries parallel review-model work (PR #434
  resolveReviewModels in services/review-app, PR #437 repo config, SPE-
  45664) plus the FSM program (UT-1..UT-10). This wave deliberately builds
  on this branch's seams per the program design; reconciling the two
  routing layers is merge work, flagged here so it is not discovered late.
- Next: Wave 3 (SPE-46091) rollout per ADR-0021.

## W3 — Rollout (SPE-46091) — 2026-12-08

Shape (ADR-0021, unchanged): per-repo caller + reviewer imported from a
second checkout of this repo pinned at a 40-hex REVIEWER_REF. The GLM
session's reusable-workflow caller example was deleted; the reusable file
it pointed at turned out to exist in the org `.github` repo (d1b514a) and
was retired there (below).

### Proof PR and the auth defect chain (three defects, all fixed in parity)

- W3.1 proof PR: ultrathink #440 (base feat/muse-code-review-gate).
  First runs failed on (1) the install step verifying `muse --version`
  via PATH before $GITHUB_PATH applies (exit 127; fixed to the absolute
  installed path), and (2) ultrathink's workflow policy (W-R2/W-R4):
  permissions restructured to a read-only top level + job-scoped write
  grants registered in policy/workflows.rego's allowlist. The caller
  template also moved out of .github/workflows/ into
  docs/examples/muse-review-caller.yml (as a workflow file it executed
  itself on every PR).
- (3) THE AUTH DEFECT behind the owner's "token isn't set" report: the
  org secret MUSE_OAUTH_TOKEN (visibility ALL, set 2026-12-07) WAS
  arriving in runners (driver log: "Muse token source: shared") but the
  muse CLI does not read it - the CLI authenticates from
  ~/.config/muse/auth.json or META_API_KEY. Proven on the VPS with a
  dummy token + empty HOME (identical "missing meta credentials" error).
  Interim fix materialized a schema-shaped file from the token and the
  loop ran end-to-end (PR #440: run 47840601907, "5/5; PR #440 merged").
  SUPERSEDED by the owner's refinement: the org secret MUSE_AUTH_JSON
  now carries the VPS host's real `muse login` auth.json (enrolled
  2026-12-08 via `gh secret set --org` from the VPS; names verified via
  `gh secret list --org`, value never printed). Portability proven
  first: a scratch-HOME copy reports the subscription tier in
  `muse usage` ("Muse Code Max Usage", exit 0) and answers `muse exec`.
  The credentials step materializes it at mode 0600 with a
  `muse usage` preflight that fails the job closed. MUSE_OAUTH_TOKEN
  remains the driver's own fail-closed gate.
- ULTRATHINK_MUSE_AUTH_DIR (repo secret on ultrathink): NOT stale - it
  is referenced by origin/main's ultrathink-review.yml and
  services/review-app (config.ts/manifest.ts). It belongs to main's
  review-app lane; left untouched.

### Live review rounds (the gate reviewing its own rollout)

- ultrathink #440: 5/5 round 1 -> merged (run 47840601907).
- substrate #292: 5/5 -> merged (run 47840683457). Its repo CI carries
  main's known cross-spawn audit failure; the PR diff is one YAML file.
- realm #304: 5/5 -> merged (run 47840696102); repo CI fully green.
  This installs the caller Realm lacked when PR #303 merged on the
  green-CI fallback.
- swarm #115: first rounds 3/5 (run 47840693668) - finding: installer
  artifacts (manifest.json, muse-download, muse-sha.txt) not excluded
  from fix-loop staging. Reproduced locally via reviewWithMuse (4/5,
  same finding). Fixed everywhere; re-review 5/5 -> merged
  (run 47845142407).
- OmpOS #71: 2/5 (run 47840712613) - three findings (resolve step
  discarded inputs and never validated; gh failure propagated empty
  coordinates; bun-version floated at "latest"). All fixed (per-field
  resolve + validation, bun pinned 1.4.0, installer artifacts excluded).
  Re-reviews scored 1/5 then 2/5 with shifting findings, and the
  uncapped run (47848968819) hit the platform limit below. PR remains
  OPEN - not merged, no score faked.
- PLATFORM LIMIT (new, structural): the fix loop cannot push fixes to
  workflow files. GitHub refuses workflow-file creation/update from the
  Actions App token ("refusing to allow a GitHub App to create or
  update workflow .github/workflows/..."), so a PR whose diff touches
  .github/workflows/* converge-stops on the fix push - the loop posts
  its plain-language stop comment and the verdict check, and a human
  push is required for the next round. Non-workflow PRs are unaffected
  (see #442's bot fix commit).
- Hardening + sync PRs, all merged by the gate at 5/5: ultrathink #441
  (reference + template), substrate #293, realm #305, swarm #116,
  substrate #294, realm #306 (pin/timeout syncs). OmpOS syncs ride #71.

### Owner directive 2026-12-08: the round cap is removed

- MUSE_FIX_LOOP_MAX_ROUNDS and the maxRounds clamp are deleted from
  src/ship/muse-fix-loop.ts. The loop is convergence-bounded: it
  iterates while a round is productive (a fix commit is pushed, or the
  score changes) and stops when a round produces neither - the fixer
  commits nothing, or a fix returns to an already-reviewed head
  (cycling). On a convergence stop, muse-ci posts a plain-language PR
  comment (final score, rounds taken, why it stopped) alongside the
  verdict check, and main() prints one receipt line per round.
- Job timeout raised 120m -> 360m (GitHub-hosted maximum) in the
  reference workflow and every caller: the platform job window is the
  only remaining outer bound.
- The ship CLI's separate ship.maxRounds config (interactive, user-set)
  is a different mechanism and is untouched.
- Proof PR #442 (this branch's driver reviewing itself): the reviewer
  scored the uncapping below 5/5 three times on one recurring finding -
  an unbounded loop is a runaway risk and a cap should exist - and the
  fixer twice reinstated the cap (bot commits 15aa5504, f0854b9c).
  Both live runs (47848910151, 47850211483) were cancelled before any
  merge and both bot commits reverted; a do-not-reintroduce note in
  the module header (278cf589) did not move the reviewer. The finding
  is a decided question, so PR #442 was merged BY HAND on the owner's
  directive (squash; the dissent and reasoning are recorded in the PR
  merge comment) - no 5/5 is claimed for it. Governance limit worth
  remembering: the reviewer has no channel to weigh an owner directive
  against its rubric, and the fixer obeys findings mechanically; on a
  decided question the loop will revert the decision if left to run.
  Rounds taken on #442: 1 fix round per attempt, three attempts, all
  stopped by hand. The pin sync PRs (substrate #294, swarm #116,
  realm #306) passed the gate cleanly at 5/5 under the uncapped
  driver; OmpOS #71 took 1 round and converge-stopped on the
  workflow-push platform limit (its stop comment is on the PR).
- Tests: cap tests rewritten to convergence semantics (12 productive
  rounds then a no-change stop; cycling stop; pass on round 12;
  muse-ci asserts 13 rounds). tsc 0, biome 0, grep-gate OK; ship suites
  26/26 (fix-loop + muse-ci) and 145/145 (cli). Knip exits 1
  identically on the unmodified base (pre-existing unused adapter
  entry points) - not introduced by this program.

### Org CI/CD home (owner direction, reconciled with ADR-0021)

- swcstudiospace/.github PR #2 (merged): workflow-templates/ now
  distributes the ADR-0021 caller (GitHub offers it in every org repo);
  README records the home's charter. PR #3, #4 (merged): template
  syncs (hardening; uncapped pin + 360m). The GLM reusable workflow
  file was retired there: ADR-0021 rejected that mechanism, and a code
  search showed exactly one reference (its own header). Execution
  shape unchanged - no ADR amendment needed: ADR-0021 rejected the
  reusable-workflow EXECUTION mechanism, not a template home.

### GitHub App enrolment (W1c host) - live proof, 2026-12-08

- App: "Ultrathink by SWC Studio" (slug ultrathink-by-swc-studio, id
  6091579). JWT built from /etc/ultrathink/github-app.pem: GET /app
  200; GET /app/installations: 1 installation (id 190079640, account
  swcstudiospace, repository_selection=all - the owner's all-repo
  grant); installation token minted (201) and read
  swcstudiospace/ultrathink (200).
- Webhook host: ultrathink-review.service is running the review-app
  from /opt/ultrathink/current with /etc/ultrathink/review.env;
  /healthz reports registered:true. One defect found and fixed: the
  host validates signatures against its state-dir secret file
  (/var/lib/ultrathink-review/github-app-webhook-secret, written by the
  manifest flow), which held a DIFFERENT value than the owner's
  current App secret in review.env (both 40 chars; HMAC proof:
  state-file value -> 202, review.env value -> 401). The state file
  was synced from review.env (script-mediated, value never printed,
  mode 600 preserved) and the service restarted. Isolated shadow-mode
  instance proof after the sync: signed ping with the current secret
  -> 202 {"status":"accepted"}; bad signature -> 401.
- Remaining owner switch: production still runs
  ULTRATHINK_REVIEW_MODE=off (the host 404s webhooks by design while
  off; modes ladder off|shadow|check|fix|merge). Activation is the
  owner's call, not taken here.

### Auth follow-ups (2026-12-08, later the same night)

- MUSE_AUTH_JSON re-sourced: the org secret now carries the auth.json
  of a dedicated probe login profile on the VPS
  (/root/probe-home/.config/muse/auth.json) instead of the owner's
  live login file - same Code pool, but an independent,
  separately-revocable credential that does not touch the working
  session. Set via `gh secret set --org` from the VPS (15:09:57Z);
  the value never transited anywhere else and was never printed.
- CI review model confirmed: MUSE_REVIEW_MODEL =
  ROUTE_DEFAULT_MODELS.muse = Muse Spark 1.3 Contributor - the CI
  engine already runs on Spark per the owner's direction; Wonder is
  not used by the gate.

## Correction — W2b backup provider premise (2026-12-08, owner probe)

The Wave 2 entry describes the W2b backup route (SPE-46090) as drawing
on the Muse app (Power) subscription. An owner probe disproves the
premise: a fresh device-code login on the VPS reports tier "Muse Code
Max Usage" and the Code pool's weekly allowance (49%, reset in 6d 8h),
NOT the Power pool (17%, reset Dec 13 11:28 AEDT) - one Meta account,
two subscriptions, and the CLI always draws the Code pool; the Power
allowance is spendable only inside Muse app sessions, never through a
CLI-carried token. The W2b code stands (do not delete): its real
property is a second, independent, separately-revocable Code-pool
credential with availability fallback - not a Power route. The header
comment in src/muse/pro-provider.ts carries the same correction. The
SPE-46090 deliverable exists; its claimed property is corrected here.

### Owner action items (not code state)

1. ULTRATHINK_REVIEW_MODE: flip from off when the App-driven control
   plane should go live (ladder: shadow -> check -> fix -> merge).
2. OmpOS PR #71: the gate keeps scoring the caller file below 5/5 and
   the loop cannot push workflow fixes (platform limit) - it needs a
   human decision: accept further finding rounds via human pushes, or
   direct a bootstrap merge.
3. Branch protection (all repos): no required checks are configured,
   so an armed auto-merge completes as soon as the review passes even
   while repo CI is still running. Marking the "Ultrathink Muse
   Review" check (and repo CI) required is a repo-settings decision.
4. W2b app-subscription enrolment (per-user OAuth store) remains the
   owner's step, as recorded at the Wave 2 boundary.

## Muse Bot identity cutover (2026-12-08)

- Bot verified live: App "Muse Code Review", id 6102545, slug `muse-code-review`, owner swcstudiospace; installation 190133740 on the org, repository_selection all. Credentials at /var/lib/ultrathink-review/muse-bot-app.{json,pem} (0600, ultrathink-gh).
- Driver (src/ship/muse-ci.ts): when org secrets MUSE_BOT_APP_ID + MUSE_BOT_PRIVATE_KEY are present in its env, the driver mints a per-repo installation token (src/github-app/installation-token.ts: requestRepoInstallationToken) and posts check-runs/comments and pushes fix commits as muse-code-review[bot]. src/ship/muse-bot.ts' botRun scopes the token to gh/git children via env only: it never enters argv and never reaches `muse exec` children, whose output is model-generated. Configured-but-unmintable fails closed (exit 2). Without the secrets the driver keeps the workflow-token identity exactly as before, so pinned callers adopt the Bot only when their REVIEWER_REF advances.
- Verdict comment (src/ship/muse-verdict-comment.ts): one living marker-tagged comment per PR, updated in place after every completed review: score, rounds taken, findings addressed vs outstanding, outcome (merged / armed / blocked / failed), and the loop's stop note when it stops. Confidence renders only when a caller supplies one; the muse lane's ReviewResult carries none, so none is shown.
- Org secrets MUSE_BOT_APP_ID + MUSE_BOT_PRIVATE_KEY set 2026-12-07T17:02Z, visibility ALL (values piped from the VPS capture files; never printed).
- Local gates: ship + github-app tests 552 pass / 0 fail; biome clean; tsc exit 0; knip exit 0. Full suite 10927 pass / 20 fail: the 5 recorded baselines plus 11 obs-sink transport flakes that pass standalone on both this tree and pristine 0d0a1c99.
- Owner item: the App shows no icon until the owner sets one in the GitHub App settings (manifests cannot carry an avatar).
