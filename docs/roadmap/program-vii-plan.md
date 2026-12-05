# Program VII plan - Ultrathink GitHub App review (v1.35, phases 167-175)

Plan date: 2026-12-05. Ultrathink graph: `ut-391e6bd85d-74b18a6a`.
Linear node parents: `SPE-44040` (n1) through `SPE-44046` (n7).
Notion program Task: `42dbc1a0-c7ae-81ed-adff-edad7ef1c04b`.

## Settled decisions (HITL, recorded in the session spec)

1. **Hosting:** extend Ultrathink on the existing VPS as *separate* review control/worker processes, behind a new normal-HTTPS webhook endpoint. The existing MCP service (`services/ultrathink`, mTLS on loopback `:8795`) stays untouched.
2. **Auth:** GitHub App installation tokens are short-lived and minted server-side. The Muse subscription login lives only under a dedicated VPS worker user; it is never exported to GitHub Actions, never copied from root's login, and never replaced silently by `META_API_KEY`.
3. **Fix delivery:** bounded GitHub App commits to *same-repository* PR branches, then fresh CI and a fresh review. Fork PRs are review-only. Bound breaches stop for HITL with an `action_required` check and a named human action.
4. **OMP's role:** build and operate/debug the system. Production review/fix/merge runs as deterministic services, not an interactive OMP session. OMP never holds the App private key and is never a systemd dependency.
5. **GitHub Actions' role:** deterministic CI gate only. It does not run the subscription-backed reviewer, does not hold the App PEM, and gains no new write grants. `policy/workflows.rego` W-R2/W-R4 stay in force; no `pull_request_target`.

## Graph assumptions superseded by repo evidence

The appended graph predates repo inspection. These points are overridden, explicitly:

- **Actions-hosted review / Omp-as-runner** (n1.4, n2.2, n3.4, n3.5): rejected. `.github/workflows/muse-review.yml` proves the point - it is structurally a neutral skip because hosted runners have no Muse binary or subscription auth, and exporting that auth to a runner any PR can influence is prohibited. The review runtime is the VPS worker; Actions remains the CI gate whose green state the merge gate re-reads.
- **n4's draft rubric** (deduct 3.0/1.5/0.5/0.25, hard caps at 2/3, integer rounding): not adopted. Program VI already shipped `shame_index.v1` as the versioned, tested scoring contract. Program VII adds `confidence_score.v1` as the canonical wrapper: adapter + 5/5 predicate + coverage/identity clauses around the unchanged `scoreShame`. Changing the arithmetic is a future `shame_index.v2` decision, not smuggled into VII.
- **"Installable by anyone":** v1 is a *private single-org GitHub App* for `swcstudiospace`, display name **Ultrathink by SWC Studio**. A second party cannot be served by the owner's Muse subscription; public/multi-tenant install (LP10) needs a future BYO-credential transport and a terms decision. It is not claimed by VII.
- **KB:** seams only (existing GSD context injection; reserved optional fields). No KB dependency, no Greptile history migration.

## Architecture (three trust zones, one VPS)

```mermaid
flowchart LR
  GH[GitHub webhooks + API] -->|HTTPS, HMAC over raw body| NG[nginx review.swcstudio.space]
  NG -->|127.0.0.1:8796| CP[Zone 1 control plane<br/>user ultrathink-gh<br/>PEM + webhook secret + SQLite queue]
  CP -->|diff bytes only, UDS lease| RW[Zone 2 review worker<br/>user ultrathink-muse<br/>own Muse login, no GitHub token]
  CP -->|patch job only, UDS lease| FX[Zone 3 fix sandbox<br/>user ultrathink-fix<br/>bwrap, no net, no tokens]
  RW -->|score artifact| CP
  FX -->|patch bundle| CP
  CP -->|checks / reviews / CAS commit / merge| GH
  GA[GitHub Actions CI] -->|check suites re-read via API| CP
```

