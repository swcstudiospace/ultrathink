// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

// Schedule-shape tests for the nightly reconcile workflow (Phase 121, R2 lane).
// Colocated here — NOT in reconcile.test.ts, which belongs to the CLI lane.
// Uses the `yaml` package (not Bun.YAML) so the assertions run on every CI leg,
// including the minimum-Bun one.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/reconcile-schedule.yml");

function loadWorkflow(): { text: string; data: Record<string, unknown> } {
	const text = readFileSync(WORKFLOW_PATH, "utf8");
	return { text, data: parseYaml(text) as Record<string, unknown> };
}

function cronOf(data: Record<string, unknown>): string {
	const on = data.on as Record<string, unknown>;
	const schedule = on.schedule as Array<Record<string, string>>;
	return schedule[0]?.cron ?? "";
}

describe("reconcile-schedule workflow", () => {
	test("YAML parses with a nightly schedule and a reconcile job", () => {
		const { data } = loadWorkflow();
		expect(typeof data.name).toBe("string");
		const cron = cronOf(data);
		// Five-field cron with valid charset; daily (no weekday restriction).
		expect(cron).toMatch(/^[*\d/, -]+\s+[*\d/, -]+\s+[*\d/, -]+\s+[*\d/, -]+\s+\*$/);
		const jobs = data.jobs as Record<string, unknown>;
		expect(Object.keys(jobs)).toContain("reconcile");
	});

	test("nightly plus manual dispatch; never on push or pull_request", () => {
		const { text, data } = loadWorkflow();
		expect(text).toContain("workflow_dispatch");
		const on = data.on as Record<string, unknown>;
		expect(on).not.toHaveProperty("push");
		expect(on).not.toHaveProperty("pull_request");
	});

	test("quiet when healthy: empty drift succeeds with no issue; drift files exactly one", () => {
		const { text } = loadWorkflow();
		// Empty-drift path exits 0 and files nothing.
		expect(text).toMatch(/no drift.*healthy.*no issue filed/i);
		// Non-empty drift path is capped at one Linear issue per night.
		expect(text).toMatch(/ONE Linear issue per night/i);
	});

	test("least privilege: no write grants anywhere, no worktree", () => {
		const { text, data } = loadWorkflow();
		// Top level and the sole job both stay exactly contents:read;
		// filing writes to Linear via its API, not GitHub permissions.
		expect(data.permissions).toEqual({ contents: "read" });
		const jobs = data.jobs as Record<string, Record<string, unknown>>;
		expect(Object.keys(jobs)).toEqual(["reconcile"]);
		expect(jobs.reconcile?.permissions).toEqual({ contents: "read" });
		for (const job of Object.values(jobs)) {
			const permissions = (job.permissions ?? {}) as Record<string, string>;
			expect(Object.values(permissions)).not.toContain("write");
		}
		expect(text).not.toContain("issues: write");
		expect(text).not.toMatch(/:\s*write\b/);
		expect(text).toContain("persist-credentials: false");
		expect(text).not.toContain("git worktree add");
		expect(text).not.toContain("RUNNER_TEMP/trusted-main");
	});

	test("filing step env carries the Linear key name only, never a value", () => {
		const { text, data } = loadWorkflow();
		const jobs = data.jobs as Record<string, Record<string, unknown>>;
		const steps = jobs.reconcile?.steps as Array<Record<string, unknown>>;
		const filing = steps.find(
			(step) => typeof step.name === "string" && step.name.includes("File one Linear issue"),
		);
		expect(filing).toBeDefined();
		// The env references the secret/var by name; no credential value
		// is ever inlined in the workflow.
		expect(filing?.env).toEqual({
			LINEAR_API_KEY: "${{ secrets.LINEAR_API_KEY }}",
			LINEAR_TEAM: "${{ vars.LINEAR_TEAM }}",
		});
		expect(text).not.toMatch(/lin_api_[A-Za-z0-9]/);
	});

	test("runs the reconcile entry and files drift via the helper, with no filing TODO left", () => {
		const { text } = loadWorkflow();
		expect(text).toContain("bun src/workflow/reconcile.ts --all");
		expect(text).not.toContain("TODO(reconcile-filing)");
		expect(text).toContain("bun scripts/reconcile-filing.ts --report");
		expect(text).toContain("steps.reconcile.outputs.drift == 'true'");
		expect(text).toMatch(/Linear issue/);
	});
});
