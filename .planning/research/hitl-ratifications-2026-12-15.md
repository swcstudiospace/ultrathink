# HITL Round 2 - Owner Ratifications (2026-12-15)

**Record of the second human-in-the-loop ratification round for milestone v1.42.**
Scope: tool confirmation, Greptile-parity gaps, deployment posture, branch protection, Phase 195 hosted Swarm/Core go/no-go, and promptfoo PoC conditions. Source of truth for follow-through: `.planning/milestones/v1.42-REQUIREMENTS.md`, `.planning/phases/195-hosted-swarm-spike/EVALUATION.md`, `.planning/STATE.md`, `.planning/ROADMAP.md`.

## H1 - Integration tools: CONFIRMED (five)

The owner confirmed exactly five integration tools for the programme:

| # | Tool | Status | Next step |
|---|------|--------|-----------|
| 1 | Greptile MCP | CONFIRMED | per-tool contract table to be drafted next |
| 2 | Agent Substrate | CONFIRMED | per-tool contract table to be drafted next |
| 3 | Linear | CONFIRMED | per-tool contract table to be drafted next |
| 4 | Notion | CONFIRMED | per-tool contract table to be drafted next |
| 5 | GitHub / gh | CONFIRMED | per-tool contract table to be drafted next |

The per-tool contract table (auth surface, scopes, data allowed to cross the boundary, failure/degraded mode) is the agreed next deliverable; no tool beyond these five is ratified this round.

## H2 - Greptile parity matrix: RATIFIED WITH GAPS

The parity matrix is ratified, but the owner accepts that it carries gaps. Three requirement rows are added to v1.42-REQUIREMENTS.md under **Review parity** so each ratified gap is tracked, with one-phase-per-req mapping kept consistent (gaps marked backlog):

- **TREX-42-01** (Phase 193) - runtime sandbox producing trace-linked codeblock comments and a calibration-ready runtime confidence input.
- **IMPACT-42-01** (Phase 193 backlog) - call-graph / impact analysis beyond the doc-embedding KB.
- **LEARN-42-01** (Phase 193 backlog) - team feedback loop (reaction-noise suppression / suggested rules).

## H3 - Mac Mini deploy: DEFERRED

Deployment to the Mac Mini is deferred to explicit owner runbook execution. Code plus tests ship first; no executor or CI step provisions or touches the Mac Mini target in this milestone.

## H4 - Branch protection on main: AUTHORIZED, enable AFTER Wave 1 lands

The owner authorized enabling branch protection on `main`, to be applied **after Wave 1 lands**. Required settings as ratified:

- require pull requests before merge;
- require status checks to pass (green checks) before merge;
- admin override **off** (no bypass for administrators).

## H5 - Phase 195 hosted Swarm/Core: owner OVERRULED proposed NO-GO -> GO

The spike's §4 proposal was NO-GO (in-repo soft-steering track). The owner **overruled** it and recorded **GO**: integration work against a hosted AgentSwarm/GSD-Core path is **in scope this milestone**. Consequences recorded:

- §4's five flip criteria become **entry conditions** for the integration work, not blockers to starting it.
- New requirement **SPK-42-02** (Phase 195): hosted AgentSwarm/GSD-Core CI integration, gated on the SPK-42-01 experiment criteria (§6 of the evaluation).
- Decision recorded verbatim in `.planning/phases/195-hosted-swarm-spike/EVALUATION.md` §5.

## H6 - promptfoo: LOCAL PoC APPROVED

A promptfoo evaluation PoC is approved under strictly local conditions:

- self-hosted model only;
- telemetry **off**;
- SHA-pinned toolchain (no floating versions);
- **no PR-write grants** to the PoC harness;
- no hosted vendor receives code - nothing leaves the local trust boundary.

## Carry-forward

- Draft the per-tool contract table for the five confirmed tools (H1).
- Land Wave 1, then enable branch protection per H4 settings.
- Track TREX/IMPACT/LEARN parity-gap rows to Phase 193 (IMPACT-42-01, LEARN-42-01 as backlog).
- Execute the §6 bounded experiment as the entry gate for SPK-42-02 integration work.
