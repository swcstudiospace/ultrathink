# Architecture Blueprint: Muse binary install step rollout (Tb0f4-arch)

Correlation: `b0f4f43b-9067-4d74-b0ba-548931537b22`
Task: `Tb0f4-arch` | Capability: `design.blueprint` | Version: 1.0.0
Inputs: `docs/requirements/muse-review-rollout.md` (Tb0f4-req, PROVISIONAL,
A-1..A-3 unconfirmed), `docs/requirements/muse-review.md` (REQ-MR-01..06),
`docs/adr/0020-muse-code-review.md`, `.github/workflows/muse-review.yml`.
Answers A02 Q-3: see §3 (decision) and ADR-0021 (proposed).

## 1. How the reference works today (pstack `how`, read-only walkthrough)

In `swcstudiospace/ultrathink`, `.github/workflows/muse-review.yml` runs on
`pull_request` (opened/synchronize/reopened), least-privilege permissions
(`contents: read`, `checks: write`, `pull-requests: read`), 20-minute job
timeout, per-ref concurrency cancel. Step order: checkout PR head SHA
(`fetch-depth: 0`, `persist-credentials: false`) → setup Bun/Python/Node →
`bun install --frozen-lockfile` → "Require review token" (fail closed when the
`MUSE_OAUTH_TOKEN` secret is unset) → "Install Muse binary" (lines 57-97:
`MUSE_VERSION=1.4.18-R8587.1`, lookaside manifest fetch, first linux x86
artifact with url+sha256, `sha256sum -c`, install to `$RUNNER_TEMP/bin/muse`,
`GITHUB_PATH`, `muse --version`) → "Run Muse review"
(`bun -e` imports `reviewWithMuse` from `./src/ship/muse-review.ts`) →
"Post Ultrathink Muse Review check" (`if: always()`, success iff completed
and score ≥ 5). `reviewWithMuse({cwd, repo, prNumber, headSha, timeoutMs,
env?})` returns the `ReviewResult` of `src/ship/types.ts` (integer score
0..5; 5 requires 0 comments; <5 requires ≥1; auth/parse failure is
`status: "failed"`, never a score). Enrolment is per repository: GitHub App
install ("Only select repositories") + Actions secret, both org-owner actions
(`docs/github-app-install.md` §3-§4). The 4 other target repositories
(`agent-substrate`, `swarm`, `realm`, `OmpOS`) have no `muse-review.yml` and
no `src/ship/muse-review.ts` (A02 rollout spec §1, re-verified by listing
each sibling `.github/workflows/` on 2026-12-07).

## 2. Arena (pstack `architect` + `arena`, applied inline)

Rubric: (a) literal AC-1..AC-12 compliance, (b) one reviewer source of truth,
(c) drift surface, (d) enrolment burden, (e) blast radius on the reference.

| Candidate | Shape | Verdict |
|---|---|---|
| A. Copy workflow + vendor `muse-review.ts` per repo | 4 forked reviewer copies | Reject: 4 reviewer forks drift; `ReviewResult` parity (REQ-MR-01) re-proven per repo |
| B. Reusable workflow (`workflow_call`) in ultrathink | thin caller `jobs: uses: …@<sha>` | Reject as base: caller file has 0 steps → fails AC-1/AC-2 literally; called-workflow permissions can only be downgraded and `secrets: inherit` widens secret exposure vs AC-10's exact set |
| C. Per-repo caller workflow + pinned reviewer checkout | literal steps per repo; reviewer imported from a second checkout of ultrathink at a pinned SHA | **Base.** Passes AC-1..AC-12 literally; one reviewer source; reference file untouched (AC-11) |
| D. Per-repo native reviewer ports (Python etc.) | 4 reimplementations of the review/parse logic | Reject: highest parity and maintenance cost, no requirement asks for it |
| E. Central App host runs the review | no per-repo review execution | Reject: contradicts ADR-0020 §3 ("webhook triggers, ship gate reviews"), AC-9's per-repo Actions secret, and makes the install step meaningless |

