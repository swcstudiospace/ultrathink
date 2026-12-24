<!-- openwiki:v1 {"module":"src/ship/calibration","sourcesHash":"ef45d7a5b8bbe9caf889951ebed9d2fb7fc32c6db674d834e8c467a23348fe88","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/ship/calibration/cases.ts","src/ship/calibration/certificate.ts","src/ship/calibration/harness.ts"]} -->
# src/ship/calibration

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides offline, deterministic calibration cases and scoring checks for the findings and driver-score pipeline in `src/ship/calibration/cases.ts`, `src/ship/calibration/harness.ts`, and `src/ship/calibration/certificate.ts`.

## Interface

`src/ship/calibration/cases.ts` exports `CalibrationSuite`, `SecurityCasePayload`, `ExpectedFinding`, `CalibrationCase`, and the readonly `CALIBRATION_CASES` array containing 17 cases across the `seeded`, `known-clean`, `greptile-replay`, and `security` suites. `SecurityCasePayload` is a discriminated union with `sca`, `opengrep`, and `ai-ceiling` variants.

`src/ship/calibration/harness.ts` exports `CaseResult`, `evaluateCase`, `runCalibration`, and `summariseCalibration`. `runCalibration` optionally filters by suite and maps `evaluateCase` over cases in declaration order, defaulting to `CALIBRATION_CASES`. `summariseCalibration` emits one `PASS`/`FAIL` line per result plus a final count line.

`src/ship/calibration/certificate.ts` exports `CERTIFICATE_SCHEMA` (`"ultrathink.calibration-certificate.v1"`), the certificate-related types, `buildCalibrationCertificate`, `canonicalCalibrationCertificate`, and `calibrationCertificateHash`. Within the shown code, `buildCalibrationCertificate` consumes `CaseResult[]` and `CalibrationRecord[]`; `canonicalCalibrationCertificate` and `calibrationCertificateHash` consume a built `CalibrationCertificate`.

## Contracts

In `src/ship/calibration/harness.ts`, `evaluateCase` dispatches on suite: `greptile-replay` cases never run the scoring pipeline and instead validate the `recorded` field, failing if it is absent, if `outstanding > 0` with `incumbentScore` null or `>= 5`, or if `outstanding === 0` with `incumbentScore !== 5`. `security` cases go through `scoreFromSecurityCase`; other cases with `modelReply` go through `scoreFromReply`, and the rest through `scoreFromExpected`.

`scoreFromSecurityCase` returns `{error}` when the payload is missing, when `parseAiReply` fails, when an unrecognised payload kind reaches the final branch, or when any thrown exception is caught. For `sca` it parses both audits, builds findings via `scaFindingsFromAudits`, reconciles them, then applies waivers; for `opengrep` it filters tool output through diff added lines; for `ai-ceiling` it runs parsed AI findings through `enforceAiCeiling` alongside deterministic raw findings. Security cases are scored with `ALL_STAGES_RAN`; reply and expected-finding cases use `STAGES_RAN`. Both constants currently list the same four stages as `ran`.

Success in `evaluateCase` requires both `findingsMatch` and exact numeric equality with `expectedDriverScore`. `findingsMatch` compares only the sorted multiset of `severity/kind/path` strings and total count; body, line, and provenance are ignored.

In `src/ship/calibration/certificate.ts`, `buildCalibrationCertificate` covers the fixed roster `seeded`, `known-clean`, `greptile-replay`, `security` in that order. A suite is `ok` only when at least one case ran and none failed; failures within a suite are sorted by case id. `certified` is true exactly when no suite produced reasons; ledger eligibility is computed separately via `isGateEligible` and reported as the `ledger-gate` stage without affecting `certified`. `replayCoverage.liveReReviews` is hard-coded to `0`, and ledger metrics are rounded to six decimals. `canonicalCalibrationCertificate` recursively sorts object keys while preserving array order; `calibrationCertificateHash` is the SHA-256 hex digest of those canonical UTF-8 bytes.

## Connections

`src/ship/calibration/cases.ts` imports only the `FindingKind` and `FindingSeverity` types from `src/ship/findings.ts`. `src/ship/calibration/harness.ts` depends on `src/ship/ai-security.ts` (`enforceAiCeiling`, `parseAiReply`), `src/ship/claude-review.ts` (`parseReview`), `src/ship/findings.ts` (`computeDriverScore`, `createLedger`, `reconcileRound` and types), `src/ship/opengrep.ts` (`opengrepFindingsFromOutput`), `src/ship/sca.ts` (`applyScaWaivers`, `parseAcceptedRisk`, `parseBunAudit`, `scaFindingsFromAudits`), and `src/ship/security.ts` (`parseDiffAddedLines`). `src/ship/calibration/certificate.ts` depends on `node:crypto` (`createHash`) and on `src/review/calibration.ts` (`CALIBRATION_FLOORS`, `eligibility`, `isGateEligible`, `CalibrationRecord`).

## Review notes

Check that any new `CalibrationSuite` value is added to `CERTIFICATE_SUITES` in `src/ship/calibration/certificate.ts`, otherwise its results count in certificate totals but produce no suite entry and cannot block `certified`. Check that any new `SecurityCasePayload` kind is handled in `scoreFromSecurityCase`; an unhandled kind returns an error result rather than a score. When editing cases in `src/ship/calibration/cases.ts`, verify `expectedFindings` as the exact `severity/kind/path` multiset and `expectedDriverScore` as exact equality, since near misses fail. Note that `STAGES_RAN` and `ALL_STAGES_RAN` in `src/ship/calibration/harness.ts` are separate constants with currently identical contents, so changing one changes only its scoring path. When changing certificate fields, check the effect on canonical byte output and the hash, and note that `CERTIFICATE_SCHEMA` is a plain literal that the code does not update automatically.

<!-- openwiki:generated -->

## Used by

- `scripts/run-calibration.ts`
- `src/ship/ci-suites.ts`
- `src/ship/enforcement.ts`

## Files

- `src/ship/calibration/cases.ts`
- `src/ship/calibration/certificate.ts`
- `src/ship/calibration/harness.ts`
