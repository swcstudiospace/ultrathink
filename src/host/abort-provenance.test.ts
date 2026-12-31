// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PLANNING_CANCELLED_MESSAGE, abortSourceOf, planningAbortOf } from "../shared.ts";
import type { SelectedEngine } from "./engine.ts";
import { type PlanOptions, planPrompt } from "./plan.ts";

const PROMPT =
	"Build a small TypeScript CLI that converts CSV files to JSON with streaming support, tests and a README.";

function harness(): { root: string; env: Record<string, string> } {
	const root = mkdtempSync(join(homedir(), "ultrathink-abort-"));
	return {
		root,
		env: {
			XDG_CONFIG_HOME: join(root, "xdg"),
			CLAUDE_CONFIG_DIR: join(root, "claude"),
			ULTRATHINK_STATE_DIR: join(root, "state"),
			SUBSTRATE_DISABLED: "1",
		},
	};
}

const neverSelected: PlanOptions["selectEngine"] = async (): Promise<SelectedEngine> => {
	throw new Error("selection must not run for an already-aborted flight");
};

describe("abort provenance (ULTRATHINK-69/70)", () => {
	test("a host-lifecycle abort records its source, not the deliberate-skip reason alone", async () => {
		const { root, env } = harness();
		try {
			const controller = new AbortController();
			controller.abort();
			const response = await planPrompt(
				{ host: "claude-code", session_id: "s1", prompt: PROMPT, cwd: root },
				env,
				{ signal: controller.signal, abortSource: "host-lifecycle", selectEngine: neverSelected },
			);
			expect(response.skipped).toBe("aborted");
			expect(response.abort?.source).toBe("host-lifecycle");
			expect(response.abort?.reason).toBe(PLANNING_CANCELLED_MESSAGE);
			expect(response.abort?.at).toBeString();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an abort error's own provenance wins over the host's declared source", async () => {
		const { root, env } = harness();
		try {
			const aborting: PlanOptions["selectEngine"] = async (): Promise<SelectedEngine> => {
				const error = new Error(PLANNING_CANCELLED_MESSAGE) as Error & {
					abortSource: string;
					abortRecord: unknown;
				};
				error.name = "AbortError";
				error.abortSource = "user-cancel";
				error.abortRecord = {
					source: "user-cancel",
					reason: PLANNING_CANCELLED_MESSAGE,
					at: "2026-12-31T00:00:00.000Z",
				};
				throw error;
			};
			const response = await planPrompt(
				{ host: "claude-code", session_id: "s1", prompt: PROMPT, cwd: root },
				env,
				{ abortSource: "host-lifecycle", selectEngine: aborting },
			);
			expect(response.skipped).toBe("aborted");
			expect(response.abort?.source).toBe("user-cancel");
			expect(response.abort?.at).toBe("2026-12-31T00:00:00.000Z");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an abort with no provenance anywhere is unknown, never assumed to be the user's", async () => {
		const { root, env } = harness();
		try {
			const controller = new AbortController();
			controller.abort();
			const response = await planPrompt(
				{ host: "claude-code", session_id: "s1", prompt: PROMPT, cwd: root },
				env,
				{ signal: controller.signal, selectEngine: neverSelected },
			);
			expect(response.abort?.source).toBe("unknown");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("abortSourceOf / planningAbortOf read only well-formed provenance", () => {
		expect(abortSourceOf(new Error("x"))).toBe("unknown");
		expect(abortSourceOf({ abortSource: "deadline" })).toBe("deadline");
		expect(abortSourceOf({ abortSource: "bogus" })).toBe("unknown");
		expect(planningAbortOf({ abortRecord: { source: "bogus" } })).toBeUndefined();
		expect(
			planningAbortOf({
				abortRecord: { source: "deadline", reason: "r", at: "2026-12-31T00:00:00.000Z" },
			})?.source,
		).toBe("deadline");
	});
});
