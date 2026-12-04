// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, type CompileWorkbookInput, type Workbook } from "./workbook.ts";
import { EContractError, isWorkbookRef, verifyDigestOrRefuse, workbookRefFor } from "./contract.ts";

const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");

function makeInput(overrides: Partial<CompileWorkbookInput> = {}): CompileWorkbookInput {
	return {
		playbook: { name: "feature", version: "1", digest: PLAYBOOK_DIGEST },
		node: { graphId: "graph-1", nodeId: "node-1", phase: "execute", correlationId: "corr-1" },
		steps: [
			{
				id: "step-1",
				instructionRef: "playbook:feature#step-1",
				requiredTools: ["edit"],
				requiredSkills: ["tdd"],
				check: { kind: "command", command: "bun test" },
				evidenceSlot: { artifact: "test-report", digestField: "sha256" },
				exitCriteria: "bun test passes",
			},
		],
		context: {
			graphPosition: { phase: "execute", nodeId: "node-1", wave: 1, index: 0 },
			dependencies: ["node-0"],
			acceptanceCriteria: ["bun test passes"],
		},
		...overrides,
	};
}

describe("verifyDigestOrRefuse", () => {
	test("a matching digest verifies and returns the workbook", () => {
		const workbook = compileWorkbook(makeInput());
		const result = verifyDigestOrRefuse(workbook, workbook.digest);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.workbook).toBe(workbook);
	});

	test("a citation of the superseded digest refuses as stale", () => {
		const first = compileWorkbook(makeInput());
		const second = compileWorkbook(
			makeInput({
				steps: [{ ...makeInput().steps[0]!, exitCriteria: "bun test passes twice" }],
				predecessor: first.digest,
			}),
		);
		expect(second.predecessor).toBe(first.digest);
		const result = verifyDigestOrRefuse(second, first.digest);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(EContractError);
			expect(result.error.code).toBe("E-CONTRACT");
			expect(result.error.reason).toBe("stale");
			expect(result.error.expectedDigest).toBe(first.digest);
			expect(result.error.actualDigest).toBe(second.digest);
		}
	});

	test("an unrelated digest refuses as mismatch", () => {
		const workbook = compileWorkbook(makeInput());
		const result = verifyDigestOrRefuse(workbook, "0".repeat(64));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(EContractError);
			expect(result.error.reason).toBe("mismatch");
		}
	});

	test("tampered content refuses as mismatch even when the citation matches the digest", () => {
		const workbook = compileWorkbook(makeInput());
		const tampered = {
			...workbook,
			steps: [{ ...workbook.steps[0]!, exitCriteria: "tampered exit criteria" }],
		};
		const result = verifyDigestOrRefuse(tampered, workbook.digest);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.reason).toBe("mismatch");
	});

	test("a malformed expected digest refuses as mismatch and never throws", () => {
		const workbook = compileWorkbook(makeInput());
		for (const expected of ["", "not-a-hex-digest", "0".repeat(63)]) {
			const result = verifyDigestOrRefuse(workbook, expected);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.reason).toBe("mismatch");
		}
	});

	test("hostile input refuses as mismatch and never throws", () => {
		const result = verifyDigestOrRefuse(null as unknown as Workbook, "0".repeat(64));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.reason).toBe("mismatch");
	});
});

describe("workbookRefFor + isWorkbookRef", () => {
	test("the citation round-trips through the type guard", () => {
		const workbook = compileWorkbook(makeInput());
		const ref = workbookRefFor(workbook);
		expect(ref).toEqual({ digest: workbook.digest, handle: `wb:${workbook.digest}`, version: "1" });
		expect(isWorkbookRef(ref)).toBe(true);
		expect(verifyDigestOrRefuse(workbook, ref.digest).ok).toBe(true);
	});

	test("a citation with a mismatched handle fails the guard", () => {
		const workbook = compileWorkbook(makeInput());
		const ref = workbookRefFor(workbook);
		expect(isWorkbookRef({ ...ref, handle: `wb:${"1".repeat(64)}` })).toBe(false);
		expect(isWorkbookRef({ ...ref, version: "" })).toBe(false);
		expect(isWorkbookRef(null)).toBe(false);
	});
});