Grafts into C: B's single-source pinning discipline (one `REVIEWER_REF`,
§4) and A's literal step/permissions parity with the reference (§3).
Cross-judge (arena Phase C) not run: the swarm seat has no Task/subagent
tool; candidates were scored inline against the rubric above. UNVERIFIED by
an independent model.

## 2A. Pstack alongside GSD — hook table (brief requirement)

GSD sequence and gates stay unchanged; each pstack skill is an additive
sidecar read at its named moment (ADR-0022, proposed). This task sits at the
plan/design moment, so A03 applied `how` (§1), `architect` and `arena` (§2)
inline. The execute/review moments are specified here for downstream seats;
A03 does not execute them.

| GSD moment | Pstack skill (read its SKILL.md first) | Owner seat | Entry | Exit / artifact | Guard |
|---|---|---|---|---|---|
| discuss, while gathering context | `how` | A02/A03 | subsystem scope named | read-only walkthrough: behaviour, callers, data flow (§1) | no edits, no design proposal yet |
| plan, while designing | `architect` | A03 | candidate sketch | caller usage, types and module shape locked (§2 rubric, §3 step lock, contract) | no product code |
| plan, before plan locks | `arena` | A03 | ≥2 viable mechanisms (Q-3) | base picked + grafts + rejects recorded (§2) | timeboxed; cross-judge recorded as not-run when no subagent tool exists |
| execute, while writing the change | `tdd` | A05 (+A11 for workflow files) | locked plan, cheap local test target | failing-before test named, then green run; per its SKILL.md, skip to closest verification when a failing test is impractical and say why | test encodes intended behaviour, never edited to match a wrong implementation |
| review, while verifying | `interrogate` | A08/A09 | complete diff + contract v1.0.0 | break attempts each proven by a run, or "no verified findings"; unproven items listed as dropped | findings without a proving run do not survive; report only, fixes routed back through A05 |
| review, after interrogate triage | `no-comments` | A09 (Comment Sicko spawn) | interrogate report + diff | accepted comment findings fixed at root cause; deletion/keep counts reported | verbatim-copied reference YAML comments are constraint explanations (e.g. fail-closed rationale) and AC-11 keeps: the reference file itself is 0-diff and outside this scope |

Resolved planning questions by repository evidence (not by asking): the
install step is the reference `Install Muse binary` step (A02 rollout spec
§1; assumption A-1 stays medium-confidence pending stakeholder
confirmation); this attempt is design-only because A03 never writes product
code or workflows in target repositories; the artifact sink is the repo's
existing `docs/architecture/`, `docs/adr/` and `contracts/` precedent. The
brief's `fabric frontier: drift (1 local, 13 fabric)` is recorded as an
uninterpreted observation; nothing in this design acts on it. Node claiming
(`graph_claim`) is not a tool available to this swarm seat — claim state
UNVERIFIED, owned by A01 dispatch (`swarm-a02-req -> swarm-a03-arch`
packet, verified per assignment).

## 3. Decision (Q-3): per-repo caller workflow, pinned reviewer checkout

Each of the 4 target repositories gets its own `.github/workflows/
muse-review.yml`. Ultrathink's file is verify-only, 0-line diff (AC-11).
Locked step order in every target file:

1. Checkout target PR head: `actions/checkout@<40-hex>` (reference SHA),
   `ref: ${{ github.event.pull_request.head.sha }}`, `fetch-depth: 0`,
   `persist-credentials: false`.
