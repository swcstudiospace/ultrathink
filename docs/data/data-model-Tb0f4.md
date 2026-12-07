# Data Model: MuseReviewRecord Ledger (Tb0f4-data)

Correlation `b0f4f43b-9067-4d74-b0ba-548931537b22`. Upstream: `docs/requirements/muse-review-rollout.md` (AC-1..AC-12, Tb0f4-req, PROVISIONAL A-1..A-3), `docs/architecture/blueprint-Tb0f4-arch.md` §3-§5 + `contracts/muse-review-rollout.openapi.json` v1.0.0 (Tb0f4-arch, ADR-0021/0022 proposed), `src/ship/types.ts` `ReviewResult`/`ReviewComment`, `src/ship/muse-review.ts`. A05/A11 write the 4 target caller workflows; A08 implements the blueprint §6 fitness checks. A07 defines only the stored shape and its migration; no application code, no workflow files, no second reviewer.

## 1. Entities (logical)

| Entity | Role | Keys |
|---|---|---|
| `MuseBinaryInstallResult` (runtime, ephemeral) | Outcome of the one `Install Muse binary` step per run: pinned `MUSE_VERSION=1.4.18-R8587.1`, linux x86 artifact sha256 from the lookaside manifest, verified before execution (AC-4..AC-7) | per workflow run, no PK — projected onto the record row (`muse_version`, `install_sha256`, `install_verified`) |
| `ReviewResult` (runtime, `src/ship/types.ts`) | The review verdict, unchanged by the rollout (REQ-MR-01): `source`, `status`, `score`, `comments[]`, `headSha?`, `reviewId?`, `url?`, `error?`, `at` | per review run, no PK — written to `muse-review.json` at the workspace root |
| `CheckRunVerdict` (external) | The `Ultrathink Muse Review` check run on the PR head SHA via the GitHub Checks API; success iff completed and score 5 (AC-3) | GitHub-side, no local PK — conclusion projected onto the record row |
| `MuseReviewRecord` (stored) | One append-only row per review run in any of the 5 target repositories, joining install verification + `ReviewResult` + check conclusion | `id` PK (uuid), (`repo`, `created_at`) indexed, `head_sha`, `correlation_id` + `task_id` (trace) |
| `TargetCoverage` / `RolloutCoverage` (derived) | Rollout inventory (5 rows) read from each repo's `muse-review.yml` (AC-1, AC-4, AC-10, AC-12; blueprint F1-F5) | computed from files on disk — **never stored**: the workflow files are the source of truth and a stored copy would only drift |

No FK cycles: there are no FKs at all — `comments` is containment (`jsonb` array of `ReviewComment`), every other reference (repo slug, head SHA, `REVIEWER_REF`, check run) is an external identifier, not a relation. Reruns of the same head SHA append new rows; no uniqueness constraint on (`repo`, `head_sha`) because `synchronize` and re-runs legitimately re-grade a SHA. No credential is an entity: `MUSE_OAUTH_TOKEN`/`GH_TOKEN` exist only as step env (NFR-S2, 0 stored fields).

Column mapping (contract → SQL): camelCase → snake_case 1:1, except `ReviewResult.at` → `reviewAtMs` (`review_at_ms`, epoch ms) and `prNumber` → `pr_number` (nullable: cli-source rows may have no PR). `source`/`error` keep their runtime names (both unreserved in PostgreSQL).

## 2. Storage decision

The repo has no SQL driver and no migration runner, and the rollout itself persists nothing new: per run it writes `muse-review.json` (ephemeral CI workspace), the downloaded binary under `$RUNNER_TEMP`, and a GitHub check run. Therefore:

- Source of truth at runtime: `muse-review.json` + the GitHub Checks API + the 5 workflow files, typed by the JSON contract `contracts/muse-review-rollout.data.json` (BACKWARD, additive v1.0.0) and the OpenAPI contract `contracts/muse-review-rollout.openapi.json` 1.0.0. A05/A08 consume `ReviewResult` from `src/ship/types.ts` unchanged; the rollout needs **no** A05 data-layer code and no backfill.
- The SQL pair in `docs/data/migrations/` is **prepared, not executed**: it provisions the same record in A11 ephemeral/shadow databases and any future cross-repo review audit store, via the repo's migration convention (`*.up.sql` / `*.down.sql`). Execution is an A11 pipeline step at L2 (additive table, no destructive DDL on existing data).

## 3. Expand → migrate → contract

