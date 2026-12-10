// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	AssignmentError,
	DEFAULT_ASSIGNMENT_LEASE_MS,
	PANEL_LENSES,
	PanelBriefError,
	briefHash,
	canonicalBrief,
	issueAssignment,
	parsePanelBrief,
	verifyAssignment,
} from "./brief.ts";
import type { PanelBrief } from "./brief.ts";

const HEAD = "a".repeat(40);
const SECRET = "test-secret-16-chars-minimum";

function validInput() {
	return {
		repo: "swcstudiospace/ultrathink",
		pr: 475,
		headSha: HEAD,
		base: "main",
		tier: "T2",
		lenses: ["ember", "security"],
		perPrTokenCeiling: 50_000,
		runId: "run-1",
	};
}

function validBrief(): PanelBrief {
	return parsePanelBrief(validInput());
}

describe("parsePanelBrief", () => {
	test("accepts a valid brief and normalises the sha", () => {
		const brief = parsePanelBrief({ ...validInput(), headSha: "A".repeat(40) });
		expect(brief.headSha).toBe(HEAD);
		expect(brief.lenses).toEqual(["ember", "security"]);
	});

	test("rejects each malformed field with a stable kind", () => {
		const cases = [
			[{ ...validInput(), repo: "no-slash" }, "bad-repo"],
			[{ ...validInput(), pr: 0 }, "bad-pr"],
			[{ ...validInput(), headSha: "short" }, "bad-head-sha"],
			[{ ...validInput(), base: "" }, "bad-base"],
			[{ ...validInput(), tier: "T9" }, "bad-tier"],
			[{ ...validInput(), lenses: [] }, "bad-lenses"],
			[{ ...validInput(), lenses: ["ember", "ember"] }, "bad-lenses"],
			[{ ...validInput(), lenses: ["nope"] }, "bad-lenses"],
			[{ ...validInput(), perPrTokenCeiling: 0 }, "bad-ceiling"],
			[{ ...validInput(), runId: "" }, "bad-run-id"],
		] as const;
		for (const [input, kind] of cases) {
			let caught: unknown;
			try {
				parsePanelBrief(input);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PanelBriefError);
			expect((caught as PanelBriefError).kind).toBe(kind);
		}
	});

	test("rejects all five lenses plus one, and accepts all five", () => {
		expect(() => parsePanelBrief({ ...validInput(), lenses: [...PANEL_LENSES, "ember"] })).toThrow(
			"bad-lenses",
		);
		const full = parsePanelBrief({ ...validInput(), lenses: [...PANEL_LENSES] });
		expect(full.lenses).toHaveLength(5);
	});
});

describe("briefHash", () => {
	test("is stable and lens-order independent", () => {
		const a = validBrief();
		const b = parsePanelBrief({ ...validInput(), lenses: ["security", "ember"] });
		expect(briefHash(a)).toBe(briefHash(b));
		expect(canonicalBrief(a)).toBe(canonicalBrief(b));
	});

	test("changes when any bound field changes", () => {
		const base = briefHash(validBrief());
		expect(briefHash(parsePanelBrief({ ...validInput(), pr: 476 }))).not.toBe(base);
		expect(briefHash(parsePanelBrief({ ...validInput(), headSha: "b".repeat(40) }))).not.toBe(base);
	});
});

