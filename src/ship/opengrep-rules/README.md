# Vendored Opengrep rules for Muse Review (Greptile-Parity Phase 4, SPE-46294)

Rule corpus version: **1** (`OPENGREP_RULES_VERSION` in `../opengrep.ts`).
Engine pin: Opengrep **2.1.0** (see `../opengrep.ts` for the binary pin
and SHA-256).

## Provenance and licence

Every rule in this directory was **authored for Muse Review** in
Phase 4 of the Greptile-Parity Programme. They are original patterns
written against the estate's own code shapes, not copies of any public
rule registry, and they carry the repository's licence
(AGPL-3.0-or-later). Each rule file states its provenance in its
`metadata.provenance` field. This follows the detections programme's
vendoring discipline (pin, provenance, licence recorded with the
artefact) without importing a third-party corpus whose licence would
need separate review.

## The precision bar

The corpus is deliberately small and high-precision: a noisy stage
trains everyone to ignore it, and this stage's findings land on real
PRs. A rule joins the corpus only when:

- its pattern is narrow enough that a match is a defect on its face
  (dangerous sink + dangerous shape, not either alone), and
- the calibration harness carries both a must-match fixture and a
  must-not-match fixture for it (the security suite in
  `../calibration/cases.ts`), and
- its severity is set in `metadata.muse_severity` by a human author,
  never defaulted by the engine's ERROR/WARNING/INFO scale alone.

## Rules

| Rule id | Shape | Severity |
| --- | --- | --- |
| `muse.javascript.eval-usage` | `eval(...)` call | major |
| `muse.javascript.function-constructor` | `new Function(...)` | major |
| `muse.javascript.child-process-exec-interpolation` | `exec`/`execSync` with an interpolated template string | major |
| `muse.javascript.innerhtml-assignment` | `innerHTML`/`outerHTML` assignment | major |
| `muse.javascript.sql-template-injection` | `.query`/`.execute` with an interpolated template string | major |
| `muse.generic.aws-access-key-id` | AWS access key id literal | major |
| `muse.generic.private-key-block` | PEM private key block | major |