Invariants:

- The PEM exists only in Zone 1 (systemd credential, 0400). Worker/sandbox processes never see it.
- Zone 2 receives diff bytes, run Muse with shell/write/web tools disabled, env allowlisted (`HOME`, `XDG_CONFIG_HOME`, `PATH`, `ULTRATHINK_CHILD=1`); `META_API_KEY`, `*_TOKEN`, `*_KEY` are deleted - closing the current `process.env` spread in `src/muse/complete.ts`.
- Zone 3 executes PR code only inside the sandbox (pinned SHA, read-only tree copy, tmpfs HOME, no network, resource caps) and returns a patch bundle. Only Zone 1 commits/pushes, with an atomic compare-and-swap on the expected head (`createCommitOnBranch` `expectedHeadOid`, or REST merge `sha`); never force-push, never rebase someone else's new commits.
- Webhook payloads are hints. Before review, push, or merge, Zone 1 re-reads PR head/state/checks from the GitHub API.
- Repo config (`.ultrathink/review.json`: enabled, mode ceiling, maxRounds, sensitive globs) is read from the *base* branch only; a PR head can never weaken its own gate. Repo config may only lower bounds or opt out.
- Mode ladder, default `off`: `off -> shadow` (ingest only) `-> check` (publish advisory check + review) `-> fix` (bounded commits) `-> merge` (armed merges). Every phase lands dark behind the ladder.
- One canonical check name: **`Ultrathink / Confidence Score`**. Until promotion (Phase 174) completed reviews conclude `neutral`; after promotion, `success` iff the audited 5/5 predicate holds for that exact head SHA.

## Canonical score contract (`confidence_score.v1`, Phase 167)

- Model envelope v2: one strict JSON object `{headSha, claimedScore, confidence, findings:[cards], blockingQuestions:[]}`. `headSha` echo is mandatory. `claimedScore == 5` iff non-speculative findings are empty. Cards gain `claim` (required, non-empty), optional `witness` (`{kind:"test", file}` | `{kind:"type", file?}`), optional per-finding `confidence` 0..1. `severity` and `snippet_hash` stay derived, never parsed.
- Grounding: a card's snippet must equal the file bytes at the reviewed head SHA and lie inside the diff; a fabricated snippet fails the run as `model_output_invalid`. (Today `verifyFindingCard` only recomputes a hash over the model-claimed snippet.)
- Adapter (deterministic): severity `critical->blocker, high->major, medium->minor, low->advisory`; model-asserted evidence is never trusted - cards enter `unproven`; gauntlet maps `proven->supported, refuted->refuted, unproven|degraded->unproven` (degraded also marks coverage incomplete); speculative stays display-only.
- `derived = scoreShame(adapted, {calibrationFactor: ledgerCalibrationFactor(ledger)})` (`shame_index.v1`, unchanged). `claimedScore`/model confidence are recorded, never averaged in.
- **5/5 is a predicate**, all clauses recorded in the artifact: (1) identity - artifact `headSha` == current PR head, `baseSha` recorded, `diffHash == sha256(diff(base...head))`; (2) coverage complete - every changed file reviewed, diff <= 512 KiB (never truncate-send), deterministic gates ran, gauntlet not degraded, LLM not skipped; (3) zero deducting cards (non-speculative, non-refuted, weight > 0) checked independently of calibration factors; (4) model agreement `claimedScore == 5`; (5) deterministic CI green for this head; (6) no blocking questions; (7) calibration gate does not block (`evaluateConfidenceGate` - advisory until the ledger is eligible, disclosed either way). Advisory/speculative cards may exist at 5/5 and are disclosed, never posted as blocking threads.
- One scored review per `(headSha, treeSHA)`; transport retries decrement the global invocation budget; if two artifacts for one tree ever exist, the gate takes the minimum. No score shopping.
- Failure classes, all fail-closed (no invented score): `transport_error`, `model_output_invalid`, `degraded_coverage`, `empty_diff` (genuine 0-file PR: check `success`, "No changes to review", no score claim; files > 0 with empty diff: `failure`), `publish_error` (idempotent retry by `external_id` = artifact hash), ledger corrupt/missing (calibration advisory at factor 1.0 with warning).
- Every sub-5 output leads with the score, then the per-finding deduction lines, coverage/model/identity lines, blocking questions, and a generated **"To reach 5/5:"** checklist (every deducting card + every failed predicate clause).

