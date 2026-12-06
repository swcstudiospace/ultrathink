// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGuardCatalogue } from "./guard-catalogue.ts";

const CATALOGUE_PATH = join(
	import.meta.dir,
	"..",
	"..",
	"contracts",
	"loop-contract",
	"guard-catalogue.json",
);

describe("guard catalogue (UT-1, F1)", () => {
	test("builds from the live registry: spec and registry agree, every probe holds", () => {
		const catalogue = buildGuardCatalogue();
		expect(catalogue.fsmSchemaVersion).toBe(3);
		expect(catalogue.guards.map((guard) => guard.name)).toEqual([
			"plan-gate",
			"ship-confirmation",
			"htil-sla",
			"quorum",
			"workbook-complete",
			"budget-gate",
			"train-proof",
		]);
		expect(catalogue.digest).toMatch(/^[0-9a-f]{64}$/);
	});

	test("the committed artefact equals a fresh build (drift check; UT-3 wires this into CI)", () => {
		const committed = JSON.parse(readFileSync(CATALOGUE_PATH, "utf8")) as unknown;
		expect(committed).toEqual(JSON.parse(JSON.stringify(buildGuardCatalogue())));
	});

	test("every guard and check of the registry era is present, refusal-only checks marked", () => {
		const catalogue = buildGuardCatalogue();
		const ship = catalogue.guards.find((guard) => guard.name === "ship-confirmation");
		expect(ship?.checks.map((check) => check.check)).toEqual([
			"after-verify",
			"verify-last",
			"runtime-connected",
			"close-record",
			"open-htil",
		]);
		expect(ship?.checks.find((check) => check.check === "open-htil")?.passable).toBe(false);
		// UT-9: the budget gate joins the catalogue; its scope-cut check is
		// refusal-only (its pass is the absence of a recorded cut).
		const budget = catalogue.guards.find((guard) => guard.name === "budget-gate");
		expect(budget?.checks.map((check) => check.check)).toEqual(["blocked", "scope-cut"]);
		expect(budget?.checks.find((check) => check.check === "blocked")?.passable).toBe(true);
		expect(budget?.checks.find((check) => check.check === "scope-cut")?.passable).toBe(false);
		// UT-8: the train-proof guard joins the catalogue; all three of its
		// checks are passable (a presented proof can verify).
		const train = catalogue.guards.find((guard) => guard.name === "train-proof");
		expect(train?.checks.map((check) => check.check)).toEqual([
			"closeout-hash",
			"inclusion",
			"joint-verdict",
		]);
		expect(train?.checks.every((check) => check.passable)).toBe(true);
		const refusalCount = catalogue.guards.reduce(
			(total, guard) => total + guard.checks.reduce((sum, check) => sum + check.refusals.length, 0),
			0,
		);
		expect(refusalCount).toBe(22);
	});
});
