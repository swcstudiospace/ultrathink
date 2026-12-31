// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { assessDiffRisk, isSensitivePath, routeReview } from "./diff-risk.ts";
import { createLedger, type Finding } from "./findings.ts";

function stat(path: string, additions = 10, deletions = 2) {
	return { path, additions, deletions };
}

function finding(partial: Partial<Finding>): Finding {
	return {
		id: "F-1",
		repo: "swcstudiospace/ultrathink",
		pr: 42,
		headSha: "abc1234",
		kind: "correctness",
		severity: "major",
		provenance: "incumbent",
		title: "Untitled",
		body: "Untitled",
		disposition: { status: "open" },
		roundRaised: 1,
		rubricVersion: "v2",
		...partial,
	};
}

describe("isSensitivePath", () => {
	test("matches the named security-deciding shapes", () => {
		expect(isSensitivePath("src/auth/session.ts")).toBe(true);
		expect(isSensitivePath(".github/workflows/review.yml")).toBe(true);
		expect(isSensitivePath("db/migrations/0042.sql")).toBe(true);
		expect(isSensitivePath(".env.production")).toBe(true);
		expect(isSensitivePath("bun.lock")).toBe(true);
		expect(isSensitivePath("infra/main.tf")).toBe(true);
	});

	test("catches jwt in a filename and the widened segment terms", () => {
		expect(isSensitivePath("src/jwtUtils.ts")).toBe(true);
		expect(isSensitivePath("src/iam/policies.ts")).toBe(true);
		expect(isSensitivePath("src/vault/reader.ts")).toBe(true);
		expect(isSensitivePath("app/keystore/loader.ts")).toBe(true);
	});

	test("leaves ordinary paths alone", () => {
		expect(isSensitivePath("src/ship/readiness.ts")).toBe(false);
		expect(isSensitivePath("docs/guide.md")).toBe(false);
		expect(isSensitivePath("src/author-notes.ts")).toBe(false);
	});
});

describe("assessDiffRisk", () => {
	test("a small clean diff is low risk and earns the small route", () => {
		const risk = assessDiffRisk([stat("src/ship/readiness.ts"), stat("docs/guide.md")]);
		expect(risk.tier).toBe("low");
		const route = routeReview(risk);
		// The security lens runs at every tier (name-based routing is
		// evadable; a low tier narrows breadth, never the security read).
		expect(route.panelLenses).toEqual(["ember", "claude", "security"]);
		expect(route.maxRounds).toBe(3);
	});

	test("sensitive paths raise the tier and widen the panel", () => {
		const risk = assessDiffRisk([stat("src/auth/session.ts"), stat("src/auth/tokens.ts")]);
		expect(risk.tier).toBe("critical");
		const route = routeReview(risk);
		expect(route.panelLenses).toHaveLength(5);
		expect(route.maxRounds).toBe(10);
		expect(route.rationale.join(" ")).toContain("sensitive path");
	});

	test("an open blocker on a touched path is critical on its own", () => {
		const ledger = createLedger("swcstudiospace/ultrathink", 42);
		ledger.findings = [finding({ severity: "blocker", location: { path: "src/ship/core.ts" } })];
		const risk = assessDiffRisk([stat("src/ship/core.ts")], ledger);
		expect(risk.priorOpenBlockers).toBe(1);
		expect(risk.tier).toBe("critical");
	});

	test("addressed findings on touched paths do not count as priors", () => {
		const ledger = createLedger("swcstudiospace/ultrathink", 42);
		ledger.findings = [
			finding({
				severity: "blocker",
				location: { path: "src/ship/core.ts" },
				disposition: { status: "addressed", round: 2 },
			}),
		];
		const risk = assessDiffRisk([stat("src/ship/core.ts")], ledger);
		expect(risk.priorOpenFindings).toBe(0);
		expect(risk.tier).toBe("low");
	});

	test("churn and width accumulate into high", () => {
		const files = Array.from({ length: 30 }, (_, i) => stat(`src/mod/file-${i}.ts`, 30, 10));
		const risk = assessDiffRisk(files);
		expect(risk.churn).toBe(1200);
		expect(risk.tier).toBe("high");
		expect(routeReview(risk).maxRounds).toBe(8);
	});

	test("priors follow code moved within its directory (F-6)", () => {
		const ledger = createLedger("swcstudiospace/ultrathink", 42);
		ledger.findings = [
			finding({ severity: "blocker", location: { path: "src/ship/old-name.ts" } }),
		];
		const risk = assessDiffRisk([stat("src/ship/new-name.ts")], ledger);
		expect(risk.priorOpenBlockers).toBe(1);
		expect(risk.tier).toBe("critical");
		expect(risk.signals.join(" ")).toContain("adjacent paths");
	});

	test("a truncated file list routes as a wide diff (F-3) and floors at high (F-8)", () => {
		const files = Array.from({ length: 100 }, (_, i) => stat(`src/mod/f${i}.ts`, 1, 0));
		const risk = assessDiffRisk(files, undefined, { truncated: true });
		expect(risk.signals.join(" ")).toContain("truncated");
		// An unreadable shape is never read as a small one.
		expect(risk.tier).toBe("high");
	});

	test("priors follow a cross-directory rename that keeps the basename (F-9)", () => {
		const ledger = createLedger("swcstudiospace/ultrathink", 42);
		ledger.findings = [finding({ severity: "blocker", location: { path: "src/auth/session.ts" } })];
		const risk = assessDiffRisk([stat("src/util/session.ts")], ledger);
		expect(risk.priorOpenBlockers).toBe(1);
		expect(risk.tier).toBe("critical");
	});

	test("a removal-heavy diff signals risk", () => {
		const risk = assessDiffRisk([stat("src/legacy.ts", 10, 500), stat("src/a.ts", 5, 5)]);
		expect(risk.signals.join(" ")).toContain("removal-heavy");
	});
});

describe("routeReview", () => {
	test("standard tier runs the security lens at the default budget", () => {
		const risk = assessDiffRisk([stat("src/auth/session.ts"), stat("src/a.ts"), stat("src/b.ts")]);
		expect(risk.tier).toBe("standard");
		const route = routeReview(risk);
		expect(route.panelLenses).toEqual(["ember", "claude", "security", "kb-context"]);
		expect(route.maxRounds).toBe(5);
	});
});
