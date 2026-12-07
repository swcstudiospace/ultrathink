# NFR bindings — Muse binary install step rollout (Tb0f4-arch)

Correlation: `b0f4f43b-9067-4d74-b0ba-548931537b22`. Source:
`docs/requirements/muse-review-rollout.md` §4 (NFR-P1, NFR-S1, NFR-S2,
NFR-C1; a11y/i18n recorded not-applicable). Contract:
`contracts/muse-review-rollout.openapi.json` v1.0.0. Blueprint:
`docs/architecture/blueprint-Tb0f4-arch.md`.

| NFR | Kind | Numeric limit | Contract clause / component budget | Verifier |
|---|---|---|---|---|
| NFR-P1 | perf | `Install Muse binary` step ≤ 120 s at p95 over the first 20 runs per repository; job timeout 20 min unchanged; review call timeout 600000 ms | clause `muse-review-rollout#/info/x-install-p95-s` (=120) + `x-job-timeout-min` (=20); component budget on `binary-installer` | A13 (CI step timings), A08 |
| NFR-S1 | security | 0 execution paths that skip sha256 verification; binary executed only after hash match | clause `…/x-sha-verification-required` (=true); `binary-installer` gate + fitness F5 (step-body hash parity) | A10; AC-5/AC-6 fixtures by A08 |
| NFR-S2 | security | token value 0 occurrences in run logs; token read from step env only (2 steps: token gate, review) | clause `…/x-token-log-occurrences` (=0); `caller-workflow` env discipline + reviewer `shortError` redaction | A10 (static read 5/5 + AC-3 log inspection) |
| NFR-C1 | compliance | 100% of `uses:` 40-hex SHA-pinned, 0 unpinned, in 5/5 files; `MUSE_VERSION` equal in 5/5; `REVIEWER_REF` 40-hex, equal in 4/4 targets | clause `…/x-uses-sha-pinned-pct` (=100); fitness F2/F4 | A18; AC-4/AC-12 by A08 |

No NFR is unallocated. a11y and i18n carry no binding by A02 decision
(0 user-interface surfaces, 0 locale-dependent strings added).
No live measurements were supplied, so no budget check was run against
observed values — absence is not a pass. `arch_nfr_allocation` /
`arch_nfr_budget` registry calls were skipped:tool-missing in this session
(approval unavailable; see blueprint §9); allocation above is hand-checked
against the 4 NFRs and is UNVERIFIED until the tools run.
