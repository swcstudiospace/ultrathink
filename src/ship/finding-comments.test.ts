// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { findingCommentBody, postFindingLineComments } from "./finding-comments.ts";
import type { Finding } from "./findings.ts";
import type { Run } from "./types.ts";

function finding(over: Partial<Finding>): Finding {
	return {
		id: "F-1",
		repo: "acme/app",
		pr: 7,
		headSha: "a".repeat(40),
		kind: "security",
		severity: "blocker",
		provenance: "incumbent",
		location: { path: "src/db.ts", lineStart: 41, side: "RIGHT" },
		title: "query built by string concat",
		body: "query built by string concat: the id parameter reaches the SQL string unsanitised",
		disposition: { status: "open", round: 1 },
		roundRaised: 1,
		rubricVersion: "v1",
		...over,
	};
}

function fakeRun(reply: { exitCode: number; stdout: string }): { run: Run; calls: string[][] } {
	const calls: string[][] = [];
	const run: Run = (argv) => {
		calls.push(argv);
		return { exitCode: reply.exitCode, stdout: reply.stdout, stderr: "" };
	};
	return { run, calls };
}

const base = { cwd: "/repo", repo: "acme/app", prNumber: 7, headSha: "a".repeat(40) };

describe("postFindingLineComments", () => {
	test("posts a located open finding once and records the comment id on the record", () => {
		const { run, calls } = fakeRun({ exitCode: 0, stdout: "555\n" });
		const f = finding({});
		const result = postFindingLineComments({ ...base, run, findings: [f] });
		expect(result).toEqual({ posted: 1, failed: 0 });
		expect(f.lineCommentId).toBe(555);
		expect(calls[0]?.slice(0, 3)).toEqual(["gh", "api", "repos/acme/app/pulls/7/comments"]);
		// A second call posts nothing: the id on the record is the guard.
		const again = postFindingLineComments({ ...base, run, findings: [f] });
		expect(again).toEqual({ posted: 0, failed: 0 });
		expect(calls).toHaveLength(1);
	});

	test("skips findings that are addressed, unlocated, or line-less", () => {
		const { run, calls } = fakeRun({ exitCode: 0, stdout: "1\n" });
		const result = postFindingLineComments({
			...base,
			run,
			findings: [
				finding({ id: "F-1", disposition: { status: "addressed", round: 2 } }),
				finding({ id: "F-2", location: undefined }),
				finding({ id: "F-3", location: { path: "src/x.ts" } }),
			],
		});
		expect(result).toEqual({ posted: 0, failed: 0 });
		expect(calls).toHaveLength(0);
	});

	test("a gh failure (line not in the diff) is counted, never thrown, and leaves the record unposted", () => {
		const { run } = fakeRun({ exitCode: 1, stdout: "" });
		const f = finding({});
		const result = postFindingLineComments({ ...base, run, findings: [f] });
		expect(result).toEqual({ posted: 0, failed: 1 });
		expect(f.lineCommentId).toBeUndefined();
	});

	test("the comment body carries the id, severity, kind and the full text", () => {
		const body = findingCommentBody(finding({}));
		expect(body).toContain("[F-1] blocker · security");
		expect(body).toContain("`src/db.ts:41`");
		expect(body).toContain("unsanitised");
	});
});
