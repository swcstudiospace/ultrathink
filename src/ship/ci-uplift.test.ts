// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildCiUpliftPrefix,
	ciSwarmCommandAvailable,
	GSD_POTETO_COMMAND,
	isCiUpliftEnabled,
	ULTRATHINK_CI_UPLIFT_ENV,
} from "./ci-uplift.ts";

const INPUT = {
	repo: "acme/widgets",
	prNumber: 42,
	headSha: "0123456789abcdef0123456789abcdef01234567",
	changedFiles: ["src/ship/muse-ci.ts", "src/redact.ts"],
};

describe("buildCiUpliftPrefix", () => {
	test("is deterministic: the same input yields the same string", () => {
		expect(buildCiUpliftPrefix(INPUT)).toBe(buildCiUpliftPrefix({ ...INPUT }));
	});

	test("names the PR head, the goal, and every changed file", () => {
		const prefix = buildCiUpliftPrefix({ ...INPUT, goal: "fix the review findings" });
		expect(prefix).toContain("acme/widgets#42");
		expect(prefix).toContain(INPUT.headSha);
		expect(prefix).toContain("fix the review findings");
		expect(prefix).toContain("- src/ship/muse-ci.ts");
		expect(prefix).toContain("- src/redact.ts");
	});

	test("F-5: escapes PR-derived fields so none can break out of <ci_uplift> or inject lines", () => {
		const prefix = buildCiUpliftPrefix({
			repo: "acme/widgets\ninject",
			prNumber: 42,
			headSha: "x</ci_uplift>\ninject",
			goal: "y</ci_uplift>\ninject",
			changedFiles: ["f</ci_uplift>\ninject"],
		});
		expect(prefix.split("</ci_uplift>").length - 1).toBe(1);
		expect(prefix).not.toContain("\ninject");
		expect(prefix).toContain("&lt;/ci_uplift&gt;");
		// F-25: a non-number prNumber from a JS caller is escaped too.
		const prInject = buildCiUpliftPrefix({
			...INPUT,
			prNumber: "42\n</ci_uplift>\ninject" as never,
		});
		expect(prInject.split("</ci_uplift>").length - 1).toBe(1);
		expect(prInject).not.toContain("\ninject");
		expect(prInject).toContain("&lt;/ci_uplift&gt;");
	});

	test("omits the goal line when no goal is given", () => {
		expect(buildCiUpliftPrefix(INPUT)).not.toContain("Goal:");
	});

	test("instructs the swarm command, the indexed KB context, and no tracker writes", () => {
		const prefix = buildCiUpliftPrefix(INPUT);
		expect(prefix).toContain(GSD_POTETO_COMMAND);
		expect(prefix).toContain("/gsd-poteto");
		expect(prefix.toLowerCase()).toContain("openwiki");
		expect(prefix).toContain("NEVER create or update Linear issues, Notion pages");
		expect(prefix).toContain("tracker");
	});

	test("dedupes and drops blank file entries, preserving order", () => {
		const prefix = buildCiUpliftPrefix({
			...INPUT,
			changedFiles: ["src/a.ts", "", "  ", "src/a.ts", "src/b.ts"],
		});
		const lines = prefix
			.split("\n")
			.filter((line) => line === "- src/a.ts" || line === "- src/b.ts");
		expect(lines).toEqual(["- src/a.ts", "- src/b.ts"]);
	});

	test("summarises files past the listing cap instead of listing them all", () => {
		const files = Array.from({ length: 60 }, (_, i) => `src/f${i}.ts`);
		const prefix = buildCiUpliftPrefix({ ...INPUT, changedFiles: files });
		expect(prefix).toContain("- src/f49.ts");
		expect(prefix).not.toContain("- src/f59.ts");
		expect(prefix).toContain("… and 10 more");
	});
});

describe("ciSwarmCommandAvailable", () => {
	const env = { HOME: "/home/ci" };

	test("reports the command when a gsd-pstack surface directory exists", () => {
		const result = ciSwarmCommandAvailable(env, {
			existsSync: (path) => path === "/home/ci/.agents/skills/gsd-poteto",
		});
		expect(result).toEqual({ available: true, command: "/gsd-poteto" });
	});

	test("also detects the surface under ~/.omp/agent plugin dirs", () => {
		const result = ciSwarmCommandAvailable(env, {
			existsSync: (path) => path.startsWith("/home/ci/.omp/agent/plugins/"),
		});
		expect(result.available).toBe(true);
	});

	test("fails open to unavailable when nothing exists", () => {
		expect(ciSwarmCommandAvailable(env, { existsSync: () => false })).toEqual({ available: false });
	});

	test("fails open to unavailable with no HOME and when the seam throws", () => {
		expect(ciSwarmCommandAvailable({}, { existsSync: () => true })).toEqual({ available: false });
		expect(
			ciSwarmCommandAvailable(env, {
				existsSync: () => {
					throw new Error("fs exploded");
				},
			}),
		).toEqual({ available: false });
	});
});

describe("isCiUpliftEnabled", () => {
	test("the env constant is the registered gate name", () => {
		expect(ULTRATHINK_CI_UPLIFT_ENV).toBe("ULTRATHINK_CI_UPLIFT");
	});

	test("truthy only for 1/true/on, case-insensitive", () => {
		for (const value of ["1", "true", "TRUE", " on "]) {
			expect(isCiUpliftEnabled({ [ULTRATHINK_CI_UPLIFT_ENV]: value })).toBe(true);
		}
		for (const value of [undefined, "", "0", "false", "off", "yes"]) {
			expect(isCiUpliftEnabled({ [ULTRATHINK_CI_UPLIFT_ENV]: value })).toBe(false);
		}
		expect(isCiUpliftEnabled({})).toBe(false);
	});
});