## Fix loop contract (Phase 172)

- Fixer input: only gauntlet-*proven* findings and deterministic CI failures. `refuted` excluded; an `unproven`/`degraded` blocker is a human handoff, never a guess.
- Fixer is a separate coding invocation (`createMuseCoder`); the review/adversary completers keep `--disable-write`. It returns one strict unified-diff patch; the host applies it sandbox-side with `git apply --check` + `--whitespace=error-all`. Unparseable/non-applying patch consumes the round.
- Guardrails (any hit discards the patch): only files in the original PR diff plus their test files; deny `.github/**`, `CODEOWNERS`, loop/repo config, `package.json` scripts and lockfiles, migrations, `.env*`/secret material, binaries, symlinks, mode changes, submodules, deletes/renames (v1); new files only tests. Test-weakening (removed test lines, added `skip`/`todo`/`xfail`/`only`) is rejected. Defense in depth: the App never requests `workflows` permission, so workflow pushes are refused by GitHub itself.
- Bounds (defaults; repo config may only tighten): 3 fix rounds per PR; 25 total Muse invocations per PR including failures; 45 min/round, 4 h/PR, CI wait <= 30 min/round; per round <= 10 files / <= 400 changed lines / <= 2 new test files; cumulative <= 25 files / <= 1000 lines. Model concurrency 1 (single Muse seat); priority review > re-review > fix.
- No-progress (empty patch, unchanged tree, previously-pushed patch hash, identical open-finding set and score) -> `HANDOFF_NO_PROGRESS`. Regression pre-push discards the worktree; post-push gets exactly one bot revert commit, then `HANDOFF_REGRESSION`. Bot lines > 50% of the PR diff, or any patch touching a repo-declared sensitive glob, requires a human approval before merge even at 5/5 (`READY_NEEDS_HUMAN`).
- One commit per round, never amended: `fix(ultrathink): round N - <finding-ids>` with `Ultrathink-Round`, `Ultrathink-Base-SHA`, `Ultrathink-Artifact` trailers. Self-push webhooks never trigger ad hoc; the new head re-enters through the state machine with fresh CI + fresh review. Test commands come from base-branch config and run in the hermetic prover runner; a pre-patch baseline distinguishes pre-existing red from fixer regression.

## Merge contract (Phase 173)

New `appMergeGate()` - the ship CLI's `reviewPasses`/`mergeGate` and its waiver/verdict paths are *not* reused in App mode. All must hold, re-read live at merge time; any read/parse/pagination error fails: canonical predicate true and derived score exactly 5 for the current head; artifact hash valid; coverage complete, not degraded, zero unproven blockers; zero open review threads; every named required CI context present for this head with conclusion `success` (absent context fails - no "checks: none" hole; `skipped`/`neutral` only for explicitly allowlisted contexts); PR open, non-draft, mergeable; no outstanding human `CHANGES_REQUESTED`; conversations resolved; same-repo head; lease epoch current; no waiver path exists in this code.

Merging arms GitHub auto-merge (or merge queue where configured) so GitHub re-evaluates required checks at merge time; any head change disarms it first. The owner-applied ruleset on `main` independently requires a PR, conversation resolution, blocked force-push/deletion, the CI contexts, and `Ultrathink / Confidence Score` *pinned to this App's integration id*. Bypass actors: none for the App; break-glass is a human editing the ruleset (audited by GitHub). The App holds no `administration`/`workflows`/`actions` permission and cannot weaken the gate that judges it.

