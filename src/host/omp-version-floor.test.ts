// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUICK_USAGE } from "./omp.ts";
import { setup } from "./omp-test.helpers.ts";

describe("createOmpExtension version floor", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "omp-version-floor-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	for (const observedVersion of ["18.19.0", "18.20.0"]) {
		test(`stubbed version ${observedVersion} at or above the floor runs the command`, async () => {
			const harness = setup(undefined, 1_000, { stateDir: dir, observedVersion });

			await harness.command("ultrathink-quick", "");

			expect(harness.notices).toEqual([QUICK_USAGE]);
		});
	}

	test("a stubbed version below the floor refuses the command and names host, found, and minimum", async () => {
		const harness = setup(undefined, 1_000, { stateDir: dir, observedVersion: "18.18.9" });

		await expect(harness.command("ultrathink-quick", "hello")).rejects.toThrow(
			"omp version 18.18.9 is below the minimum 18.19.0",
		);
		expect(harness.notices).toEqual([]);
		expect(harness.userMessages).toEqual([]);
	});

	test("an unreadable stubbed version refuses fail closed and names the host and minimum", async () => {
		const harness = setup(undefined, 1_000, { stateDir: dir, observedVersion: null });

		await expect(harness.command("ultrathink-quick", "hello")).rejects.toThrow(
			"omp version is unknown; minimum is 18.19.0",
		);
		expect(harness.notices).toEqual([]);
		expect(harness.userMessages).toEqual([]);
	});

	test("an unparseable stubbed version refuses fail closed and names the found text", async () => {
		const harness = setup(undefined, 1_000, { stateDir: dir, observedVersion: "dev" });

		await expect(harness.command("ultrathink-quick", "hello")).rejects.toThrow(
			"omp version dev is unparseable; minimum is 18.19.0",
		);
		expect(harness.notices).toEqual([]);
		expect(harness.userMessages).toEqual([]);
	});
});
