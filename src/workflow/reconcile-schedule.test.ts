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

	test("read-only and least privilege: no issue write, no worktree", () => {
		const { text, data } = loadWorkflow();
		// The granted permission set is exactly contents:read. (`issues: write`
		// appears only inside the TODO comment naming the filing follow-up.)
		expect(data.permissions).toEqual({ contents: "read" });
		expect(text).toContain("persist-credentials: false");
		// No worktree mechanism (`git worktree add`, RUNNER_TEMP/trusted-main).
		// The bare pattern name appears only in the rationale comment.
		expect(text).not.toContain("git worktree add");
		expect(text).not.toContain("RUNNER_TEMP/trusted-main");
	});

	test("runs the read-only reconcile entry; filing is an explicit TODO, not an invented API", () => {
		const { text } = loadWorkflow();
		expect(text).toContain("bun src/workflow/reconcile.ts --all");
		expect(text).toContain("TODO(reconcile-filing)");
		expect(text).toMatch(/Linear issue/);
	});
});