## App identity, permissions, events (Phases 168-169)

- Manifest flow (all steps within 1 h): `GET /github/manifest/start` (versioned `deploy/github-app-manifest.json`, `state` 128-bit random, stored hashed, 1 h, single-use) -> GitHub App creation under `swcstudiospace` -> `GET /github/manifest/callback` converts the code and stores App ID/client ID/PEM/webhook secret as 0600 files -> service restart loads them as systemd credentials. Until credentials exist the service boots in unregistered mode (manifest/setup/health only). `GET /github/setup` renders instructions only; its `installation_id` query param is spoofable and never trusted - installation truth comes from `installation` webhooks reconciled against `GET /app/installations`. No user OAuth in v1 (`request_oauth_on_install: false`).
- Manifest: `name: "Ultrathink by SWC Studio"`, `public: false`, `hook_attributes.url: https://review.swcstudio.space/github/webhook`, DNS-only (grey-cloud) subdomain so GitHub source CIDRs stay visible for an nginx allowlist; the existing Cloudflare-only MCP vhost is untouched.
- Permissions (minimum): `contents: write` (clone private repos, CAS fix commits, merge), `pull_requests: write` (reviews + inline comments, read state, merge), `checks: write` (check runs - GitHub Apps only), `metadata: read` (mandatory). Excluded: `issues` (no issue comments or `@bot` commands in v1), `administration`, `workflows`, `actions`.
- Per-role token downscoping (GitHub-enforced): publisher/merger tokens are minted in Zone 1 per job; any token handed toward execution never includes `checks` - the executor cannot forge its own pass. Tokens are cached in memory only, keyed `(installation, repo, permission-set)`, refreshed before expiry, never persisted or logged.
- Events (minimum): `pull_request`, `check_suite`, `check_run` (only `rerequested` on our own check), `installation`, `installation_repositories`. Excluded: `push`, `issue_comment`, `pull_request_review_comment`, `workflow_run`.
- Webhook ingress: raw bytes first (5 MiB cap, 413 beyond), HMAC-SHA256 over raw bytes, `timingSafeEqual`; bad signature -> 401 with no detail and nothing stored; `X-GitHub-Delivery` GUID is the dedupe primary key (duplicate -> 200 no-op); delivery row + derived job persist in one SQLite transaction before the 202 ack (never ack-then-lose; DB down -> 503 before insert); a 5-minute reconciler re-enqueues unseen heads because GitHub does not durably retry deliveries.
- Durable state: new SQLite DB (`bun:sqlite` WAL, 0700 `StateDirectory`): `installations`, `installation_repos`, `deliveries`, `review_jobs` (states `queued -> leased -> reviewing -> fixing -> awaiting_ci -> gate_ready -> merging -> merged`, plus `superseded | cancelled | needs_human | terminal_failed`; `UNIQUE(repo_id, pr_number, head_sha, round)`; one active job per PR; lease with heartbeat and fencing epoch - a new `synchronize` supersedes and revokes), append-only hash-chained `job_events` (the auditable 5/5 trail: predicate values at gate time, model, prompt/diff hashes, budgets before/after), `manifest_states`.

## Phases 167-175 (each: own branch, PR, green CI, squash-merge; tracker mapping inline)

### 167 - Canonical confidence contract (pure review core)