describe("issueAssignment + verifyAssignment", () => {
	test("round-trips a valid assignment", () => {
		const brief = validBrief();
		const assignment = issueAssignment(brief, "ember", "worker-1", SECRET, { now: 1_000 });
		expect(assignment.expiresAt).toBe(1_000 + DEFAULT_ASSIGNMENT_LEASE_MS);
		expect(verifyAssignment(assignment, brief, SECRET, { now: 2_000 })).toBe(true);
	});

	test("refuses a lens that is not on the brief", () => {
		expect(() => issueAssignment(validBrief(), "adversary", "w", SECRET, { now: 0 })).toThrow(
			"unknown-lens",
		);
	});

	test("refuses empty workers and short secrets on both paths", () => {
		const brief = validBrief();
		expect(() => issueAssignment(brief, "ember", "", SECRET, { now: 0 })).toThrow("bad-worker");
		expect(() => issueAssignment(brief, "ember", "w", "short", { now: 0 })).toThrow("bad-secret");
		const assignment = issueAssignment(brief, "ember", "w", SECRET, { now: 0 });
		expect(() => verifyAssignment(assignment, brief, "short", { now: 0 })).toThrow("bad-secret");
	});

	test("rejects a forged signature", () => {
		const brief = validBrief();
		const assignment = issueAssignment(brief, "ember", "w", SECRET, { now: 0 });
		const forged = { ...assignment, signature: "0".repeat(assignment.signature.length) };
		let caught: unknown;
		try {
			verifyAssignment(forged, brief, SECRET, { now: 0 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AssignmentError);
		expect((caught as AssignmentError).kind).toBe("bad-signature");
	});

	test("rejects assignments bound to another brief", () => {
		const brief = validBrief();
		const other = parsePanelBrief({ ...validInput(), pr: 999 });
		const assignment = issueAssignment(brief, "ember", "w", SECRET, { now: 0 });
		expect(() => verifyAssignment(assignment, other, SECRET, { now: 0 })).toThrow("brief-mismatch");
	});

	test("rejects expired assignments at the boundary", () => {
		const brief = validBrief();
		const assignment = issueAssignment(brief, "ember", "w", SECRET, { now: 0, leaseMs: 500 });
		expect(verifyAssignment(assignment, brief, SECRET, { now: 499 })).toBe(true);
		expect(() => verifyAssignment(assignment, brief, SECRET, { now: 500 })).toThrow("expired");
	});
});

describe("review findings round 2", () => {
	test("rejects non-finite and non-positive leaseMs", () => {
		const brief = validBrief();
		for (const leaseMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
			let caught: unknown;
			try {
				issueAssignment(brief, "ember", "w", SECRET, { now: 0, leaseMs });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AssignmentError);
			expect((caught as AssignmentError).kind).toBe("bad-lease");
		}
	});

	test("rejects malformed assignments with a typed error, never a TypeError", () => {
		const brief = validBrief();
		const good = issueAssignment(brief, "ember", "w", SECRET, { now: 0 });
		const malformed = [
			null,
			undefined,
			{ ...good, signature: undefined },
			{ ...good, signature: 42 },
			{ ...good, issuedAt: Number.NaN },
		];
		for (const candidate of malformed) {
			let caught: unknown;
			try {
				verifyAssignment(candidate as never, brief, SECRET, { now: 0 });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AssignmentError);
			expect((caught as AssignmentError).kind).toBe("bad-assignment");
		}
	});
});

describe("review findings round 3", () => {
	test("parsePanelBrief maps null input to a typed error", () => {
		for (const input of [null, undefined, 42, "brief"]) {
			let caught: unknown;
			try {
				parsePanelBrief(input as never);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PanelBriefError);
			expect((caught as PanelBriefError).kind).toBe("bad-input");
		}
	});

	test("issueAssignment fails at issue time on a bad clock", () => {
		const brief = validBrief();
		for (const now of [Number.NaN, Number.POSITIVE_INFINITY, () => Number.NaN]) {
			let caught: unknown;
			try {
				issueAssignment(brief, "ember", "w", SECRET, { now: now as never });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AssignmentError);
			expect((caught as AssignmentError).kind).toBe("bad-clock");
		}
	});

	test("verifyAssignment fails closed on a bad clock, even when expired", () => {
		const brief = validBrief();
		const assignment = issueAssignment(brief, "ember", "w", SECRET, { now: 0, leaseMs: 100 });
		let caught: unknown;
		try {
			verifyAssignment(assignment, brief, SECRET, { now: Number.NaN });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AssignmentError);
		expect((caught as AssignmentError).kind).toBe("bad-clock");
	});

	test("verifyAssignment rejects an off-brief lens despite a valid signature", () => {
		const brief = validBrief();
		const full = parsePanelBrief({ ...validInput(), lenses: [...PANEL_LENSES] });
		const assignment = issueAssignment(full, "adversary", "w", SECRET, { now: 0 });
		const rebound = { ...assignment, briefHash: briefHash(brief) };
		let caught: unknown;
		try {
			verifyAssignment({ ...assignment, briefHash: briefHash(brief) }, brief, SECRET, { now: 0 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AssignmentError);
		expect((caught as AssignmentError).kind).toBe("unknown-lens");
		expect(rebound.lens).toBe("adversary");
	});
});
