# ADR-0020. BYO credential model for Actions review

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.36 (`.planning/milestones/v1.36-CONTEXT.md`: `cred_model = byo_infra`, `actions_role = actions_native`)

## Context and Problem Statement

Program VII decision 5 fixed GitHub Actions as a deterministic CI gate only:
it must not run the subscription-backed reviewer, must not hold the App PEM,
and gains no new write grants. The evidence behind that decision was the old
`.github/workflows/muse-review.yml` shape: hosted runners have no Muse binary
or subscription auth, and exporting the owner's subscription auth to a runner
any PR can influence is prohibited (VII §"Graph assumptions", VII §15).

v1.36 changes the premise without changing the prohibition. The locked HITL
decision (`actions_role = actions_native`) makes Actions a full review lane,
and this ADR records the credential model that makes that safe: the run uses
only the installing user's *own* auth material, supplied by that user through
their own Actions secrets. The owner's subscription never serves second
parties (Program VII LP10 stands, per CONTEXT.md).

## Decision Drivers

Locked CONTEXT.md constraints that survive the overturn of VII decision 5:
(a) only BYO credentials on the runner - never the owner's login, never
shared seats; (b) fork PRs are review-only, never fix-pushed; (c) subscription
auth export uses the user's own auth material via Actions secrets with
redaction. The existing transport already deletes credential-shaped variables
from the Muse child env (`src/muse/complete.ts`: allowlisted
`MUSE_CHILD_ENV_ALLOWLIST` plus `dropJevKeys`, `META_API_KEY` deleted first);
the Actions lane must preserve that property at the workflow layer too.

## Considered Options

- **Keep VII-5 (Actions = CI gate only, status quo):** safest, but rejects
  the locked `actions_native` decision; the public-review milestone has no
  Actions lane at all.
- **Export owner/vended auth to the runner (rejected):** directly violates
  LP10 and the VII prohibition the overturn explicitly keeps. Any PR-influenced
  runner holding first-party auth is a credential-exfiltration surface.
- **BYO credentials via Actions secrets (chosen):** the user supplies their
  own `muse login` material (auth.json directory lane) or their own API-key
  lane through Actions secrets. Nothing owner-held ever reaches the runner.

## Decision Outcome

Chosen option: BYO credential model for the Actions review lane
(`.github/workflows/ultrathink-review.yml`, Phase 176; repo/app config in
`services/review-app/manifest.ts`, `services/review-app/config.ts`,
`services/review-app/repo-config.ts`, `deploy/github-app-manifest.json`,
Phase 177):

- **Two BYO lanes:** (1) auth.json-directory lane - the user's own
  `muse login` material, passed as a secret and materialized only for the
  `muse exec` call; (2) API-key lane - the user's own key via secrets.
  Both lanes are redacted in logs (`src/redact.ts`, `shortLine` in
  `src/ship/muse-review.ts`).
- **Never the owner's login:** no owner-held token, PEM, seat, or
  `META_API_KEY` override is ever exported to, or readable from, the runner.
  The child-env allowlist in `src/muse/complete.ts` stays the inner fence.
- **Fork PRs are review-only:** a fork head may receive review output, never
  a fix push. Same-repo fix pushes keep the Phase 172 CAS-on-expected-head
  rule (`createCommitOnBranch` `expectedHeadOid`, never force-push).
- **Neutral-skip when absent:** with no BYO credential present the lane
  concludes neutral (mirroring the old `muse-review.yml` comparison
  behavior), never failed, never a fabricated score. Genuine 0-file PRs keep
  the VII `empty_diff` success-without-score rule; files-present-but-empty
  diffs stay `failure`.

## Consequences

- **VII-5 is overturned in role, kept in prohibition:** Actions gains a
  reviewer role, but none of the credential prohibitions that motivated VII-5
  are relaxed. `policy/workflows.rego` W-R2/W-R4 stay in force; the App still
  never requests `workflows` permission, so workflow pushes are refused by
  GitHub itself (defense in depth, VII §"Fix loop contract").
- **Fail-closed on credential ambiguity:** any lane that cannot prove it is
  running on user-supplied material (missing secret, unparseable auth dir,
  redaction unavailable) takes the neutral-skip path. A budget breach or
  transport failure in this lane follows ADR-0021: terminal HANDOFF, never a
  merge.
- **Unchanged contracts:** `appMergeGate()` keeps its no-waiver rule (q3);
  N-1 compatibility and the base-branch-only repo-config rule are unaffected.
