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

## Stage 2: Opengrep (SPE-46294, landed)

Deterministic SAST pattern scanning of the diff, in
`src/ship/opengrep.ts`, with Opengrep 2.1.0 (the open-source Semgrep
fork) and a vendored rule corpus authored for this estate
(`src/ship/opengrep-rules/`, corpus version 1: seven rules - eval and
Function-constructor, shell-exec and SQL template interpolation,
innerHTML assignment, AWS key ids, PEM private keys; see that
directory's README for provenance, licence and the precision bar).

- **Method:** the diff's changed files are materialised at the PR head
  and scanned; only matches on lines the diff **adds** become findings.
  A match on pre-existing code is not this PR's finding.
- **Pinning:** the engine version is pinned in code; on the gate's
  platform (linux-x64) the release binary's SHA-256 is verified before
  it executes, on every use. Resolution order: `OPENGREP_BIN`, an
  `opengrep` on PATH, then the pinned download into a cache directory.
  A platform with no pinned build records the stage as failed with the
  reason.
- **Severity:** set per rule by its author in the rule's
  `metadata.muse_severity` (all seven rules: major); the engine's
  ERROR/WARNING/INFO scale is only a fallback for a rule that omits it.
- **Provenance / location:** `opengrep:<rule-id>`; the finding locates
  at the matched file and line, so it posts as a line comment.
- **Precision gates:** the calibration harness carries, per corpus
  change, a must-match case (a real engine capture whose match lands
  on an added line, and whose twin on a context line is filtered out)
  and a must-not-match case (the clean fixture: parameterised queries,
  textContent, argv-array execFile - zero results from the full
  corpus).
- **Failure posture:** an engine error (broken rule, unparseable
  target) fails the stage loudly with the first error; the review
  proceeds and the verdict discloses it.

## Stage 3: AI chained-exploit pass (SPE-46295, landed)

A second model pass (`src/ship/ai-security.ts`) in the incumbent
reviewer's shape - headless muse exec, empty preset, tools off, same
model route and step cap - over the diff plus the deterministic
stages' findings, numbered D1..Dn. Its one job is exploitable chains:
impacts no single finding shows.

- **The ceiling (owner's HITL default, enforced by the driver, not by
  asking the model nicely):** blocker is never available to this
  stage. A claim lands at major only with corroboration the driver can
  verify - it names a D-ref from this round, or the KB context pack is
  on record for the PR (`corroborated_by: "kb-pack"`). Everything else
  lands at minor with its reasoning preserved. A free-text "second
  signal" is recorded in the finding's evidence as
  claimed-but-unverifiable and does not lift the ceiling. Every cap and
  demotion is written into the finding's evidence, so the adjustment
  is auditable on the ledger.
- **Facts stay facts:** the pass only adds findings (provenance
  `ai-security`); deterministic findings are never read back,
  rewritten, or re-scored by it.
- **Proof:** the calibration harness carries a chain-shaped case whose
  three claims exercise all three ceiling paths (capped, demoted,
  demoted-on-unverifiable-signal); the case fails if the ceiling ever
  leaks.
- **Cost note:** the pass is a second model call per review round. It
  runs every round in shadow so Phase 7 has calibration evidence;
  `MUSE_SECURITY_AI=off` is its off-switch.

## Later stages

The shared rule/finding schema reconciliation with the detections
programme (P-SPE-15) is SPE-46296.
