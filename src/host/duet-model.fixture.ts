// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Stands in for the `claude` CLI in duet-cli.test.ts: answers every planner request from a script and writes down what
 * it was asked. In its folder, `calls.log` gets one `<pid> <request digest>` line per call, and while `limit` holds a
 * number, calls past it never answer, or fail when it reads `<number> fail`. While `bad-uplift` holds a number above
 * zero, an uplift request gets prose instead of a spec and the number goes down by one.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NODE, UPLIFT } from "../test.helpers.ts";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_SELECTOR_SYSTEM_PROMPT,
} from "../think/prompts.ts";
import { UPLIFT_SYSTEM_PROMPT } from "../uplift/prompt.ts";

const dir = process.argv[2] as string;
const args = process.argv.slice(3);
const system = args[args.indexOf("--system-prompt") + 1] ?? "";
const user = await Bun.stdin.text();
const log = join(dir, "calls.log");
const digest = createHash("sha256").update(system).update("\u0000").update(user).digest("hex");
const entry = `${process.pid} ${digest}`;
appendFileSync(log, `${entry}\n`);
// This call's own place in the log: calls run side by side, so the log's length is not it.
const call = readFileSync(log, "utf8").split("\n").indexOf(entry) + 1;
const limitFile = join(dir, "limit");
const [limit, then] = existsSync(limitFile) ? readFileSync(limitFile, "utf8").split(" ") : [];
if (limit !== undefined && call > Number(limit)) {
	if (then === "fail") {
		process.stderr.write("invalid request\n");
		process.exit(1);
	}
	await Bun.sleep(120_000);
	process.exit(1);
}

const badFile = join(dir, "bad-uplift");
const bad = existsSync(badFile) ? Number(readFileSync(badFile, "utf8")) : 0;

const KINDS = ["understand", "decompose", "generate", "critique", "aggregate", "synthesize"];
const GRAPH = {
	goal: "Ship a streaming CSV to JSON CLI",
	nodes: KINDS.map((kind, i) => ({
		id: `n${i + 1}`,
		title: `The ${kind} step`,
		kind,
		question: `What does the ${kind} step settle?`,
		depends_on: i === 0 ? [] : [`n${i}`],
	})),
};
const QUESTIONS = {
	questions: [
		{
			id: "q1",
			question: "Should output be a JSON array or JSON lines?",
			header: "Output",
			why: "Changes the writer.",
			options: [{ label: "JSON array" }, { label: "JSON lines" }],
			default: "JSON array",
			blocking: false,
		},
	],
};

function answer(): string {
	switch (system) {
		case UPLIFT_SYSTEM_PROMPT:
			if (bad > 0) {
				writeFileSync(badFile, String(bad - 1));
				return "Here is a plan in plain prose.";
			}
			return UPLIFT(user.match(/<user_request>\n([\s\S]*)\n<\/user_request>/)?.[1] ?? "");
		case GRAPH_SYSTEM_PROMPT:
			return JSON.stringify(GRAPH);
		case TOT_BRANCH_SYSTEM_PROMPT: {
			const node = user.match(/<current_node id="([^"]+)" kind="([^"]+)"/);
			return NODE(node?.[1] ?? "", node?.[2] ?? "", 6);
		}
		case TOT_SELECTOR_SYSTEM_PROMPT:
			return "<selection><selected>1</selected><reason>first is enough</reason></selection>";
		default:
			// The clarifier's prompt is built per call; it is the only stage left.
			return JSON.stringify(QUESTIONS);
	}
}
await Bun.write(
	Bun.stdout,
	JSON.stringify({ type: "result", subtype: "success", is_error: false, result: answer() }),
);
