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

A second model pass (`src/ship/ai-security.ts`) over the diff plus the
deterministic stages' findings, numbered D1..Dn. It runs through the
same five-bot replacement chain as the review - Muse headless `muse
exec` first (empty preset, tools off, same model route and step cap),
then Claude API, DeepSeek API, Qwen CLI, OpenRouter via omp; the first
leg whose reply passes `parseAiReply` wins and stamps the stage detail
`via <signalSource> <model>`. Every leg failing or skipping records the
stage failed naming each leg's reason. Its one job is exploitable
chains: impacts no single finding shows.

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
- **Data egress (policy decision):** before the hierarchy the pass was
  Muse-only and OAuth-gated, so the diff and the deterministic findings
  left the runner for one provider. With the hierarchy on, a Muse
  failure sends the full PR diff plus every D-ref finding (SCA
  advisories and Opengrep matches: provenance, severity, path and
  body) to Claude API, DeepSeek API, Qwen CLI and OpenRouter in turn,
  each under its own provider's retention and training terms. This
  widens the security pass's egress scope to the same provider set the
  review already sends the diff to; it is accepted deliberately so an
  exhausted Muse does not fail the stage. A repo whose code or
  findings must not reach those providers sets
  `MUSE_SECURITY_AI_HIERARCHY=off` (this pass on Muse only, the review
  keeps its hierarchy), `ULTRATHINK_REVIEW_HIERARCHY=off` (Muse only
  for both) or `MUSE_SECURITY_AI=off` (no AI pass), or leaves the
  non-Muse providers' credentials unset so those legs skip.
- **Cost note:** the pass is a second model call per review round. It
  runs every round in shadow so Phase 7 has calibration evidence;
  `MUSE_SECURITY_AI=off` is its off-switch, and
  `MUSE_SECURITY_AI_HIERARCHY=off` pins Muse for the pass.
  **Latency:** the stage's `timeoutMs` bounds the whole chain, not each
  leg. The legs share one deadline: each runs under the time still left
  (the Muse/Qwen/OpenRouter child's timeout, the API legs' abort
  signal), and once it is spent the remaining legs record `skipped
  (stage timeout of <N>ms spent)`. A failing chain can still bill up to
  five model calls, one per provider.
- **Sticky leg:** the pass keeps its own sticky session across rounds,
  separate from the review's, so a review-leg failure never changes
  which provider the security pass tries first.

## Reconciliation with the detections programme (P-SPE-15, SPE-46296)

Two programmes in this org now produce security findings with rules:
this review stack (per-PR, code-side) and the detections programme
(`swcstudiospace/detections`, log-side, Sigma). This section records
where they share one schema, where they deliberately differ, and the
mapping between them - so a reader moving between the two never has to
guess what a severity or a citation means.

### The shared layer is the finding record, not the rule file

Both worlds converge on the same finding shape - the ledger model in
`docs/review-rubric.md`: a stable id, a kind, a severity on a shared
four-step scale (below), a provenance that names the producing rule or
advisory, evidence, and a disposition with an author and a reason. The
detections evaluator's verdicts are recorded against the same concepts
(rule id, severity, disposition) in Substrate. Rule FILES legitimately
differ, because the engines and targets differ:

| | Review side (this repo) | Detections side (detections repo) |
| --- | --- | --- |
| Rule format | Opengrep YAML (`src/ship/opengrep-rules/`) | Sigma YAML (spec v2.1.0) |
| Target | Source code in a PR diff | Log/telemetry events |
| Engine | Opengrep 2.1.0, pinned + hash-verified | pySigma evaluator on the VPS (bindings manifest, shadow/live modes) |
| Rule id | Dotted authoring id (`muse.javascript.eval-usage`) | Stable UUID + title |
| Lifecycle | Corpus version in the corpus README | `status`: experimental, test, stable, deprecated |
| Fixtures | Must-match + must-not-match calibration cases | Event fixtures with expected match counts, both directions |

Forcing one rule format on both would buy nothing: a Sigma rule cannot
express an AST pattern over a diff, and an Opengrep rule cannot express
a log correlation. What must not differ is what a FINDING means once
either engine produces one.

### Severity mapping

| Review (this rubric) | Sigma `level` | Meaning |
| --- | --- | --- |
| blocker | critical | Act now; the score caps at 2 / the detection pages a human |
| major | high | Real defect or exposure; deducts / deploys live |
| minor | medium, low | Recorded with reasoning; volume-capped in scoring |
| nit | informational | Counted, never scored |

The AI chained-exploit ceiling has no detections-side analogue yet; if
the detections programme adds an AI triage lane, this ceiling is the
precedent: model-derived severity never exceeds the corroborated cap.

### Provenance and citation conventions (shared)

- Every finding cites its producer in one token: review side
  `sca:<GHSA-id>`, `opengrep:<rule-id>`, `ai-security`, `incumbent`;
  detections side the rule UUID. Citations are never paraphrased away.
- Both sides cite the shared weakness vocabulary where one applies:
  CWE on code-side rules, MITRE ATT&CK tags mandatory on Sigma rules;
  an Opengrep rule SHOULD name its ATT&CK technique in metadata when
  one clearly applies (the v1 corpus names CWEs; ATT&CK tags are a
  corpus-v2 candidate, not a retrofit).
- Vendoring discipline is one discipline in both repos: pinned
  upstream versions, verbatim-or-authored provenance recorded at the
  corpus (review: corpus README, all rules authored in-house under
  AGPL-3.0-or-later; detections: VENDORING.md, SigmaHQ rules under the
  Detection Rule License 1.1 at a pinned commit), and fixtures proving
  both directions before a rule counts as live.
- Accepted risk is one concept in both: a recorded disposition with an
  owner, a reason, and a review-by date - on the review side a waived
  ledger finding sourced from the base branch's
  `.github/audit-accepted-risk.json`; on the detections side a binding
  held at shadow with its reason in the bindings manifest. Neither
  side silently skips.

### What stays separate, deliberately

- Deployment: review rules ship with the driver (REVIEWER_REF pin
  discipline); detection rules ship through the bindings manifest and
  the evaluator. A rule existing in a repo is not a rule live anywhere
  - both programmes report built / wired / live separately.
- Identity: review findings are per-PR (`F-<n>`, never reused within
  the PR); detection findings are per-event against a persistent rule
  UUID. The ledger model is the bridge if the two ever join in one
  report.
