// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gsdToSyncItems, readGsdMilestone } from "./gsd.ts";

const ROADMAP = `# Roadmap

## Completed Milestone: v1.0 First

### Phase 1: Old work
**Goal**: Gone.

## Current Milestone: v1.1 Boards and issues

### Phases

- [x] **Phase 2: Client** - A typed client
- [ ] **Phase 3: Board** - The board
- [ ] **Phase 4: Docs** - Words

### Phase Details

### Phase 2: Client

**Goal**: Talk to the API.
**Requirements**: CLI-01, CLI-02
**Plans**:
- [x] 02-01-PLAN.md: Requests
- [x] 02-02: Retries

### Phase 3: Board

**Goal**: Show the board
over two lines.
**Requirements**: [BRD-01]
**Success Criteria** (what must be TRUE):
1. Columns are in order.
2. Counts are right,
   also for sub-issues.

### Phase 4: Docs

**Success Criteria**:
1. A guide exists.

## Backlog

- Something else
`;
const REQUIREMENTS = `- [x] **CLI-01**: Requests are typed
- **CLI-02** (Phase 2): Retries back off
- [ ] **BRD-01**: The board is grouped
`;
const STATE = '---\nmilestone: v1.1\ncurrent_phase: "3"\n---\n';

let root: string;
const write = (name: string, text: string): void => {
	const path = join(root, ".planning", name);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ut-gsd-"));
	write("ROADMAP.md", ROADMAP);
	write("milestones/v1.1-REQUIREMENTS.md", REQUIREMENTS);
	write("STATE.md", STATE);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("GSD milestone", () => {
	test("a plan listed twice under one phase makes one sub-issue", () => {
		const breakdown = readGsdMilestone(root);
		const phase = breakdown.milestone.phases.find((entry) => entry.plans.length > 0);
		if (!phase?.plans[0]) throw new Error("the fixture has no plan");
		phase.plans.push(phase.plans[0]);
		const keys = gsdToSyncItems("o/core", breakdown).flatMap((item) =>
			(item.subIssues ?? []).map((child) => child.key),
		);
		expect(new Set(keys).size).toBe(keys.length);
	});

	test("phases become issues; plans and requirements become sub-issues in the right columns", () => {
		const items = gsdToSyncItems("o/core", readGsdMilestone(root));
		expect(items.map((item) => [item.key, item.title, item.column])).toEqual([
			["gsd/o%2Fcore/v1.1/phase-2", "v1.1 Phase 2: Client", "completed"],
			["gsd/o%2Fcore/v1.1/phase-3", "v1.1 Phase 3: Board", "started"],
			["gsd/o%2Fcore/v1.1/phase-4", "v1.1 Phase 4: Docs", "unstarted"],
		]);
		expect(items[0]?.subIssues.map((sub) => [sub.title, sub.column])).toEqual([
			["Plan 02-01: Requests", "completed"],
			["Plan 02-02: Retries", "completed"],
			["CLI-01: Requests are typed", "completed"],
			["CLI-02: Retries back off", "completed"],
		]);
		expect(items[1]?.description).toBe(
			"Show the board over two lines.\n\n### Success criteria\n- Columns are in order.\n- Counts are right, also for sub-issues.",
		);
		expect(items[1]?.subIssues.map((sub) => sub.title)).toEqual(["BRD-01: The board is grouped"]);
		// A phase with neither plans nor requirements is tracked by its criteria.
		expect(items[2]?.subIssues.map((sub) => sub.title)).toEqual(["Criterion 1: A guide exists."]);
	});

	test("keys stay the same when titles, order or progress change", () => {
		const before = gsdToSyncItems("o/core", readGsdMilestone(root)).map((item) => item.key);
		write("ROADMAP.md", ROADMAP.replaceAll("Phase 3: Board", "Phase 3: A better board"));
		expect(gsdToSyncItems("o/core", readGsdMilestone(root)).map((item) => item.key)).toEqual(
			before,
		);
	});

	test("a milestone can be named, from the roadmap or its archive", () => {
		expect(readGsdMilestone(root, "1.0").milestone.phases).toHaveLength(1);
		write("milestones/v0.9-ROADMAP.md", "## v0.9 Zero (Shipped)\n\n### Phase 0.1: Seed\n");
		expect(readGsdMilestone(root, "v0.9").milestone).toMatchObject({
			version: "v0.9",
			title: "Zero",
		});
		expect(() => readGsdMilestone(root, "v9")).toThrow("no phases found for milestone v9");
		expect(() => readGsdMilestone(root, "../../etc")).toThrow("must be a version");
	});

	test("never follows a linked .planning folder, even to elsewhere in the repository", () => {
		mkdirSync(join(root, "private"));
		writeFileSync(join(root, "private", "ROADMAP.md"), "## v1.1 X\n\n### Phase 1: Leaked\n");
		rmSync(join(root, ".planning"), { recursive: true });
		symlinkSync(join(root, "private"), join(root, ".planning"));
		expect(() => readGsdMilestone(root)).toThrow("no readable .planning/ROADMAP.md");
	});

	test("never reads outside the repository, even through a link", () => {
		const outside = mkdtempSync(join(tmpdir(), "ut-gsd-out-"));
		try {
			writeFileSync(join(outside, "secret.md"), "## v1.1 X\n\n### Phase 1: Leaked\n");
			rmSync(join(root, ".planning", "ROADMAP.md"));
			symlinkSync(join(outside, "secret.md"), join(root, ".planning", "ROADMAP.md"));
			expect(() => readGsdMilestone(root)).toThrow("no readable .planning/ROADMAP.md");
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
