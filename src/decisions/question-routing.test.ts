// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { blastRadius, routeQuestion, type QuestionSignals } from "./question-routing.ts";

const CALM: QuestionSignals = {
	irreversible: false,
	spendsMoney: false,
	crossProgramme: false,
	changesStandingRule: false,
	blocking: false,
	easilyCorrected: false,
};

describe("routeQuestion (feature 11)", () => {
	test("an irreversible question escalates to the frontier", () => {
		const record = routeQuestion({
			questionKey: "ship",
			question: "Merge to main now?",
			defaultAnswer: "Wait for green.",
			signals: { ...CALM, irreversible: true },
		});
		expect(record.blastRadius).toBe("high");
		expect(record.route).toBe("frontier");
		expect(record.defaultTaken).toBeUndefined();
	});

	test("a cheap, correctable question takes its logged default — no model spent", () => {
		const record = routeQuestion({
			questionKey: "teachable",
			question: "Note this pattern for later?",
			defaultAnswer: "Yes, note it.",
			signals: { ...CALM, easilyCorrected: true },
		});
		expect(record.route).toBe("logged-default");
		expect(record.defaultTaken).toBe("Yes, note it.");
		expect(record.auditLine).toContain("no model spent");
	});

	test("spending alone is medium; spending + blocking tips high", () => {
		expect(blastRadius({ ...CALM, spendsMoney: true }).radius).toBe("medium");
		expect(blastRadius({ ...CALM, spendsMoney: true, blocking: true }).radius).toBe("high");
	});

	test("a hard signal floors at HIGH — 'easily corrected' cannot demote it (F-3)", () => {
		const record = routeQuestion({
			questionKey: "ship",
			question: "Merge to main now?",
			defaultAnswer: "Wait.",
			signals: { ...CALM, irreversible: true, easilyCorrected: true },
		});
		expect(record.blastRadius).toBe("high");
		expect(record.route).toBe("frontier");
	});

	test("the default route's audit line names its signals too (F-4)", () => {
		const record = routeQuestion({
			questionKey: "blocking",
			question: "Spend the small budget?",
			defaultAnswer: "Yes.",
			signals: { ...CALM, spendsMoney: true },
		});
		expect(record.route).toBe("logged-default");
		expect(record.auditLine).toContain("spends money");
	});

	test("the audit line names the signals that fired", () => {
		const record = routeQuestion({
			questionKey: "blocking",
			question: "Change the gate threshold?",
			defaultAnswer: "Keep it.",
			signals: { ...CALM, changesStandingRule: true },
		});
		expect(record.firedSignals).toContain("changes a standing rule or gate");
		expect(record.auditLine).toContain("HIGH");
	});
});
