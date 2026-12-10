# Roadmap: Ultrathink

## Milestones

- Completed **v1.0 Ultrathink on Hermes** — Phases 1–3 (2026-09-25) — [archive](milestones/v1.0-ROADMAP.md).
- Completed **v1.1 Ultrathink for everyone** — Phases 4–6 (2026-09-26) — [archive](milestones/v1.1-ROADMAP.md).
- Completed **v1.2 Greptile-aware planning and merging** — Phases 7–8 (2026-09-26) — [archive](milestones/v1.2-ROADMAP.md).
- Completed **v1.3 Teachable Moments** — Phases 9–14 (2026-10-03) — [archive](milestones/v1.3-ROADMAP.md).
- Completed **v1.4 Session-native reasoning and cross-agent discovery** — Phase 15 (2026-10-08) — [archive](milestones/v1.4-ROADMAP.md).
- Completed **v1.5 Hardening and operability** — Phases 16–22 (2026-10-09) — [archive](milestones/v1.5-ROADMAP.md).
- Completed **v1.6 Cursor pstack bridge** — Phases 23–25 (2026-10-10) — [archive](milestones/v1.6-ROADMAP.md).
- Completed **v1.7 Native Omp GenUI** — Phase 26, 4/4 plans, 10/10 requirements (2026-10-10) — [roadmap](milestones/v1.7-ROADMAP.md), [requirements](milestones/v1.7-REQUIREMENTS.md), [audit](milestones/v1.7-MILESTONE-AUDIT.md).
- Completed locally **v1.8 Unbounded Omp Planning** — Phase 27 (2026-10-10) — [roadmap](milestones/v1.8-ROADMAP.md).
- Completed **v1.9 Measured token savings** — Phases 28–34 (2026-10-17) — [roadmap](milestones/v1.9-ROADMAP.md), [requirements](milestones/v1.9-REQUIREMENTS.md), [audit](milestones/v1.9-MILESTONE-AUDIT.md). Audit: tech_debt. Phase artifacts backfilled 2026-10-17.
- Completed **v1.14 Connector commands and Graph x Chain views** — Phases 63–66, 15 requirements — [roadmap](milestones/v1.14-ROADMAP.md), [requirements](milestones/v1.14-REQUIREMENTS.md), [audit](milestones/v1.14-MILESTONE-AUDIT.md). (v1.10–v1.13 shipped as the vendored token-opt plugin and are not GSD phases; see the Next Milestone note below.)
- Open **v1.15 Enterprise hardening and feature enhancements** — Phases 67–76 (open by owner decision on 2026-11-03; kept open on 2026-10-21; human verification pending for phases 68 to 76, see STATE.md Deferred Verification; the 2026-10-22 closed-and-archived record is superseded) — [roadmap](milestones/v1.15-ROADMAP.md), [requirements](milestones/v1.15-REQUIREMENTS.md), [audit](milestones/v1.15-MILESTONE-AUDIT.md).
- Completed **v1.16 Code quality sweep** — Phases 77–81, tech debt accepted, 2026-10-26 — [roadmap](milestones/v1.16-ROADMAP.md), [requirements](milestones/v1.16-REQUIREMENTS.md), [audit](milestones/v1.16-MILESTONE-AUDIT.md).
- Completed **v1.17 Code quality: verified defects and residuals** — Phases 82–84, 10 requirements, 3 milestone gates, tech debt accepted, 2026-10-26 — [roadmap](milestones/v1.17-ROADMAP.md), [requirements](milestones/v1.17-REQUIREMENTS.md), [audit](milestones/v1.17-MILESTONE-AUDIT.md). Gate evidence: audit addendum 2026-10-27.
- Completed **v1.18 Coding-plan inference** — Phases 85–88, 11 requirements, 3 milestone gates, tech debt accepted, 2026-10-28 — [roadmap](milestones/v1.18-ROADMAP.md), [requirements](milestones/v1.18-REQUIREMENTS.md), [audit](milestones/v1.18-MILESTONE-AUDIT.md). Shipped as PR #65 (`d752bc5`, Greptile 5/5 in round 3, main CI 8 of 8).
- Completed **v1.19 Memory lane and Jev-only OpenRouter** — shipped as PR #66 to #68 (2026-10-28), no GSD phases and no archive (out of that plan's scope) — record in [v1.19-findings.md](v1.19-findings.md).
- Completed **v1.20 USSR Stack interconnect and deployable MCP** — Phases 89–95, 33 requirements, 7 phases, 24 plans, tech debt accepted, 2026-10-28 — [roadmap](milestones/v1.20-ROADMAP.md), [requirements](milestones/v1.20-REQUIREMENTS.md), [audit](milestones/v1.20-MILESTONE-AUDIT.md). Shipped as PR #69 (`20dd8a2`, CI 11 of 11 on head `3ecc125`).
- Completed **v1.21 Pipeline resilience under load** — Phases 96–100, 46 requirements, 5 phases, 17 plans, tech debt accepted, 2026-10-29 — [roadmap](milestones/v1.21-ROADMAP.md), [requirements](milestones/v1.21-REQUIREMENTS.md), [audit](milestones/v1.21-MILESTONE-AUDIT.md). Shipped as PR #70 (`29142a1`, Greptile 5/5 in round 7, CI 11 of 11) and the test-only follow-up PR #71 (`d3cc069`, main CI green).
- Completed **v1.22 CIMD and MCP stateless revision** — Phases 101–108, 30 requirements, tech debt accepted, 2026-11-12 — [roadmap](milestones/v1.22-ROADMAP.md), [requirements](milestones/v1.22-REQUIREMENTS.md), [audit](milestones/v1.22-MILESTONE-AUDIT.md). CIMD withdrawn by owner 2026-11-10; phase 107 is locally verified and not deployed; phase 108 and MCP-12/13 closed as accepted tech debt, no hosted evidence.
- **Tab6a complete for v1.23** (graphId association, Omp gate, GSD 18 adapters) — direct GoT execution (n2/n4/n6 waves, gsd-n6-18-plugin-connection example); no GSD phases. Recorded in .planning/milestones/v1.23-plugin-portability.md (updated), STATE.md Graph Association + Tab6a GoT close, docs/gsd-review.md. Plugin portability ACs remain partial (AC3/AC5).
- Completed **v1.24 Phase lifecycle design and remaining-work decomposition** — Phases 109–114 (109–113 passed, 114 withdrawn 2026-11-21), 8 requirements, audit tech_debt, 2026-11-22 — [roadmap](milestones/v1.24-ROADMAP.md), [requirements](milestones/v1.24-REQUIREMENTS.md), [audit](milestones/v1.24-MILESTONE-AUDIT.md).
- Completed **v1.25 P0 drift repair and plan-density recovery** — Phases 115–118 (115 ADR-0006 dense defaults `MIN_NODES=6`; 116 plan-check bloat non-blank 480→limit 520; 117 second-uplift degraded-fallback reliability; 118 depth-based completeness contract) — 5 requirements (DRIFT-01..DRIFT-05) — executed and verified 2026-11-27 — queue `ut-48903afc72-program-queue.json` (PQ01–PQ20, all `queued`; phases 117–118 honest-deferral: contract + ledger, no live writes) — audit tech_debt 2026-11-28 ([audit](milestones/v1.25-MILESTONE-AUDIT.md)); closed 2026-11-28, v1.15 stays open.
- Completed **v1.26 USSR stack orchestration upgrades** - GSD phases 119-127 (program phases 8,1,2,3,4,5,6,7,9, merged PRs #281-289, 2026-11-29/30) - audit tech_debt, no v1.26 blockers ([audit](milestones/v1.26-MILESTONE-AUDIT.md)); closed 2026-11-30, v1.15 stays open - [roadmap](milestones/v1.26-ROADMAP.md), [requirements](milestones/v1.26-REQUIREMENTS.md).
- Completed **v1.27 Close the gaps, ship the console** - Phases 128-130 (POL-01/02 Policy freshness + nightly green; V115-01/02 v1.15 verification prep + rollback drill, handoff at external-evidence gate; CAN-01/02/03 canary console staged verify/promote/rollback, no auto-promote) - PRs #293-295, audit tech_debt (7/7 requirements; v1.15 external evidence remains owner-pending), 2026-12-01 - [audit](milestones/v1.27-MILESTONE-AUDIT.md). Phase numbering continues at 128.
- Completed **v1.28 OpenCode plugin packaging** - Phases 131-133 (PKG-01..08: plugin scaffold with native tools and skill, MCP setup story remote plus local, allowlist zip plus install verification gate) - PRs #296, #297, #301, audit tech_debt (8/8 requirements; stub-based install verification, no live OpenCode session proof), 2026-12-01 - [audit](milestones/v1.28-MILESTONE-AUDIT.md). PKG-09 (npm publish) approved as @swcstudio/ultrathink@1.0.0, in progress; PKG-10/11 deferred to v2.
- Completed **v1.29 FSM graph-engineering hardening** - 8 improvements (budget HTIL enforcement, correlation minting, evidence-presence gates, reconciler live views and filing, worktree heartbeat wiring, stable refusal codes, store validator hardening, mutation survivors and floor ratchet) - PRs #311-316, audit tech_debt (8/8; workflow suite 400/400, coverage floors OK), 2026-12-02 - [audit](milestones/v1.29-MILESTONE-AUDIT.md). PKG-09 npm publish remains blocked on host npm login.
- In progress **v1.30 Session-model review and uplift** - Phase 168 (no default review/uplift model: the session answers; explicit OpenRouter option `meta/muse-ember-1.1:free` via `openrouter:` selection; Muse Spark 1.3 Contributor remains only the legacy inference-route/tier source; Omp native path proven provider-agnostic for the new Qwen provider — live `qwen-subscription/qwen4-max` selected as-is) - implemented and APPLIED on host 2026-12-10 via `node .planning/evidence/phase168-run3-apply.js` (3 applied, 1 already done, 0 failed): live config unpinned (engine auto, muse.model blank; backup config.json.bak-20261210-pre-unpin), config.test/actions-fix/.env.example patches landed and cmp-verified; node real-module harness 19/19 green post-apply; shipped as PR #495 (squash `2664833e`) but tsc gate was RED at merge (5 fetch-type errors; CI had not registered); fetch-types fix shipped as PR #497 (tsc green); biome gate then RED (5 format + import-type + template findings) — all 7 fixed in working tree with biome exact output, cmp-verified, real test 12/12 + harness 19/19 under node; biome-fix PR + all-green merge pending host; PR #496 closed; Linear/Notion sync pending; see [v1.30-phase168-summary.md](v1.30-phase168-summary.md), [v1.30-phase168-run3.md](v1.30-phase168-run3.md), [v1.30-phase168-run4.md](v1.30-phase168-run4.md), [v1.30-phase168-run5.md](v1.30-phase168-run5.md), [v1.30-phase168-run6.md](v1.30-phase168-run6.md). v1.15 stays open.
# 4 Tab6a todo items (n2 Omp gate, n6 GSD 18 adapters+graph assoc) MARKED DONE 2026-11-17 (verification: targeted phase-loop/inventory/omp green 10/30/9p; GSD18 confirmed 18, graph threaded).
Verification correction (2026-11-17): the "complete" and "MARKED DONE" claims above are superseded. Tab6a is implemented in the working tree, uncommitted and unshipped, with the review findings fixed and the Omp host suites at 235 of 235. See STATE.md (Tab6a close) for the open decisions.
## Completed Milestone: v1.22 CIMD and MCP stateless revision

Phases 101–108 (107 verified; 108 closed as accepted tech debt), 30 requirements (CIMD withdrawn; MCP-01–11 satisfied; MCP-12/13 accepted as tech debt), 2026-11-12 — [roadmap](milestones/v1.22-ROADMAP.md), [requirements](milestones/v1.22-REQUIREMENTS.md), [audit](milestones/v1.22-MILESTONE-AUDIT.md).

## Tab6a / v1.23 reconciliation note (2026-11-17; no new phases)

**Tab6a complete** (graphId association, Omp gate, GSD 18 adapters) for v1.23 plugin portability. Direct GoT execution (n2/n4/n6 waves, gsd-n6-18-plugin-connection example); no GSD phases. Recorded in .planning/milestones/v1.23-plugin-portability.md (status + Graph Association updated), STATE.md (Graph Association + Tab6a GoT close updated), docs/gsd-review.md. v1.23 plugin AC3/AC5 remain partial; Tab6a marked complete.

## Next Milestone
**v1.13 vendored.** Plugin source is `plugins/omp-token-opt`, commit `40f34b9`, finished in `1392f75`, with fixes in `5f2281b` and `bbef5f6`, linked as `omp-token-opt`.

- v1.10 phases 35–41: missing-graph fast-fail, RTK delta, empty-result collapse, payload size, ledger lock, compact command, TTFT. Bar commit `945f23a`.
- v1.11 phases 42–48: session-scoped dedupe, idle gap, cost cents, graph ready text, source skim, warm-cost note, session-id gate. Bar commit `785797e`.
- v1.12 phases 49–55: cache reads are not savings; bill totals; prefix and tool drift; graphReady flag. Bar commit `abda201`.
- v1.13 phases 56–62: prefix hashes reset on session start, a late usage event is billed once, and `read_span` serves a bounded skim archive. Included in `40f34b9`.
## Backlog after v1.13

- Do not auto-run `graphify extract`.
- Do not inject `cache_control` until a captured Anthropic payload proves the field.
- Do not spend tokens on keep-warm.
- Do not bidirectional-sync generated notes into the human vault.
- One-way `graph.html` publish stays a human browse path, not a prompt input.

## Backlog

- **HERMES-02:** Live proof after a Hermes inference route is funded.
- **JEV-03:** Superseded by PR #77 (the Vercel rail is removed; Decisions run on OpenRouter only). Green live Jev leg needs paid OpenRouter credits: HTTP 402 observed on 2026-10-30.
- **CONNECTOR-LIVE:** First real Grok Chat and Claude Desktop connection (USER_ACTION_1, VALIDATION_1 in `ultrathink-mcp/BLOCKER_LEDGER.md`); needs the operator's accounts and is not claimed by v1.14.
- **MCP-2026-07-28:** Serve the stateless revision (`server/discover`, `Mcp-Method`/`Mcp-Name` headers, `resultType`, `ttlMs`/`cacheScope`) if a hosted client stops falling back; delta and prototype in `milestones/v1.14-phases/63-client-protocol-compatibility/evidence/R1-mcp-2026-07-28-findings.md`. Scheduled as v1.22 phases 106 to 108; 107 and 108 are gated on the trigger.
- **CIMD:** Client ID Metadata Document support to relieve the 10 registrations per hour per IP limit when a hosted client registers on every connect. Scheduled as v1.22 phases 101 to 105. Withdrawn by owner 2026-11-10; phases 104 and 105 are withdrawn.