- Files: `src/review/confidence-score.ts` (+ test), `src/review/finding-card.ts` (`claim`/`witness`/`confidence`, stable key, checkout grounding), `src/review/artifact-store.ts` (optional `confidenceScore` field + validation), `src/review/muse-ember.ts` (envelope v2 prompt/parser; header contract updated), test updates (`finding-card`, `muse-ember`, `artifact-store`, `src/ship/muse-review` adapter keeps compiling - ship consumes the canonical score/comments shape, no behavior change to ship gating in this phase).
- Acceptance: adapter mapping table tested; each 5/5 predicate clause falsified singly yields not-5; calibration factor 0 cannot yield 5 while a deducting card exists; fabricated snippet fails grounding; line-drift stable-key dedup; deterministic replay from a stored artifact; advisory-at-5 disclosed; `shame-score` untouched and its tests unchanged.
- Trackers: n2.3, n2.4, n4.1-n4.4, n5.5.

### 168 - Review App skeleton + manifest + shadow ingress

- Files: new `services/review-app/{server,config,store,webhook,manifest,types}.ts` (+ tests), `services/review-app/tsconfig.json`, root `check:services` extended to both services; modified `src/env-registry.ts` (every `ULTRATHINK_REVIEW_*` / `GITHUB_APP_*` var; enforced by `env-registry.test.ts`); new `deploy/github-app-manifest.json`, `deploy/nginx-review.swcstudio.space.conf`, `deploy/ultrathink-review.service` (cloned hardening from `ultrathink-web.service`, `User=ultrathink-gh`); `policy/units.rego` coverage for the new unit/vhost. Nothing under `services/ultrathink/` changes.
- Behavior: boots unregistered (manifest/setup/health only) and defaults `ULTRATHINK_REVIEW_MODE=off`; webhook route 404s while unconfigured; with credentials + `shadow`, verified deliveries are deduped, persisted and acked < 10 s; zero GitHub writes, zero model calls.
- Acceptance: bad-signature, replay, oversize, wrong-content-type, unknown-installation and ack-latency tests; manifest `state` single-use/expiry tests; `systemd-analyze verify` clean.
- Owner-gated exit (LP1, may lag the merge): register the App via the manifest flow, install on a **test repo only**, DNS + cert for `review.swcstudio.space`; real `ping`/`pull_request` deliveries recorded, forged POST rejected, replay deduped.
- Trackers: n1.5, n2.1, n3.1, n3.2, n5.4, n5.7, n6.1, n6.2.

### 169 - App auth + PR ingestion + job FSM

- Files: `services/review-app/{app-auth,github-client,jobs}.ts` (+ tests). Hand-rolled RS256 App JWT (`node:crypto`, `iat = now-60`, `exp <= now+540`) and installation tokens - no new dependencies (repo is zero-runtime-dependency; Probot/Octokit rejected). GitHub client pinned to `https://api.github.com`, `redirect: "error"`, pinned API version header, bounded body reads, `Retry-After`/secondary-rate-limit backoff surfaced into job backoff.
- Behavior: per-role downscoped token minting (broker refuses `contents: write` until Phase 172 and never mints `checks` for execution roles); ingestion re-fetches PR/files/commits, pins head+base+tree SHA, classifies fork vs same-repo, reads base-branch repo config cached by base SHA; FSM leases/heartbeats/supersede; reconciler timer (`deploy/ultrathink-review-reconcile.{service,timer}`).
- Acceptance: JWT claims/expiry tests with a fixture key (tests only); token-scope tests prove an execution-role token request cannot include `checks`; supersede revokes a live lease; reconciler enqueues a missed head exactly once.
- Trackers: n3.2, n3.3 (GitHub side), n5.2 (GitHub side), n6.3, n6.6 (retry core).

### 170 - Review worker + sandbox execution (Zones 2-3)

