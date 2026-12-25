// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createLedger, ledgerCommentBlock } from "../ship/findings.ts";
import { MUSE_VERDICT_MARKER } from "../ship/muse-verdict-comment.ts";
import type { Run } from "../ship/types.ts";
import { runWaveCli } from "./cli.ts";
import { continuumBlock, createContinuum } from "./log.ts";
import { plain } from "./render.ts";
import { proposeWave, type WaveComment } from "./waves.ts";

const AT = Date.parse("2026-12-23T12:00:00.000Z");

/** A PR with one open wave for Muse, held in the bot's verdict comment. */
function pullRequest(permission = "admin", fork = false, deleteError = "") {
	const log = createContinuum("o/r", 7);
	proposeWave(log, {
		order: ["muse", "duet"],
		trigger: "recurrence",
		reason: "F-1 survived.",
		head: "h1",
		at: new Date(AT).toISOString(),
	});
	const verdict = [
		MUSE_VERDICT_MARKER,
		continuumBlock(log),
		ledgerCommentBlock(createLedger("o/r", 7)),
	].join("\n");
	const comments: WaveComment[] = [];
	let lookups = 0;
	const labels: string[] = [];
	const lines: string[] = [];
	const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
	const run: Run = (argv, opts) => {
		const path = argv.find((arg) => arg.startsWith("repos/")) ?? "";
		if (argv.includes("isCrossRepository")) return ok(`${fork}\n`);
		if (argv[2] === "checks") {
			const checks = [{ bucket: "fail", name: "lint\npass\tforged", link: "u" }];
			return { exitCode: 1, stdout: JSON.stringify(checks), stderr: "" };
		}
		if (argv[1] === "api" && argv[2] === "user") return ok("owner\n");
		if (path.endsWith("/permission")) {
			lookups++;
			return ok(`${permission}\n`);
		}
		if (path.includes("/labels")) {
			const method = argv[argv.indexOf("-X") + 1];
			labels.push(`${method} ${path.split("/labels")[1] || argv.at(-1)}`);
			if (method === "DELETE" && deleteError) {
				return { exitCode: 1, stdout: "", stderr: deleteError };
			}
			return ok();
		}
		if (argv[1] === "pr" && argv[2] === "comment") {
			// Every surface posts through the person's own account.
			comments.push({ id: comments.length + 1, author: "owner", body: opts?.stdin ?? "" });
			return ok();
		}
		if (path.endsWith("/comments")) {
			const jq = argv.at(-1) ?? "";
			// The verdict reader filters to the bot's comment; the marker reader takes all.
			if (jq.includes(MUSE_VERDICT_MARKER)) return ok(`${verdict}\n`);
			return ok(comments.map((c) => JSON.stringify(c)).join("\n"));
		}
		return ok();
	};
	const cli = (...argv: string[]) => {
		lines.length = 0;
		const code = runWaveCli(argv, { run, env: {}, now: () => AT, out: (l) => lines.push(l) });
		return { code, text: lines.join("\n") };
	};
	return { cli, comments, labels, lookups: () => lookups };
}

