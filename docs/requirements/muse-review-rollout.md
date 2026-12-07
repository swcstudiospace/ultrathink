# Requirements Spec: Muse binary install step rollout to named projects

Status: PROVISIONAL (assumptions A-1..A-3 unconfirmed; tool checks skipped, see §7).
Task: Tb0f4-req. Correlation: b0f4f43b-9067-4d74-b0ba-548931537b22.
Capability: req.spec. Builds on `docs/requirements/muse-review.md` (REQ-MR-01..06)
and `docs/adr/0020-muse-code-review.md` §3.

## 0. Cleaned brief

Source brief (verbatim, no PII present): "please add that install step to the
muse-review workflow We need this for Substrate, Swarm, Realm, Ultrathink
projects and Autonogrammer/OmpOS please add them in". The task.assign payload
carries `inputs: []`; this brief text is the de facto project.brief.

## 1. Grounded facts (repo evidence)

- Reference workflow: `.github/workflows/muse-review.yml` in this repo
  (`swcstudiospace/ultrathink`, remote from `.git/config`).
- The reference contains 2 install steps: "Install dependencies"
  (`bun install --frozen-lockfile`, lines 41-42) and "Install Muse binary"
  (lines 57-97). The Muse binary step pins `MUSE_VERSION` to
  `1.4.18-R8587.1`, fetches the lookaside manifest, selects the linux x86
  artifact carrying a download URL and a sha256, verifies the download with
  `sha256sum -c`, installs to `$RUNNER_TEMP/bin/muse`, appends that directory
  to `GITHUB_PATH`, and runs `muse --version` (exit non-zero on any failure).
- The binary install step runs after the "Require review token" step
  (lines 46-53) and before the review step (line 99).
- Target project to GitHub repository mapping, from sibling checkout remotes
  under `/root/src/repos` (`.git/config` origin per checkout):
  - Substrate: `swcstudiospace/agent-substrate` (local `agent-substrate`)
  - Swarm: `swcstudiospace/swarm` (local `agent-swarm`)
  - Realm: `swcstudiospace/realm` (local `agent-realm`)
  - Ultrathink: `swcstudiospace/ultrathink` (local `claude-ultrathink`)
  - Autonogrammer/OmpOS: `swcstudiospace/OmpOS` (local `autonogrammer`; its
    origin URL is `OmpOS.git`, so Autonogrammer and OmpOS are 1 project)
- Workflow presence at spec time (`.github/workflows/` listing per checkout):
  `muse-review.yml` exists in `claude-ultrathink` and is absent in
  `agent-substrate`, `agent-swarm`, `agent-realm`, `autonogrammer`.
- Enrolment mechanism in force: `docs/github-app-install.md` §3 (install the
  Ultrathink GitHub App with "Only select repositories") and §4 item 2 (add
  the review token as an Actions secret per gated repository). App
  registration and secret entry require a `swcstudiospace` organization owner.
- The reference review step entry point is `./src/ship/muse-review.ts`
  (line 109). That file exists in this repo; the equivalent entry point in
  each other target repo is an architecture decision for A03 (see Q-3).

## 2. Assumptions and open questions

- A-1: "that install step" means the "Install Muse binary" step (§1), not the
  Bun dependency step, which is not portable to the 4 non-Bun target repos.
  Confidence: medium. Stakeholder confirmation required.
- A-2: "add them in" means each target repository gets the workflow and is
  enrolled per §1 (App installation plus secret). Confidence: medium.
- A-3: "Ultrathink projects" means the single repository
  `swcstudiospace/ultrathink`. Confidence: medium.
- Q-1: Confirm A-1. Q-2: Confirm A-2 and A-3.
- Q-3 (A03): by what mechanism does each non-Bun target repo execute the
  review after the binary is installed (reusable workflow call into
  Ultrathink, or a per-repo reviewer entry point)? Requirements in §3 state
  the outcome only; this spec does not choose the mechanism.
- Q-4: Is the rollout needed for all 5 repositories in one change set, or is
  `swcstudiospace/ultrathink` (already compliant) verify-only? §3 treats
  Ultrathink as verify-only.

## 3. Stories and acceptance criteria

### US-MRI-01 — Rollout coverage (estimate 5 points)

Story: As a maintainer of a gated project I want every pull request in my
repository reviewed by the Muse reviewer so that the 5 of 5 merge bar from
REQ-MR-02 applies in my repository.

- AC-1: Given the 5 target repositories in §1, When `.github/workflows/muse-review.yml` is read in each repository, Then the file exists in 5 of 5 and each copy contains exactly 1 step named `Install Muse binary`.
- AC-2: Given the 5 workflow files, When the step list of each file is ordered by position, Then `Install Muse binary` precedes the step that runs the review in 5 of 5 files.
- AC-3: Given a pull request opened in any 1 of the 5 target repositories, When the workflow finishes, Then a check run named `Ultrathink Muse Review` exists on the pull request head SHA reporting a score in the format `s/5` (extends REQ-MR-05).

### US-MRI-02 — Verified pinned binary install (estimate 3 points)

Story: As a maintainer I want the reviewer binary pinned to 1 verified
version across all gated repositories so that every repository grades diffs
with the identical reviewer build.