- Files: `services/review-app/{worker-protocol,review-worker,sandbox}.ts` (+ tests), `deploy/ultrathink-review-worker.service` (`User=ultrathink-muse`), `deploy/ultrathink-fix-sandbox.service` (`User=ultrathink-fix`); delete/replace the root draft `deploy/ultrathink-worker.service`; modified `src/muse/complete.ts` (env allowlist - the leak fix above) and `src/review/prover.ts` (runner retargeted at the sandbox executor; pinned commands, `--ignore-scripts` installs, budgets intact).
- Behavior: UDS lease protocol with `SO_PEERCRED` uid checks; Zone 2 runs routing -> Ember envelope v2 -> cards -> adversary/prover gauntlet -> `confidence_score.v1` -> artifact, concurrency 1; Zone 3 provides the hermetic witness/test runner (distinct uid, `PrivateNetwork`, read-only tree at the pinned SHA, tmpfs HOME, CPU/memory/time caps). Red-team fixtures land in `fixtures/review-redteam/` (prompt-injection corpus, hostile tests, test-weakening cases).
- Acceptance: env canary test (planted `META_API_KEY`/`GH_TOKEN` never reach the Muse child or logs); sandbox denies `$HOME`/env/network/`127.0.0.1:8795` reads and writes outside tmp, job ends `sandbox-violation` with no token material in transcripts; injection corpus cannot produce a 5; OMP-independence dry run (OMP absent from `PATH`).
- Owner-gated exit (LP2 + LP3): create `ultrathink-muse` and perform its interactive `muse login`; one live Ember review and one live adversary call as that uid under systemd; hostile-PR proof on the test repo. `fix` mode cannot be enabled before LP3.
- Trackers: n2.3 (execution), n3.3, n3.4 (as superseded), n3.6, n5.2, n5.3, n6.4, n6.5.

### 171 - Advisory publisher (check + review)

- Files: `services/review-app/publish.ts` (+ test), pure planners from Phase 167 (`toCheckRunOutput`, `toReviewComments`, thread reconciliation).
- Behavior: mode `check` publishes `Ultrathink / Confidence Score` (`queued -> in_progress -> completed`, `external_id` = artifact hash; ambiguous-retry adoption by listing runs for `(head_sha, app, name)`) and one `COMMENT` PR review per round at `commit_id = head_sha`. Inline comments only on lines proven inside diff hunks (one off-diff line 422s the whole review - degrade to summary-only). Findings deduplicate by stable key across rounds; refuted threads are resolved with the counterexample; the sticky summary carries the marker `<!-- ultrathink:confidence-score -->`. Conclusions stay advisory (`neutral` on completion, `action_required` on handoff) until Phase 174; `.github/workflows/muse-review.yml` remains for comparison.
- Acceptance: publish plans are pure and replay-safe (resolve/leave/repost-outdated/refuted cases); annotation batching (<= 50/request, output <= 65 535 chars); duplicate-crash retry publishes exactly one check and one review.
- Trackers: n2.2 (as superseded - publication coordination), n2.3 (PR surface), n4.4, n6.4.

### 172 - Bounded fix loop

- Files: `services/review-app/{fix-loop,patch-policy}.ts` (+ tests), `src/muse/coder.ts` (new `createMuseCoder`, separate from the read-only completer); budget ledger in `review_jobs`/`job_events`.
- Behavior: the full contract above - patch-only protocol, guardrails, baseline vs post-patch tests, CAS commit from Zone 1, fresh CI + fresh review per round, terminal handoffs (`HANDOFF_MAX_ROUNDS | NO_PROGRESS | REGRESSION | UNPROVEN_BLOCKER | SCOPE | CONFLICT | CI_PREEXISTING | BUDGET[_TIME] | AUTH`, `FORK_READONLY`, `READY_NEEDS_HUMAN`). Label-gated (`ultrathink:fix`) and test-repo first.
- Acceptance (negative tests mandatory): deny-path patch never commits; test-weakening patch rejected; CAS failure pushes nothing; regression triggers exactly one revert; fork PR receives zero push attempts; same-tree re-review cannot raise a score; invocation budget counts failures.
- Owner-gated exit (LP4): seeded fixable PR reaches 5/5 within bounds; seeded unfixable PR terminates `budget-exhausted`; seeded workflow-path fix terminates `needs-human` and pushes nothing.
- Trackers: n1.3, n2.5, n4.5-n4.7, n5.6, n6.5-n6.7.