2. `actions/setup-python@<40-hex>` with `python-version: "3.10"` (the install
   step's manifest selection is a Python heredoc).
3. "Require review token" — verbatim reference semantics; unset
   `MUSE_OAUTH_TOKEN` exits 1 before any download (AC-9).
4. "Install Muse binary" — exactly 1 step with this name (AC-1); body copied
   verbatim from the reference step, `MUSE_VERSION: "1.4.18-R8587.1"` (AC-4,
   AC-5..AC-7). No other step may use this name.
5. Checkout reviewer source: `actions/checkout@<40-hex>` with
   `repository: swcstudiospace/ultrathink`, `ref: ${{ env.REVIEWER_REF }}`
   (`REVIEWER_REF` defined as a job-level `env` value so the `env` context
   resolves in `with:`), `path: .muse-reviewer`,
   `persist-credentials: false`.
6. `oven-sh/setup-bun@<40-hex>`, then "Install reviewer dependencies":
   `bun install --frozen-lockfile` with `working-directory: .muse-reviewer`
   (reviewer deps only; the target repo's own dependency install is never run
   — A-1: the Bun dependency step is not portable and is not copied).
7. "Run Muse review" (`id: review`): `bun -e` importing
   `reviewWithMuse, MUSE_REVIEW_TIMEOUT_MS` from
   `./.muse-reviewer/src/ship/muse-review.ts`, executed with
   `cwd` = workspace root, env identical to the reference
   (`MUSE_OAUTH_TOKEN`, `GH_TOKEN`, `PR_NUMBER`, `HEAD_SHA`, `REPO`).
8. "Post Ultrathink Muse Review check" (`if: always()`): verbatim reference
   semantics; success iff `status == completed && score >= 5`; the job fails
   otherwise (AC-3).

Invariants that make step 7 sound: the reviewer computes the diff as
`git diff origin/<base>...<headSha>` in `cwd`, i.e. over target-repo commits
— the untracked `.muse-reviewer/` checkout cannot enter that diff;
`fetch-depth: 0` on the target checkout provides `origin/<base>`;
`muse-review.json` and step outputs are written at the workspace root as in
the reference. Job shell: `name: Ultrathink Muse Review`,
`runs-on: ubuntu-latest`, `timeout-minutes: 20`, concurrency group
`muse-review-${{ github.ref }}` with `cancel-in-progress: true`, trigger
`pull_request: [opened, synchronize, reopened]`, permissions exactly
`contents: read` + `checks: write` + `pull-requests: read` (AC-10).
`setup-node` is omitted in targets (the review runs under Bun; A08 smoke
must confirm — if a transitive reviewer dep needs Node, re-add it
SHA-pinned; recorded assumption, not a silent drop).

Known pre-existing gap, out of scope: `docs/github-app-install.md` §4.3 says
the App webhook dispatches `workflow_dispatch` of `muse-review.yml`, but the
reference workflow declares no `workflow_dispatch` trigger. Parity (AC-11)
forbids fixing this in the rollout; A05/A15 to reconcile separately.

## 4. Pins — three, one owner each

| Pin | Value at rollout | Owner | Change path |
|---|---|---|---|
| `MUSE_VERSION` | `1.4.18-R8587.1` (reference fact) | A03 design → A11 bumps | same-value edit in 5 files; F2 fitness equality |
| `REVIEWER_REF` | 40-hex SHA of the ultrathink commit whose `src/ship/muse-review.ts` is the reviewer; resolved by A05/A11 at implementation, never a branch or tag | A05/A11 | deliberate PR to the 4 caller files only; identical in 4/4 |
| `uses:` SHAs | reference SHAs for checkout/setup-bun/setup-python | A18 supply-chain | AC-12 static check in CI |

Reviewer-checkout credential (human gate, blocks A05 until answered): a
target repo's `GITHUB_TOKEN` cannot read a second private repository. A11
verifies ultrathink's visibility/action-access setting first; if a token is
required, the org owner provisions one read-only credential scoped to
`swcstudiospace/ultrathink` `contents: read` as an Actions secret in each
target repo (name decided at enrolment, recorded in the workflow's checkout
`token:` input). Failure mode either way is fail-closed: checkout failure →
job failure → no completed score. This design never falls back to an
unpinned ref.

## 5. C4 containers

| Container | Responsibility |
|---|---|
| `caller-workflow` | Per-repo `muse-review.yml`: trigger, permissions, concurrency, step order (§3) |
| `binary-installer` | "Install Muse binary" step: manifest select, sha256 verify, PATH install |
| `check-poster` | "Post Ultrathink Muse Review check" step: verdict → check run, job fail below bar |
| `review-runner` | "Run Muse review" step: `bun -e` call to `reviewWithMuse` with `cwd` = target repo |
| `reviewer-source` | `src/ship/muse-review.ts` at `REVIEWER_REF` in `.muse-reviewer/` (single source) |
| `muse-binary` | Verified `muse` executable `1.4.18-R8587.1` on `PATH` |
| `target-repo` | Target PR head checkout; `origin/base...headSha` diff source |
| `lookaside-manifest` | External manifest + artifact download (HTTPS) |
| `github-checks` | External Checks API (`Ultrathink Muse Review` run on head SHA) |
| `app-enrolment` | External/human: App install + per-repo secrets + required-check setting (org owner) |

Relations: `caller-workflow -> binary-installer`,
`caller-workflow -> review-runner`, `caller-workflow -> check-poster`,
`binary-installer -> lookaside-manifest`, `binary-installer -> muse-binary`,
`review-runner -> reviewer-source`, `review-runner -> muse-binary`,
`review-runner -> target-repo`, `check-poster -> github-checks`.
`app-enrolment` has no runtime edge: it provisions secrets/installation
out-of-band before any run; the token gate (step 3, part of
`caller-workflow`) reads the provisioned secret from the step env.

Layer order (outermost → innermost): `ci` → `control` → `service` →
`platform` → `external`. Assignments: `caller-workflow:ci`,
`binary-installer:control`, `check-poster:control`, `review-runner:service`,
`reviewer-source:platform`, `muse-binary:platform`, `target-repo:platform`,
`lookaside-manifest:external`, `github-checks:external`,
`app-enrolment:external`.

Fan-out budget: 3. Hand count (UNVERIFIED, registry tools blocked — §9):
max fan-out 3 (`caller-workflow`, `review-runner`), 0 upward layer edges in
the 9 listed relations, 0 cycles, `app-enrolment` isolated by design (human
provisioning, explained above).

```mermaid
flowchart LR
  CW[caller-workflow] --> BI[binary-installer]
  CW --> RR[review-runner]
  CW --> CP[check-poster]
  BI --> LM[lookaside-manifest]
  BI --> MB[muse-binary]
  RR --> RS[reviewer-source]
  RR --> MB
  RR --> TR[target-repo]
  CP --> GC[github-checks]
```

## 6. Fitness functions (CI, for A08/A11/A18 to implement)

1. F1 step presence/order/name: exactly 1 `Install Muse binary`, before the
   review step, in 5/5 files (AC-1, AC-2).
2. F2 pin equality: `MUSE_VERSION` identical in 5/5 (AC-4); `REVIEWER_REF`
   identical and 40-hex in 4/4 target files.
3. F3 permissions exactly the 3 grants, 0 extra writes (AC-10).
4. F4 every `uses:` 40-hex SHA-pinned, 0 unpinned (AC-12).
5. F5 install-step body hash equals the reference step body (normalized
   whitespace) — drift guard behind AC-5/AC-6/AC-7.
6. F6 `arch_contract_check` green on `contracts/muse-review-rollout.openapi.json`.
7. F7 this blueprint's C4 checks: fan-out ≤ 3, 0 layer violations, 0 cycles.

## 7. NFR allocation summary

Full bindings: `docs/architecture/nfr-bindings-Tb0f4-arch.md`. NFR-P1
(install ≤ 120 s p95) → contract `info.x-install-p95-s`, budget on
`binary-installer`, 20-min job timeout unchanged. NFR-S1 (0 unverified
execution paths) → `binary-installer` sha gate + F5. NFR-S2 (token 0 log
occurrences) → step-env-only token reads + reviewer secret redaction.
NFR-C1 (supply-chain pinning) → F2/F4. a11y/i18n: not applicable per A02 §4
(0 UI surfaces). No live measurements exist yet; absence is not a pass.

## 8. Threat model (STRIDE, trust boundary = workflow runner)

- Spoofing/Tampering of the binary: HTTPS manifest + pinned version +
  `sha256sum -c` before `install`. Residual: the sha comes from the same
  manifest channel (unsigned); integrity is only as strong as that channel.
  A10 to accept or require an out-of-band sha pin per version bump.
- Tampering of reviewer code: `REVIEWER_REF` is a commit SHA, never a
  branch/tag; F2 enforces parity.
- Information disclosure: token read from step env only, never echoed;
  `persist-credentials: false` on both checkouts; reviewer errors redacted
  (`shortError`, ≤200 chars/line).
- Prompt injection via PR diff: existing mitigation in `reviewer-source`
  (nonce-fenced diff, `muse exec` with shell/write/web tools disabled, 1
  model step) — inherited unchanged, not re-implemented.
- Elevation of privilege: exact 3-grant permissions (AC-10); fork PRs get
  no secrets, so the token gate fails them closed by design (recorded:
  external-contributor PRs in target repos will show a failing check until
  a maintainer path exists — same behaviour as the reference).
- Denial of service: 20-min job timeout, per-ref cancel-in-progress,
  review timeout `600_000` ms from `MUSE_REVIEW_TIMEOUT_MS`.

Supply chain: SBOM policy unchanged; 0 new first-party dependencies (Bun,
Python are runner toolchains already used by the reference); license matrix
unchanged (AGPL repo). Tech stack selection: GitHub Actions (existing),
Bun ≥1.2 (repo `engines`), Python 3.10 (reference pin), Muse binary
1.4.18-R8587.1 — all catalog-existing choices from the reference workflow;
no novel infrastructure.

## 9. Verification record (this run)

- File reads: A02 rollout spec, REQ-MR spec, ADR-0020, reference workflow,
  `src/ship/muse-review.ts`, `src/ship/types.ts`,
  `src/github-app/{webhook.ts,manifest.json}`, `docs/github-app-install.md`,
  `docs/install/muse.md`, `.git/config` origin (`swcstudiospace/ultrathink`),
  sibling `.github/workflows/` listings (4 targets, confirmed absent), all
  six pstack SKILL.md files named in the brief (`how`, `architect`, `arena`,
  `tdd`, `interrogate`, `no-comments`).
- Source-read checks (not runs): `arch_contract_check.py` `validate()` rules
  hand-checked against `contracts/muse-review-rollout.openapi.json`
  (openapi 3.x, `info.version` semver, 4 operations each with unique
  `operationId` and `responses`); `arch_adr.py` rules hand-checked against
  ADR-0021/ADR-0022 (`NNNN-<slug>.md` with `slugify` = lowercase
  non-alphanumeric runs to `-`, truncated to 60; `**Status:** proposed`;
  headings `Context and Problem Statement`, `Decision Outcome`,
  `Consequences`; number = max existing + 1). These are UNVERIFIED until the
  scripts actually run.
- UNVERIFIED / skipped:tool-missing — every `swarm_catalog`,
  `swarm_tool_call` (`arch_c4_fanout`, `arch_layer_violations`,
  `arch_cycle_check`, `arch_adr_slug`, `arch_contract_ops`,
  `shared_verdict`, `arch_nfr_*`, shared handover tools) and `bash`
  invocation (`arch_contract_check.py`/`.ts`, `arch_adr.py`/`.ts` twins,
  JSON parse) returned "requires approval but no interactive UI
  available". C4 counts in §5 and the contract operation count (4) are
  hand-derived; no digest was computed; `interrogate` adversary spawns and
  the `no-comments` Comment Sicko spawn could not run in this seat (no Task
  tool), so per those skills no finding is claimed as verified. Do not mark
  VALIDATED until the contract check and registry fitness tools run green.
- Human gates downstream: A-1..A-3 confirmation (stakeholder), AC-8 App
  enrolment + secrets + required-check setting (org owner), reviewer
  checkout credential (§4). ADR-0021 and ADR-0022 stay `proposed` until
  A-1..A-3 are confirmed; this design is IN_REVIEW, not approved for
  implementation.
