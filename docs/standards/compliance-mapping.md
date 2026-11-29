# Standards Compliance Mapping

Graph `ut-26dda18058` · Wave 4 (Enforce). How the three Wave-3 standards
documents map to policy controls, automated checks, and the audit trail —
plus the human-in-the-loop / merge policy that governs exceptions.

## 1. Control → standard section → automated check → audit-trail record

| Control (`policy/controls.json`) | Standard sections | Automated check | Audit-trail record |
|---|---|---|---|
| `STD-WORKFLOWS` — Developer workflow standards | `docs/standards/workflows.md` §§1–7 (small PRs; green CI; Greptile 5/5 + skip justification; new-module checklist; domain-test mapping; cheapest check after last edit; merge discipline) | `bun scripts/check-standards.ts` (presence + numbered sections); CI gates per §2 (unit tests, `tsc --noEmit`, lint) | `.planning/records/standards-checks.md` entry per run / override |
| `STD-ARCH` — Structural standards | `docs/standards/architecture-patterns.md` §§1–5 (module boundaries; README for new dirs; split triggers; bun-only; boring design) | `bun scripts/check-standards.ts` (presence + numbered sections); reviewer rejects dir-creating PRs without README (§2) | `.planning/records/standards-checks.md` entry per run / override |
| `STD-TEST` — Test-quality metrics | `docs/standards/test-quality-metrics.md` §§1–5 (pass/flake/coverage/time-to-green bars; CI + records tracking; tier thresholds; test tiers; gate quick reference) | `bun scripts/check-standards.ts` (presence + numbered sections); coverage ratchet against `coverage-floor.json`, flake quarantine (§§1–2) | `.planning/records/standards-checks.md` entry per run / override; `test-incidents.md`, `flake-tracker.md` per that standard's §2.2 |

`check-standards.ts` verifies **presence and shape** (file exists, every
required `## N.` section present with its keyword). It does not judge content
quality — that stays a reviewer duty under the HITL policy below.

## 2. HITL / merge policy

1. **Greptile 5/5 on the exact merge head** is required (`workflows.md` §3).
   Re-trigger after every substantive push; a stale 5/5 against an older head
   does not count.
2. **Greptile-skip justification rule.** A skip or dismissal merges only with
   a written justification in the PR stating all three: which rule, why it
   does not apply, and what compensating check covers it. "Noisy bot" is not
   a justification.
3. **Owner override.** When a standard cannot be met (genuinely unrunnable
   check, emergency hotfix), the owning lane records an override in
   `.planning/records/standards-checks.md` (format §3) **before** merge:
   what was skipped, why, compensating coverage, owner id. An override
   without a record blocks merge; reviewers reject it like a red check.
4. **No silent bypasses.** Branch protection is never bypassed to dodge a
   check — fix the code or fix the check, never the protection
   (`workflows.md` §2).

## 3. Audit trail (append-only, no DB)

Records live under `.planning/records/` as plain Markdown — the same
convention as `test-quality-metrics.md` §2.2 (`coverage-floor.json`,
`test-incidents.md`, `flake-tracker.md`). There is no database to invent;
history is the file's git log.

- `standards-checks.md` — append-only log. One entry per failed run and per
  override; passing runs may log one line per day per lane (not per run, to
  keep the file readable). Never rewrite or delete past entries; corrections
  are new entries referencing the old one.
- Entry format:

```md
## 2026-11-28T12:00:00Z — FAIL — PR #<n> / commit <sha>
- check: check-standards FAIL: docs/standards/workflows.md:46: missing required section "## 3." containing "greptile"
- owner: <lane / handle>
- override: none — fix forwarded to author
```

```md
## 2026-11-28T12:30:00Z — OVERRIDE — PR #<n> / commit <sha>
- skipped: Greptile re-review on docs-only push (rule: <rule-id>)
- justification: <which rule, why N/A, compensating check>
- owner: <handle> — recorded before merge per §2.3
```

## 4. Running the check / CI wire-up

```sh
bun scripts/check-standards.ts [--root <dir>]   # exit 0 pass; 1 violation; 2 usage error
bun test scripts/check-standards.test.ts        # predicate unit tests
```

`policy/check.sh` is **not** modified by this change: its step sequence is
pinned by `policy/check.test.ts`, so the wire-up is documented here instead
of appended. To gate releases on standards presence, add one step to the
release path (after the policy pass, so a standards failure reads as a
standards failure, not a policy failure):

```sh
bun "$REPO_DIR/scripts/check-standards.ts" || die "standards presence check failed"
```

where `$REPO_DIR` is the tree under inspection (same value `check.sh` computes
as `REPO_DIR` / passes as `--root`).
