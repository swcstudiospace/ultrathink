# TRACKING — Muse Code Review gate program

Recovered 2026-12-07 (Wave 0.4) via the tracking gateway. The prior sessions'
issues are continued, not replaced; new issues were created only for the
deliverables no existing issue covers.

## Pre-existing tracking (continued)

| Scope | Linear | Status at takeover | Notion |
| --- | --- | --- | --- |
| Muse review module (Wave 1 core) | **SPE-44811** + subs SPE-44812 (spec+ADR), SPE-44813 (engine OAuth + model knob), SPE-44814 (score gate check-run + parser), SPE-44815 (fix loop cap-10), SPE-44816 (app manifest + webhook + runbook), SPE-44817 (workflow) | all Done | [module page](https://app.notion.com/p/42ebc1a0c7ae81a981c3cba397ed3322) |
| Review loop + Fix with Muse design | SPE-45661 (graph ut-bcaa44694a) | Done; open step **SPE-45684** (promote Muse review to the required primary signal across the 5 repos) | — |
| Rollout planning (Tb0f4) | graph ut-664871c374 nodes: SPE-45980 [n1] locate, SPE-45981 [n2] decompose, SPE-45982 [n3] install options, SPE-45985 [n5] ambiguities, SPE-45986 [n7] waved plan (+ step children SPE-45987..SPE-46083); Tb0f4-ux graph nodes SPE-45819.. | Backlog (discovery/planning steps; execution tracked under SPE-46091) | — |
| Router design exploration | graph nodes SPE-45717 [n4] connection-ledger routing options (incl. "Anda port vs thin adapter" steps SPE-45741..45746), SPE-45719 [n6] fail-closed/degradation (SPE-45759: degrade router-unavailable to Ember default) | Backlog; design superseded by Ove's approved Pro/Default/Budget design (2026-12-07) — execution tracked under SPE-46089/46090 | — |
| Phase-8 secret-scan gate (already on branch) | SPE-40991 | Done (commit ec628d81) | — |

## Continuation tracking (created 2026-12-07 by this session)

Parent: **[SPE-46084](https://linear.app/swcstudio/issue/SPE-46084)** —
"[muse-review] Continuation — CI loop wiring, Fix with Muse, decoupled auth,
model router, 5-repo rollout" (In Progress).
Notion mirror: https://app.notion.com/p/42fbc1a0c7ae8147a73af2137152ed2b

| Wave | Linear | Status |
| --- | --- | --- |
| W0 Stabilise + tracking recovery | SPE-46085 | done (incl. W0.5 realm registration, Ove's ruling 2026-12-07) |
| W1a CI fix-loop wiring (review→fix→re-review→5/5 auto-merge) | SPE-46086 | done |
| W1b Fix with Muse surface | SPE-46087 | done |
| W1c Decoupled auth (App installation tokens + per-user Muse OAuth store) | SPE-46088 | done |
| W2a Model router core (Pro/Default/Budget, confidence-keyed) | SPE-46089 | done |
| W2b Backup provider (second Code-pool credential; Power-pool premise corrected 2026-12-08, see RUNLOG) | SPE-46090 | done (property corrected) |
| W3 Rollout ×4 repos + Ultrathink proof | SPE-46091 | done (OmpOS #71 open: gate dissent + workflow-push platform limit, see RUNLOG) |

No project/milestone is set on the pre-existing issues (verified on SPE-44811,
SPE-45717, SPE-45719: project None, milestone None); the continuation issues
follow the same shape (team SPE, no project) rather than inventing one.
