# Muse Review security stages (Greptile-Parity Phase 4)

Status: Phase 4 in progress. The security trio lands stage by stage in
the review driver (`src/ship/`), each stage emitting the shared findings
model (docs/review-rubric.md) with its own provenance, recorded in the
ledger and disclosed on the verdict's stage line. Like the driver score,
the stages run in **shadow**: the incumbent reviewer's score still
decides merging until Phase 7 flips enforcement per stage on
calibration-harness evidence.

The trust order is deliberate: deterministic layers first (their
findings are facts with tool provenance), the AI layer last (its
findings are claims the driver disciplines). A deterministic finding is
never deleted, downgraded or rewritten by the AI layer - the AI layer
may only add its own findings and cite the deterministic ones.

## Stage 1: SCA (SPE-46293, landed)

Deterministic dependency / CVE scanning of the PR's dependency changes,
in `src/ship/sca.ts`. Generalises the estate's audit-gate precedent
(the security-scan workflow's `scripts/security-gate.ts`) into the
review loop.

- **Trigger:** the diff touches a `package.json`, `bun.lock`,
  `bun.lockb` or `package-lock.json` anywhere in the tree. Otherwise the
  stage records "ran - no dependency manifest or lockfile changes".
- **Method:** the ecosystem-native audit tool (`bun audit --json` for a
  bun.lock tree, `npm audit --json` for a package-lock.json tree) runs
  against the base tree and the head tree, each materialised in a
  scratch directory from git objects. A finding is an advisory the head
  carries and the base does not - the PR introduced it. An advisory
  that already applied to the base is not the PR's finding.
- **Severity mapping** (advisory severity to rubric severity):
  critical -> blocker, high -> major, moderate -> minor, low -> nit.
  An advisory severity outside that scale reads as major.
- **Provenance / location:** `sca:<GHSA id>`; the finding locates
  against the lockfile (`bun.lock` / `package-lock.json`), no line.
- **Accepted risks:** the reviewed repo's `.github/audit-accepted-risk.json`
  **on the base branch** (substrate precedent shape: `id`, `package`,
  `version`, `severity`, `reason`, `owner`, `review_by`) is honoured.
  The registry is read from the base, never the PR head: a PR cannot
  waive its own introductions by adding acceptances in the same change -
  an acceptance must land on the base first, through its own review. A
  matching introduction is still raised as a finding, then waived with
  the registry's reason and owner - recorded, never silently skipped.
  An acceptance whose `review_by` date has passed covers nothing.
- **Scope:** audits run per directory whose manifest or lockfile the
  diff touches (the repo root and any workspace/plugin roots alike),
  each against its own base tree.
- **Failure posture:** a tool or git failure records the stage as
  "failed" with the reason; the review proceeds and the verdict
  discloses the degradation.

## Off-switches

Every stage names its off-switch (set to `off`, `0`, `false` or `no`):
`MUSE_SECURITY_SCA`, `MUSE_SECURITY_OPENGREP`, `MUSE_SECURITY_AI`.
A disabled stage records "skipped" on the verdict with the switch
named - disabling is a disclosure, not a silence.

## Later stages

Stage 2 (Opengrep, SPE-46294) and stage 3 (AI chained-exploit,
SPE-46295) extend this document as they land; the shared rule/finding
schema reconciliation with the detections programme (P-SPE-15) is
SPE-46296.