### 173 - Merge controller + ruleset config

- Files: `services/review-app/merge.ts` (+ test, `appMergeGate`), `deploy/github-ruleset-main.json` (owner-applied, as code), optional stable aggregate CI job in `.github/workflows/ci.yml` if matrix names prove unstable as required contexts; `src/ship/types.ts` gains reviewer `"app"` (the `greptile` value is deprecated, not yet removed) so local ship can read App artifacts.
- Behavior: mode `merge` arms auto-merge only from `READY_TO_MERGE` after `appMergeGate`; any head change disarms before further work; REST merge (if used) always passes expected `sha`. Startup self-check refuses `merge` mode when no ruleset requiring the App check is detectable. Sensitive-glob / bot-line-share human-approval rule enforced.
- Acceptance: gate predicate negatively tested per clause (4.99, `null` score, stale SHA, absent/`none`/skipped-required CI context, waiver present, truncated coverage, draft, fork); head-change disarms auto-merge before any merge call.
- Owner-gated exit (LP5): ruleset applied to the test repo's default branch; 5/5 + green merges; head advanced post-review does not; sensitive-path PR at 5/5 waits for a human. `merge` mode on this repo stays off until Phase 174.
- Trackers: n1.2, n2.4 (gate), n4.7, n6.7.

### 174 - Calibration ops + promotion to required check

- Files: `src/review/calibration.ts` (records gain optional `findingId`/`category`; one-label-per-head becomes per-finding, append-only, back-compatible), `src/review/artifact-cli.ts` + ship label prompts (labeler != PR author for gate-eligible labels; human/merge-outcome labels only - fix-loop auto-labelling "patched" is self-fulfilling and is not used for eligibility), metrics already in `routing.ts` surfaced on the service `/metrics` + weekly summary; `.github/security-policy.json` `requiredChecks += "Ultrathink / Confidence Score"`; delete `.github/workflows/muse-review.yml`; conclusions become truthful (`success`/`failure`).
- Code may merge early; **promotion is exit-gated on LP6 + LP9**: >= 20 labels with `isGateEligible=true` (precision/ECE printed, auto-demotion observed on synthetic decay) and >= 2 weeks / >= 30 real PRs in `check` mode on this repo with escape/override rates reviewed by a human. Until both are recorded the check is not made required and no "replaces Greptile" claim is made.
- Owner actions: apply the ruleset to this repo's `main` (App check pinned by integration id, strict/up-to-date); after one green week, uninstall Greptile and cancel its billing. Exit evidence: a <5/5 PR is actually unmergeable (API/screenshot) and a 5/5 PR merges. Rollback: ruleset toggle + `security-policy.json` revert (documented, minutes).
- Trackers: n1.1, n1.2, n5.5 (closeout).

### 175 - Operations hardening, drills, audit

- Files: `docs/ops/runbook-review-app.md` (key/secret rotation incl. dual-key window, installation suspend/reinstall, redelivery procedure, quota dashboards, alert table, PEM offline-backup custody), chaos cases at the App seams (broker down, sandbox OOM, GitHub 5xx / secondary rate limit), release smoke extended to the new units, DR snapshot lists include `/var/lib/ultrathink-review`, monthly kill-switch/restore drill timer modeled on `ultrathink-drill.timer`; `docs/roadmap/program-vii-audit.md` in the V/VI audit format.
- Owner-gated exits: LP7 (every kill switch executed once with timing - label-stop mid-run, installation suspend, `mode=off`) and LP8 (quota drive: reviews degrade to `action_required`/`neutral`, never a synthetic 5/5, queue drains after reset). `systemd-analyze security` exposure for all new units recorded in the runbook. LP10 is listed as the explicit remaining gap.
- Trackers: n6.1-n6.7 (closeout), n7.6, n7.7.