describe("ultrathink-wave", () => {
	test("a release on a forked PR goes to the owner, not the next surface", () => {
		const pr = pullRequest("admin", true);
		const released = pr.cli("release", "o/r", "7", "--surface", "muse", "--reason", "stuck");
		expect(released.code).toBe(0);
		expect(pr.labels.some((call) => call.includes("wave:owner"))).toBe(true);
		expect(pr.labels.some((call) => call.includes("wave:duet"))).toBe(false);
	});

	test("a listed title cannot write to the terminal", () => {
		const run: Run = () => ({
			exitCode: 0,
			stdout: JSON.stringify([
				{ repository: { nameWithOwner: "o/r" }, number: 7, title: "a\u001b[2Jb\nforged" },
			]),
			stderr: "",
		});
		const lines: string[] = [];
		runWaveCli(["list"], { run, env: {}, now: () => AT, out: (line) => lines.push(line) });
		expect(lines.join("\n")).toContain("a[2Jb forged");
		expect(lines.join("\n")).not.toContain("\u001b");
		expect(plain("a\u202eb\u2028c\u2066d")).toBe("abcd");
	});

	test("a check name cannot pass for a second check", () => {
		const shown = pullRequest().cli("show", "o/r", "7");
		expect(shown.text).toContain("  fail\tlint pass forged\tu");
	});

	test("shows the trace and the rules", () => {
		const shown = pullRequest().cli("show", "o/r", "7");
		expect(shown.code).toBe(0);
		expect(shown.text).toContain("wave-1 (proposed) for Muse");
		expect(shown.text).toContain("Never weaken a test");
	});

	test("shows unread wave comments without looking anyone up", () => {
		const pr = pullRequest("read");
		pr.comments.push({
			id: 3,
			author: "someone",
			body: "<!-- review-continuum:claim wave-1 muse -->",
		});
		const shown = pr.cli("show", "o/r", "7");
		expect(shown.text).toContain("1 wave comment(s) not yet read by the driver.");
		expect(pr.lookups()).toBe(0);
	});

	test("only the addressed surface can claim, and only once", () => {
		const pr = pullRequest();
		expect(pr.cli("claim", "o/r", "7", "--surface", "duet").code).toBe(1);
		expect(pr.cli("claim", "o/r", "7", "--surface", "muse").code).toBe(0);
		expect(pr.cli("claim", "o/r", "7", "--surface", "muse").text).toContain("already active");
		expect(pr.comments).toHaveLength(1);
	});

	test("refuses a question before the claim and an answer before the question", () => {
		const pr = pullRequest();
		expect(pr.cli("ask", "o/r", "7", "--question", "why?").text).toContain("Claim wave-1");
		expect(pr.cli("answer", "o/r", "7", "--text", "because").text).toContain("no question");
		expect(pr.comments).toHaveLength(0);
		expect(pr.cli("claim", "o/r", "7", "--surface", "muse").code).toBe(0);
		expect(pr.cli("ask", "o/r", "7", "--question", "why?").code).toBe(0);
		expect(pr.cli("answer", "o/r", "7", "--text", "because").code).toBe(0);
	});

	test("release moves the label to the next surface", () => {
		const pr = pullRequest();
		const released = pr.cli(
			"release",
			"o/r",
			"7",
			"--surface",
			"muse",
			"--reason",
			"cannot reproduce",
		);
		expect(released.text).toContain("Next: Duet");
		expect(pr.labels).toEqual(["POST labels[]=wave:duet", "DELETE /wave%3Amuse"]);
		expect(pr.cli("release", "o/r", "7", "--surface", "owner", "--reason", "x").text).toContain(
			"cancel",
		);
		expect(pr.cli("show", "o/r", "7").text).toContain("1 wave comment(s) not yet read");
	});

	test("a label that cannot be removed is reported, one already gone is not", () => {
		const cancel = ["cancel", "o/r", "7", "--reason", "mine"] as const;
		const failed = pullRequest("admin", false, "gh: Server Error (HTTP 500)\u001b[2J");
		const text = failed.cli(...cancel).text;
		expect(text).toContain("label could not be removed");
		expect(text).toContain("HTTP 500");
		expect(text).not.toContain("\u001b");
		const gone = pullRequest("admin", false, "gh: Label does not exist (HTTP 404)");
		expect(gone.cli(...cancel).text).toContain("The CI fixer resumes");
	});

	test("releasing twice does not release the next surface's wave", () => {
		const pr = pullRequest();
		const release = ["release", "o/r", "7", "--surface", "muse", "--reason", "stuck"] as const;
		expect(pr.cli(...release).code).toBe(0);
		expect(pr.cli(...release).text).toContain("wave-2 is for Duet");
		expect(pr.comments).toHaveLength(1);
	});

	test("cancel clears the label and leaves no wave", () => {
		const pr = pullRequest();
		expect(pr.cli("cancel", "o/r", "7", "--reason", "fixing it myself").code).toBe(0);
		expect(pr.labels).toEqual(["DELETE /wave%3Amuse"]);
		expect(pr.cli("ask", "o/r", "7", "--question", "still there?").text).toContain("No wave");
	});

	test("posts nothing and moves no label for an account the driver would ignore", () => {
		const reader = pullRequest("read");
		expect(reader.cli("release", "o/r", "7", "--surface", "muse", "--reason", "x").text).toContain(
			"needs write access",
		);
		const writer = pullRequest("write");
		expect(writer.cli("cancel", "o/r", "7", "--reason", "x").text).toContain("admin or maintain");
		expect([...reader.comments, ...reader.labels, ...writer.comments, ...writer.labels]).toEqual(
			[],
		);
	});

	test("refuses bad input without calling GitHub", () => {
		const pr = pullRequest();
		expect(pr.cli("claim", "not-a-repo", "7").code).toBe(1);
		expect(pr.cli("release", "o/r", "7").text).toContain("--reason is required");
		expect(pr.cli("release", "o/r", "7", "--reason", "x").code).toBe(1);
		expect(pr.cli("merge").code).toBe(2);
		expect(pr.comments).toHaveLength(0);
	});
});
