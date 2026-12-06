// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { installNotionTracker } from "./create.ts";

describe("installNotionTracker", () => {
	test("returns the configured value untouched and creates nothing", async () => {
		let calls = 0;
		const result = await installNotionTracker({
			currentDataSourceUrl: "collection://abc",
			createDatabase: async () => {
				calls += 1;
				return { dataSourceUrl: "collection://new" };
			},
		});
		expect(result).toEqual({ dataSourceUrl: "collection://abc", unchanged: true });
		expect(calls).toBe(0);
	});

	test("installs on first run; re-run with the installed value is unchanged", async () => {
		let persisted: string | undefined;
		let calls = 0;
		const parent = "https://www.notion.so/Test-1234567890abcdef1234567890abcdef";
		const first = await installNotionTracker({
			currentDataSourceUrl: "",
			parent,
			createDatabase: async (seen) => {
				calls += 1;
				expect(seen).toBe(parent);
				return { dataSourceUrl: "collection://new-id" };
			},
			writeConfig: (url) => {
				persisted = url;
			},
		});
		expect(first).toEqual({ dataSourceUrl: "collection://new-id", unchanged: false });
		expect(persisted).toBe("collection://new-id");
		const second = await installNotionTracker({
			currentDataSourceUrl: persisted ?? "",
			parent,
			createDatabase: async () => {
				calls += 1;
				return { dataSourceUrl: "collection://other" };
			},
		});
		expect(second).toEqual({ dataSourceUrl: "collection://new-id", unchanged: true });
		expect(calls).toBe(1);
	});

	test("missing parent names its reason", async () => {
		await expect(installNotionTracker({ currentDataSourceUrl: "" })).rejects.toThrow(
			"reason: missing-parent",
		);
	});

	test("empty data source names its reason", async () => {
		await expect(
			installNotionTracker({
				currentDataSourceUrl: "",
				parent: "parent-page",
				createDatabase: async () => ({ dataSourceUrl: "  " }),
			}),
		).rejects.toThrow("reason: empty-data-source");
	});

	test("default create refuses without a login", async () => {
		await expect(
			installNotionTracker({ currentDataSourceUrl: "", parent: "parent-page" }),
		).rejects.toThrow("reason: login-required");
	});
});
