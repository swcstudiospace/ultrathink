// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildEscalationTask,
	buildWorkOrderCheckText,
	buildWorkOrderMarker,
	detectCycling,
	isWorkflowFile,
	parseWorkOrderMarker,
	workflowFilesIn,
	type WorkOrder,
} from "./muse-work-order.ts";
import type { ReviewResult } from "./types.ts";

const SHA = "a".repeat(40);

/**
 * The shared contract vector: this exact marker string is also parsed by
 * services/review-app/work-orders.test.ts. If the format ever changes, both
 * sides change together and this vector is regenerated deliberately.
 */
export const WORK_ORDER_VECTOR_ORDER: WorkOrder = {
	engine: "wonder",
	repo: "swcstudiospace/ultrathink",
	ref: { kind: "pull_request", number: 451 },
	head_sha: SHA,
	task: "Fix it.",
	trigger: { kind: "converge_stop", evidence: { rounds: 3, final_score: 3 } },
	requester: "system",
};
export const WORK_ORDER_VECTOR_MARKER = `<!-- muse:work-order:v1 {"engine":"wonder","repo":"swcstudiospace/ultrathink","ref":{"kind":"pull_request","number":451},"head_sha":"${SHA}","task":"Fix it.","trigger":{"kind":"converge_stop","evidence":{"rounds":3,"final_score":3}},"requester":"system"} -->`;

function round(score: number, bodies: string[]): ReviewResult {
	return {
		source: "cli",
		status: "completed",
		score,
		comments: bodies.map((body) => ({ body, path: "src/a.ts", line: 4 })),
		headSha: SHA,
		at: 1_000,
	};
}

describe("work order marker", () => {
	test("builds the shared vector byte for byte", () => {
		expect(buildWorkOrderMarker(WORK_ORDER_VECTOR_ORDER)).toBe(WORK_ORDER_VECTOR_MARKER);
	});

	test("parses the shared vector back into the order", () => {
		expect(parseWorkOrderMarker(`some text\n${WORK_ORDER_VECTOR_MARKER}\nmore`)).toEqual(
			WORK_ORDER_VECTOR_ORDER,
		);
	});

	test("round-trips a task containing ' -->'", () => {
		const order: WorkOrder = { ...WORK_ORDER_VECTOR_ORDER, task: "escalate --> now" };
		expect(parseWorkOrderMarker(buildWorkOrderMarker(order))).toEqual(order);
	});

	test("the check text carries the marker and a human line naming the trigger", () => {
		const text = buildWorkOrderCheckText(WORK_ORDER_VECTOR_ORDER);
		expect(text).toContain("converge_stop");
		expect(parseWorkOrderMarker(text)).toEqual(WORK_ORDER_VECTOR_ORDER);
	});

	test.each([
		["no marker", "just a comment"],
		["bad json", "<!-- muse:work-order:v1 {nope} -->"],
		["wrong engine", '<!-- muse:work-order:v1 {"engine":"spark"} -->'],
		[
			"unknown trigger",
			'<!-- muse:work-order:v1 {"engine":"wonder","repo":"a/b","ref":{"kind":"pull_request","number":1},"task":"t","trigger":{"kind":"other"},"requester":"system"} -->',
		],
		[
			"bad sha",
			'<!-- muse:work-order:v1 {"engine":"wonder","repo":"a/b","ref":{"kind":"pull_request","number":1},"head_sha":"zz","task":"t","trigger":{"kind":"summons"},"requester":"system"} -->',
		],
	])("rejects %s", (_name, text) => {
		expect(parseWorkOrderMarker(text)).toBeUndefined();
	});
});

describe("workflow files", () => {
	test("matches only .github/workflows yaml", () => {
		expect(isWorkflowFile(".github/workflows/ci.yml")).toBe(true);
		expect(isWorkflowFile(".github/workflows/ci.yaml")).toBe(true);
		expect(isWorkflowFile(".github/workflows/README.md")).toBe(false);
		expect(isWorkflowFile(".github/actions/ci.yml")).toBe(false);
		expect(isWorkflowFile("src/workflows/ci.yml")).toBe(false);
		expect(workflowFilesIn(["src/a.ts", ".github/workflows/x.yml", "docs/b.md"])).toEqual([
			".github/workflows/x.yml",
		]);
	});
});

describe("detectCycling", () => {
	test("a finding in two post-fix rounds is cycling", () => {
		const rounds = [round(3, ["bad"]), round(3, ["bad"]), round(2, ["bad"])];
		expect(detectCycling(rounds)?.recurrences).toBe(2);
	});

	test("a finding seen once after a fix is not yet cycling", () => {
		const rounds = [round(3, ["bad"]), round(3, ["bad"])];
		expect(detectCycling(rounds)).toBeUndefined();
	});

	test("distinct findings each round is not cycling", () => {
		const rounds = [round(3, ["a"]), round(3, ["b"]), round(3, ["c"])];
		expect(detectCycling(rounds)).toBeUndefined();
	});

	test("a single round cannot cycle", () => {
		expect(detectCycling([round(3, ["bad"])])).toBeUndefined();
	});
});

describe("buildEscalationTask", () => {
	test("carries score, rounds, reason and findings, bounded", () => {
		const task = buildEscalationTask({
			repo: "acme/app",
			prNumber: 7,
			rounds: [round(3, ["fix this"]), round(3, ["fix this"])],
			reason: "fixer committed no changes",
			triggerKind: "converge_stop",
		});
		expect(task).toContain("acme/app");
		expect(task).toContain("#7");
		expect(task).toContain("3/5");
		expect(task).toContain("2 round(s)");
		expect(task).toContain("fixer committed no changes");
		expect(task).toContain("fix this");
		expect(task.length).toBeLessThanOrEqual(2000);
	});
});

test("the review-continuum trigger kinds round-trip through the marker", () => {
	for (const kind of ["silent_round", "non_converge"] as const) {
		const order: WorkOrder = {
			engine: "wonder",
			repo: "swcstudiospace/ultrathink",
			ref: { kind: "pull_request", number: 451 },
			task: "Fix it.",
			trigger: { kind, evidence: { requires: ["frontier-reasoning"] } },
			requester: "system",
		};
		expect(parseWorkOrderMarker(buildWorkOrderMarker(order))).toEqual(order);
	}
});