- AC-4: Given the 5 workflow files, When every `MUSE_VERSION` value is extracted, Then the 5 values are equal and the value equals `1.4.18-R8587.1` at rollout (the reference pin in §1).
- AC-5: Given a manifest fixture whose linux x86 artifact sha256 does not match the downloaded bytes, When the install step runs, Then the step exits with a non-zero code and the review step does not run.
- AC-6: Given a manifest fixture with 0 linux x86 entries carrying both a download URL and a sha256, When the install step runs, Then the step exits with a non-zero code and the review step does not run.
- AC-7: Given a manifest fixture with a matching linux x86 artifact and sha256, When the install step runs, Then the step exits 0 and its final version command exits 0.

### US-MRI-03 — Enrolment and fail-closed auth per repository (estimate 2 points)

Story: As an organization owner I want each gated repository enrolled for the
review so that a repository without enrolment never reports a passing review.

- AC-8: Given the Ultrathink GitHub App installation repository list read by an organization owner, When the list is compared with §1, Then the list contains all 5 target repositories (manual verification; organization-owner action per `docs/github-app-install.md` §3).
- AC-9: Given a target repository where the `MUSE_OAUTH_TOKEN` Actions secret is unset, When a pull request triggers the workflow, Then the job conclusion is `failure`, the step that runs the review does not execute, and no completed score exists for that run (extends REQ-MR-04).
- AC-10: Given the 5 workflow files, When each `permissions` block is parsed, Then each block grants exactly `contents: read`, `checks: write`, `pull-requests: read` and 0 further write grants.

### US-MRI-04 — Reference parity, no drift (estimate 2 points)

Story: As a maintainer I want the Ultrathink reference workflow unchanged
by the rollout so that the repository already in production keeps its exact
current grading behaviour.

- AC-11: Given `.github/workflows/muse-review.yml` in `swcstudiospace/ultrathink` at the pre-rollout commit, When the rollout change set lands, Then the diff for that file is 0 lines.
- AC-12: Given the 5 workflow files, When every `uses:` value is matched against a 40-hex-character commit SHA pin, Then 100 percent of the values are pinned and the count of unpinned values is 0.

## 4. Non-functional requirements

- NFR-P1 (perf): the `Install Muse binary` step duration is at most 120
  seconds at p95 across the first 20 runs per repository; verified by CI step
  timings, owner A13. The 20-minute job timeout from the reference stays.
- NFR-S1 (security): the downloaded binary is executed only after a sha256
  match; the number of execution paths that skip verification is 0;
  verified by AC-5, AC-6 and static read of the step, owner A10.
- NFR-S2 (security): the token value appears 0 times in workflow run logs and
  the token is read from the step environment only; verified by static read
  of the 5 files plus log inspection of the AC-3 test pull requests,
  owner A10.
- NFR-C1 (compliance): supply-chain pinning holds in all 5 files (AC-12);
  verified by static check in CI, owner A18.
- a11y and i18n: not applicable. The change adds CI configuration only; it
  adds 0 user-interface surfaces and 0 locale-dependent strings. Recorded
  here so the absence is a decision, not an omission.

## 5. Out of scope

- Choice of review execution mechanism per non-Bun repository (Q-3, A03).
- Changes to scores, merge bar, fix-loop cap, or verdict format
  (REQ-MR-01..05 stay in force unchanged).
- The `muse.model` knob, Ember migration, Greptile removal.
- Repositories outside the 5 named in §1.

## 6. Traceability

| Requirement | Criteria | Upstream | Downstream |
|---|---|---|---|
| US-MRI-01 | AC-1, AC-2, AC-3 | REQ-MR-05, ADR 0020 §3 | A03 design, A08 test |
| US-MRI-02 | AC-4, AC-5, AC-6, AC-7 | reference step §1 | A03 design, A08 test |
| US-MRI-03 | AC-8, AC-9, AC-10 | REQ-MR-04, REQ-MR-06 | human (org owner), A08 test |
| US-MRI-04 | AC-11, AC-12 | reference workflow §1 | A08 test, A09 review |
| NFR-P1, NFR-S1, NFR-S2, NFR-C1 | AC-4..AC-7, AC-10, AC-12 | ADR 0020 §3 | A10, A13, A18 |

## 7. Verification record (this run)

- File reads: `.github/workflows/muse-review.yml`,
  `docs/requirements/muse-review.md`, `docs/adr/0020-muse-code-review.md`,
  `docs/github-app-install.md`, `docs/install/muse.md`, `.git/config` origin
  in the 5 sibling checkouts, `.github/workflows/` listings in 4 target
  checkouts. All §1 facts trace to these reads.
- UNVERIFIED / skipped: `req_lint` script twins, `req_gwt_check`,
  `req_ambiguity_scan`, `req_invest_score`, `req_criteria_testability`,
  `req_nfr_coverage`, `req_traceability_coverage`, `shared_verdict`. Every
  `bash` and `swarm_tool_call` invocation in this session returned
  "requires approval but no interactive UI available". Counts by hand from
  this file: 4 stories, 12 criteria, 11 automated, 1 manual (AC-8). These
  counts are UNVERIFIED until the tools run. Do not mark VALIDATED until
  req_lint passes.