## Live-proof gates (no claim before its proof)

| Gate | Proof required | Forbidden claim until then |
|---|---|---|
| LP1 Ingress authenticity | Real deliveries + forged-signature rejection + replay dedupe + ack < 10 s | "Webhook endpoint is secure/live" |
| LP2 Subscriptions serve the worker uid | Live Ember + adversary calls as `ultrathink-muse` under systemd; auth-failure path observed | "Uses your Muse / Muse subscription" |
| LP3 Sandbox contains a hostile PR | Seeded hostile test denied everywhere, `sandbox-violation`, clean transcript | "Safe to run on untrusted PRs" |
| LP4 Fix loop terminates honestly | Fixable -> 5/5; unfixable -> budget handoff; deny-path -> needs-human, no push | "Autonomously fixes PRs" |
| LP5 Merge correctness | 5/5 + green merges; moved head does not; sensitive path waits for human | "Merges only at 5/5 + green CI" |
| LP6 Calibration | >= 20 labels, eligible, precision/ECE printed, auto-demote observed | "Confidence score" as calibrated; any Greptile-parity wording |
| LP7 Kill switches | Each switch executed once with timing | "Operator can stop it" |
| LP8 Quota behavior | Driven to subscription rest; degrades closed; drains after reset | Any SLO/latency number |
| LP9 Soak | >= 2 weeks, >= 30 real PRs in `check` mode, rates human-reviewed | "Replaces Greptile" |
| LP10 Second-party install | BYO-credential transport (future program) | "Installable GitHub App" for anyone but the owner |

No wave-skipping: `fix` before LP3, `merge` before LP5, "required check" before LP6 + LP9 are all forbidden, independent of code readiness.

## Owner-only blockers (agents cannot do these)

1. Register the App (manifest click-through) under `swcstudiospace`; confirm org-vs-user ownership and that the name/slug **Ultrathink by SWC Studio** is available; install it and select repositories; re-approve any future permission increase.
2. Create `ultrathink-muse` and run its interactive `muse login` (real TTY/browser); confirm the Muse subscription's terms permit unattended server-side automation on a seat shared with interactive use, and whether an extra seat is required. Confirm the model id: repo default `muse-spark-1.3-contributor` is treated as "Muse Ember" until corrected via `muse exec --list-models`.
3. DNS `review.swcstudio.space` (DNS-only) + Let's Encrypt certificate; approve VPS changes (three users/units, nginx install + reload) as held operator changes.
4. Apply the `main` rulesets (test repo in 173, this repo in 174); decide human-approval requirements and the merge method default. The App deliberately cannot do this itself.
5. PEM custody: copy the converted key into offline/age-encrypted backup; a lost conversion response means regenerating the key in the App settings UI.
6. Calibration labelling labour (LP6) and the soak review (LP9); Greptile uninstall + billing cancellation after one green week post-promotion.
7. Fail-closed sign-off: quota exhaustion blocks merges (only escape is a human ruleset edit); confirm per-PR/per-day budget defaults and the sensitive-glob list before `fix`/`merge` modes are enabled on this repo.

## Verification (every phase PR)

From the phase worktree, after the last edit and before opening the PR - the commands this repo defines (`package.json`):

- `bun run check` (root `tsc`), `bun run check:services`, `bun run lint` (biome), `bun run deadcode` (knip), `bun run grep-gate`.
- `bun test` - full suite; pre-existing failures are reported, never fixed opportunistically. The repo also exposes `npm test` / `npm run lint` per `AGENTS.md`.
- Service/deploy phases additionally: `systemd-analyze verify` on new units, `bash policy/check.sh`, and the phase's named acceptance tests (each gate predicate negatively tested).
- PR -> green CI -> squash-merge; merge commits are verified on `origin/main`, then local branches are deleted. Live-proof gates above are recorded with owner-observed evidence; fixture/fake-seam tests never substitute for them.