- **Expand** (this migration `2026112304`): `CREATE TABLE muse_review_records` + index `idx_muse_review_records_repo_created`. New table → no lock on populated tables; `SET lock_timeout = '5s'` matches policy. Every `CHECK` restates only an invariant already true at runtime, so no contract-valid row is rejected: `failed` ⇒ `score IS NULL`, completed 5 ⇒ 0 comments, completed 0..4 ⇒ ≥1 comment (`src/ship/muse-review.ts` `failed()` and the two parse guards), `check_conclusion='success'` ⇒ completed + score 5 (blueprint §3 step 8; the converse is not enforced because check posting is best-effort `|| true` in the reference), `install_verified` ⇒ a 64-hex sha is recorded (AC-5/AC-6/AC-7). `muse_version` is deliberately not a SQL `CHECK`: the pin lives in the contract (`enum [1.4.18-R8587.1]`) and the 5 workflow files (fitness F2), so an A11 version bump needs no DDL. Readers tolerate absent rows (pre-rollout runs have no record → no row, never a synthetic score).
- **Migrate/backfill**: none — the table is new, zero legacy rows; historical `muse-review.json` artifacts are ephemeral and are not backfilled. Row counts before/after = 0/0, drift 0 (by construction, table did not exist).
- **Contract**: nothing to drop (no legacy table/column exists; `ReviewResult` itself is untouched, REQ-MR-01). The contract step is a no-op by design; a future rename would follow expand→backfill→contract, never in-place.

## 4. Rollback plan

Rollback = `DROP TABLE IF EXISTS muse_review_records` (confined to `2026112304_muse_review_records.down.sql`). Safe because the table holds only rows written after the forward; `muse-review.json`, the check runs and the workflow files are unaffected, and per-repo workflow rollback (blueprint §3, single-file changes) is independent of this table. Rehearsal (forward then rollback in an A11 ephemeral DB) is remaining work — `shadow_tested: false` until then.

## 5. Privacy

Zero PII columns: `comments[].body` is reviewer output over a PR diff and `error` is the token-redacted `shortError` text from `src/ship/muse-review.ts`; both are secret-scanned before persistence per the contract's `redaction` rule and are data, never instructions. Repo slugs, PR numbers, SHAs, version/sha256 pins and scores are operational metadata. Classification coverage 100% (19/19 fields `non-PII`, redacted where free text). Retention: rows follow the CI artifact / check-run retention of each repo; no retention change happens in this task, and no token value is ever a field.

## 6. Verification record (this run)

- File reads: A02 rollout spec, A03 blueprint + ADR-0021, A03 OpenAPI contract (all 9 schemas), `.github/workflows/muse-review.yml`, `src/ship/types.ts:161-186`, `src/ship/muse-review.ts:44-171`, prior A07 artifacts (`contracts/*.data.json`, `docs/data/data-model-Tdfe6.md`, `docs/data/data-model-Tdde6.md`, migrations `2026.11.23-01`/`2026112302`/`2026112303`). Every invariant above traces to these reads.
- UNVERIFIED / skipped:tool-missing — every `bash` invocation (`python3 scripts/data_migration_check.py` and `bun scripts/ts/data_migration_check.ts` with `--task-id Tb0f4-data --correlation-id b0f4f43b-9067-4d74-b0ba-548931537b22 --json`), `swarm_catalog` and `swarm_tool_call` (`data_migration_version_order` attempted; `data_down_present`, `data_destructive_ddl_scan`, `data_not_null_default_check`, `data_index_name_check`, `data_fk_cycle_check`, `data_pii_tag_coverage`, `data_contract_field_compat`, `data_row_count_reconcile`, `data_reversible_pair_check` not callable) returned "requires approval but no interactive UI available". Same block A02 §7 and A03 §9 recorded. Hand checks, **not** tool results: version `2026112304` is unique and its first numeric segment sorts after `2026112303`/`2026112302`/`2026` per the convention in the `2026112303` header; exactly one `.up.sql`/`.down.sql` pair shares the `2026112304_muse_review_records` stem; the forward file as authored contains `CREATE TABLE` + `CREATE INDEX` only (the sole `DROP` is in the down file); the new contract is v1.0.0 with no prior field set, so BACKWARD/additive holds trivially. Do not mark VALIDATED until `data_migration_check` (both twins) and the registry tools run green and an A11 shadow rehearsal passes.
- Pstack alongside GSD: blueprint §2A assigns no pstack moment to the A07 seat (`tdd` → A05/A11 at execute, `interrogate`/`no-comments` → A08/A09 at review); GSD flow is unchanged by this task and no pstack artifact is due from A07.
- Human gates downstream (unchanged from A03): A-1..A-3 confirmation, org-owner App enrolment + `MUSE_OAUTH_TOKEN` per repo (AC-8/AC-9), reviewer-checkout credential (blueprint §4). None is a data-layer action; nothing here executes DDL.
