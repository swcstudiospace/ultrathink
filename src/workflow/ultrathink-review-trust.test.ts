// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

// Trust-split shape tests for the two Ultrathink review workflows: the
// pull_request workflow must execute only base-SHA tool code and never push,
// and the manual fix workflow must keep tool code, PR data, secrets, and
// staging in their separate lanes. Uses the `yaml` package like the other
// workflow tests here so the assertions run on every CI leg.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

type Step = Record<string, unknown>;
type Job = { steps?: Step[]; if?: string; needs?: unknown; permissions?: Record<string, string> };

function load(name: string): { text: string; data: Record<string, unknown> } {
	const text = readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8");
	return { text, data: parseYaml(text) as Record<string, unknown> };
}

function jobs(data: Record<string, unknown>): Record<string, Job> {
	return data.jobs as Record<string, Job>;
}

function stepsOf(job: Job): Step[] {
	return job.steps ?? [];
}

function allSteps(data: Record<string, unknown>): Step[] {
	return Object.values(jobs(data)).flatMap((job) => stepsOf(job));
}

function checkouts(data: Record<string, unknown>): Step[] {
	return allSteps(data).filter(
		(step) =>
			typeof step.uses === "string" && (step.uses as string).startsWith("actions/checkout@"),
	);
}

describe("ultrathink review/fix trust split", () => {
	test("the pull_request workflow reviews only, from the base SHA, and cannot push", () => {
		const { text, data } = load("ultrathink-review.yml");
		expect(Object.keys(jobs(data))).toEqual(["review"]);
		expect(text).not.toContain("contents: write");
		const checkout = checkouts(data)[0] as Step;
		const withBlock = checkout.with as Record<string, unknown>;
		expect(String(withBlock.ref)).toContain("base.sha");
		expect(withBlock["persist-credentials"]).toBe(false);
	});

	test("no run script in either workflow interpolates an Actions expression", () => {
		// PR-controlled values must reach shells only through quoted env vars;
		// a `${{ }}` inside a run block is shell injection waiting for a ref name.
		for (const name of ["ultrathink-review.yml", "ultrathink-fix.yml"]) {
			const { data } = load(name);
			for (const step of allSteps(data)) {
				if (typeof step.run === "string") expect(step.run).not.toContain("${{");
			}
		}
	});

	test("the fix workflow is manual-only and gated to the default branch", () => {
		const { data } = load("ultrathink-fix.yml");
		const on = data.on as Record<string, unknown>;
		expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
		expect(Object.keys(jobs(data)).sort()).toEqual(["fix", "handoff", "resolve"]);
		expect(jobs(data).resolve?.if ?? "").toContain("default_branch");
		expect(String(jobs(data).fix?.if ?? "")).toContain("proceed");
		// The inverse gate explains a non-default dispatch instead of silence:
		// read-only, no checkout, no secrets, writes only the step summary.
		const handoff = jobs(data).handoff as Job;
		expect(handoff.if ?? "").toContain("!=");
		expect(handoff.if ?? "").toContain("default_branch");
		expect(Object.values(handoff.permissions ?? {})).not.toContain("write");
		expect(stepsOf(handoff).every((step) => step.uses === undefined)).toBe(true);
		expect(JSON.stringify(stepsOf(handoff))).not.toContain("secrets.");
		const summary = stepsOf(handoff)
			.map((step) => String(step.run ?? ""))
			.join("\n");
		expect(summary).toContain("HANDOFF");
		expect(summary).toContain("GITHUB_STEP_SUMMARY");
	});

	test("the fix workflow separates trusted tool code from PR-head data", () => {
		const { text, data } = load("ultrathink-fix.yml");
		const byPath = new Map(
			checkouts(data).map((step) => [
				String((step.with as Record<string, unknown>).path),
				step.with as Record<string, unknown>,
			]),
		);
		expect(String(byPath.get("ultrathink-tool")?.ref)).toContain("github.sha");
		expect(byPath.get("pr-workspace")?.["persist-credentials"]).toBe(false);
		expect(String(byPath.get("pr-workspace")?.ref)).toContain("head_sha");
		// Staging is exact-file only and the push is an expected-head lease.
		expect(text).toContain("--pathspec-from-file=");
		expect(text).toContain("--force-with-lease=");
		expect(text).not.toContain("add -A");
		// BYO secrets ride only on the single entrypoint step.
		const secretSteps = stepsOf(jobs(data).fix as Job).filter((step) =>
			JSON.stringify(step.env ?? {}).includes("secrets."),
		);
		expect(secretSteps).toHaveLength(1);
		expect(String(secretSteps[0]?.name)).toContain("fix round");
	});
});
